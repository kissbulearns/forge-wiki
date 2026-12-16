import { parseSchemaFile } from '../grounding/schema';
import { salesforceSnapshot } from '../grounding/salesforce';
import { nameKey, type LiveFact, type LiveStatus, type SysObject, type SysSnapshot } from '../grounding/types';
import { slugify, squash } from '../ingest/sections';
import { kbPath, listSources } from '../kb';
import { hashBytes, hashValue, shortId } from '../util/hash';
import { mapLimit } from '../util/misc';
import { enforceCitations, gate, overclaims, VALIDATOR } from './gates';
import type { Job, StepDef } from './run';
import { footnotes } from './stage1';
import { basePages, strip, waveData, type ActivePage, type Concept } from './stage3';
import type { Check, Claim, Edge, Gap, SectionRef } from './types';

/**
 * Stage 4 — Deep. Looks underneath the pages: what the product is made of and how the parts depend on each
 * other, where the wiki is thin, and (optionally) whether the live system agrees with the documents.
 *
 *   4A scope + definition of done → 4B structure maps → 4C live check (optional, read-only)
 *   → 4D coverage matrix + dependency graph → 4E negative cases → 4F all-sides summary + gate
 *
 * Like stage 3, nothing new is taken from the sources: every structure line cites a verified claim. The live
 * check reads structure only (never records) and records each fact as evidenced, missing, mismatch,
 * not_checked or not_applicable. When no live system can be checked, every place that matters says so.
 * Output lives under deep/<wave>/; the stage marker is written last.
 */

const d = (job: Job, ...p: string[]) => job.k('deep', job.run.id, ...p);
/** Negative cases wanted per module. */
export const NEG_MIN = 3;
export const NEG_MAX = 5;
const LIVE: LiveStatus[] = ['evidenced', 'missing', 'mismatch', 'not_checked', 'not_applicable'];

export interface Scope {
  wave: string;
  modules: string[];
  platform: string;
  done: string[];
  planes: Record<'docs' | 'structure' | 'ui' | 'live', { applies: boolean; reason: string }>;
  adapter: 'salesforce' | 'schema' | 'none';
}
export interface StructObject {
  name: string;
  module: string;
  home?: string;
  claims: string[];
  fields: { name: string; claims: string[]; origin: 'claim' | 'page' }[];
  lookups: { to: string; claim: string }[];
  recordTypes: string[];
  picklists: { field: string; claim: string }[];
}
export interface Structure {
  objects: StructObject[];
  orphanFields: { name: string; module: string; claims: string[]; picklists: string[] }[];
  automation: { name: string; named: boolean; module: string; claim: string; objects: string[] }[];
  uiSteps: { page: string; module: string; claim: string; statement: string; touches: string[]; origin: 'claim' | 'page' }[];
}
export interface CoverageRow {
  id: string;
  kind: 'page' | 'object' | 'gap';
  topic: string;
  module: string;
  page?: string;
  gaps: string[];
  docs: number;
  structure: number;
  ui: 'steps' | 'screenshot' | 'none';
  live: LiveStatus;
}
export interface NegCase {
  id: string;
  module: string;
  scenario: string;
  expected: string;
  claim: string;
  page: string;
  kind: string;
}
export interface PlaneScore {
  score: number | null;
  status: 'proven' | 'partial' | 'unproven' | 'not_applicable';
  detail: string;
}

/** The claims on the live pages that a stage may build on (not unsupported). */
/** Verified claims of the base-product pages: stages 4 and 5 describe the product, not one client's customisation. */
export function usable(job: Job) {
  const pages = basePages(job);
  const wd = waveData(job);
  const items: { c: Claim; p: ActivePage }[] = [];
  for (const p of pages) {
    const w = wd(p.rec.activeWave!);
    for (const id of p.cited) {
      const c = w.claims.get(id);
      if (c && w.support.get(id)?.status !== 'unsupported') items.push({ c, p });
    }
  }
  return { pages, wd, items };
}

const OBJ_CTX = (n: string) => new RegExp(`(${esc(n)}\\s+(object|records?|record types?)\\b|\\b(on|to|of|an?|the)\\s+${esc(n)}\\s+(object|records?)\\b|look(s|ed)?\\s+up\\s+to\\s+(an?\\s+|the\\s+)?${esc(n)}|record types? on\\s+${esc(n)}|custom metadata type\\s+${esc(n)})`, 'i');
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LOOKUP = /\blook(s|ed)?\s*up|\blookup\b|master[- ]detail|\brelated to\b|\breferences?\b|\bbelongs? to\b|\bchild of\b/i;
const AUTOMATION = /\b(flow|trigger|batch|job|scheduled?|nightly|every (night|day|hour)|automatically)\b/i;

function stage3Wave(job: Job): string {
  if (job.run.stages.includes(3)) return job.run.id;
  const a = job.ctx.store.readJson<{ wave: string } | null>(job.k('active', 'stage3.json'), null);
  if (!a) throw new Error('Stage 4 needs an active map: run stage 3 first.');
  return a.wave;
}

// ---------------------------------------------------------------- 4A scope

const scope: StepDef = {
  id: '4A',
  stage: 4,
  title: 'Scope and definition of done',
  about: 'Decides which views of the product this knowledge base can be checked on (documents, structure, screens, live system) and writes the definition of done for the deep pass. When no live system can be checked, it says why.',
  async run(job) {
    const { pages, items } = usable(job);
    stage3Wave(job);
    const S = job.ctx.store;
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    const hasStructure = items.some(({ c }) => c.entities.some((e) => ['object', 'field', 'setting'].includes(e.kind)));
    const shots = listSources(job.ctx, job.kb.id).some((s) => s.kind === 'file' && /^image\//.test(s.mime));
    const steps = items.filter(({ c }) => c.kind === 'step').length;
    const g = job.kb.grounding ?? { kind: 'none' as const };
    const adapter = g.kind === 'salesforce' || g.kind === 'schema' ? g.kind : 'none';
    const liveReason =
      adapter === 'salesforce'
        ? 'Salesforce org connected read-only: describes, record types, picklists, trigger and flow names.'
        : adapter === 'schema'
          ? `Schema file ${(g as any).fileName}: tables or objects, columns or fields, keys, views and procedures.`
          : job.kb.platform === 'other'
            ? 'This product has no live system that Forge Wiki can read. Everything is documentation only.'
            : job.kb.platform === 'salesforce'
              ? 'No Salesforce connection is set for this knowledge base. Set one under Overview → Live check to check the org.'
              : `No schema file or connection is set. For a ${job.kb.platform === 'dotnet' ? '.NET' : job.kb.platform} product, upload the database schema (DDL) under Overview → Live check.`;
    const sc: Scope = {
      wave: job.run.id,
      modules,
      platform: job.kb.platform,
      adapter,
      planes: {
        docs: { applies: true, reason: `${pages.length} live page(s), ${items.length} verified claim(s).` },
        structure: { applies: hasStructure, reason: hasStructure ? 'Objects, fields or settings are named in the claims.' : 'No objects, fields or settings are named in the claims.' },
        ui: { applies: steps > 0 || shots, reason: steps || shots ? `${steps} step claim(s)${shots ? ', screenshots among the sources' : ''}.` : 'No step claims and no screenshots.' },
        live: { applies: adapter !== 'none', reason: liveReason },
      },
      done: [
        'Every object, field, link, record type, automation and UI step named in the claims is on a structure map, with its source.',
        'Every topic (page, object, named gap) is a row of the coverage matrix with a page or a named gap.',
        'Dependencies are known both ways: what each part uses, and what would be affected if it changed.',
        `Each module has ${NEG_MIN}–${NEG_MAX} negative cases, each tied to a verified rule, limit, setting or known issue.`,
        adapter === 'none' ? 'The live plane is reported as not checked, with the reason, everywhere it matters.' : 'Every structural fact is checked against the live system and recorded as evidenced, missing or mismatch.',
        'Each view (documents, structure, screens, live) gets an honest score; nothing unproven is called proven.',
      ],
    };
    S.writeJson(d(job, 'scope.json'), sc);
    const on = Object.entries(sc.planes)
      .filter(([, v]) => v.applies)
      .map(([k]) => k);
    return { summary: `${modules.length} module(s); views in scope: ${on.join(', ')}; live check: ${adapter}`, counts: { modules: modules.length, planes: on.length } };
  },
};

// ---------------------------------------------------------------- 4B structure maps

export function buildStructure(job: Job): Structure {
  const { pages, items: all } = usable(job);
  // A claim cited on several pages counts once (on the first page).
  const seenClaim = new Set<string>();
  const items = all.filter(({ c }) => !seenClaim.has(c.id) && !!seenClaim.add(c.id));
  const S = job.ctx.store;
  const concepts = S.readJson<Concept[]>(job.k('map', stage3Wave(job), 'concepts.json'), []);
  const home = new Map(concepts.map((c) => [squash(c.term), c.home]));
  const text = (c: Claim) => `${c.statement} ${c.quote}`;
  // Which names are objects: the model said so, or a claim uses the name as an object.
  const isObject = new Set<string>();
  for (const { c } of items)
    for (const e of c.entities) if (e.kind === 'object' || /__mdt$/.test(e.name) || OBJ_CTX(e.name).test(text(c))) isObject.add(e.name);
  const isField = (e: { name: string; kind: string }) => !isObject.has(e.name) && (e.kind === 'field' || /__c$/.test(e.name));
  const objects = new Map<string, StructObject>();
  const obj = (name: string, module: string) => {
    if (!objects.has(name)) objects.set(name, { name, module, home: home.get(squash(name)), claims: [], fields: [], lookups: [], recordTypes: [], picklists: [] });
    return objects.get(name)!;
  };
  const fieldClaims = new Map<string, { module: string; claims: string[]; page: string }>();
  const automation: Structure['automation'] = [];
  const uiSteps: Structure['uiSteps'] = [];
  for (const { c, p } of items) {
    const objs = [...new Set(c.entities.filter((e) => isObject.has(e.name)).map((e) => e.name))];
    const fields = [...new Set(c.entities.filter(isField).map((e) => e.name))];
    for (const o of objs) obj(o, p.rec.module).claims.push(c.id);
    for (const f of fields) {
      const fc = fieldClaims.get(f) ?? { module: p.rec.module, claims: [], page: p.rec.id };
      if (!fc.claims.includes(c.id)) fc.claims.push(c.id);
      fieldClaims.set(f, fc);
      // A custom metadata type holds settings: a record field named next to it ("compares LE_Budget__c with
      // LE_Threshold__mdt") is not its field unless the text says so ("LE_Value__c on LE_Threshold__mdt").
      const settingOwner = objs.length === 1 && /__mdt$/.test(objs[0]) && !new RegExp(`${esc(f)}[^.]{0,40}\\b(on|of|in)\\b[^.]{0,20}${esc(objs[0])}`).test(c.statement);
      if (objs.length === 1 && !settingOwner) {
        const o = obj(objs[0], p.rec.module);
        const ex = o.fields.find((x) => x.name === f);
        if (ex) ex.claims.push(c.id);
        else o.fields.push({ name: f, claims: [c.id], origin: 'claim' });
      }
      if (/\bpicklist\b|\bone of\b|\bvalues?\b|(,[^,]+){2,}|\bor\b/i.test(c.statement) && !/\bstays empty\b/i.test(c.statement)) {
        const owner = objs.length === 1 ? objs[0] : '';
        if (owner) obj(owner, p.rec.module).picklists.push({ field: f, claim: c.id });
        else if (!fc.claims.includes(`pick:${c.id}`)) fc.claims.push(`pick:${c.id}`);
      }
    }
    if (objs.length >= 2 && LOOKUP.test(c.statement)) {
      const order = [...objs].sort((a, b) => c.statement.indexOf(a) - c.statement.indexOf(b));
      const kw = c.statement.search(LOOKUP);
      const from = order.filter((o) => c.statement.indexOf(o) < kw).pop() ?? order[0];
      for (const to of order.filter((o) => o !== from)) if (!obj(from, p.rec.module).lookups.some((l) => l.to === to)) obj(from, p.rec.module).lookups.push({ to, claim: c.id });
    }
    if (objs.length && /\brecord types?\b/i.test(c.statement)) for (const o of objs) obj(o, p.rec.module).recordTypes.push(c.id);
    const jobs = c.entities.filter((e) => e.kind === 'job').map((e) => e.name);
    if (jobs.length || (AUTOMATION.test(c.statement) && c.kind !== 'step' && c.kind !== 'issue')) {
      for (const n of jobs.length ? jobs : [c.statement.replace(/\s+/g, ' ').slice(0, 80)]) automation.push({ name: n, named: jobs.length > 0, module: p.rec.module, claim: c.id, objects: [...objs, ...fields] });
    }
    if (c.kind === 'step') {
      const touches = [...objs, ...fields];
      uiSteps.push({ page: p.rec.id, module: p.rec.module, claim: c.id, statement: c.statement, touches, origin: 'claim' });
    }
  }
  // Fields whose object no claim names: try the page (one object on the page).
  const orphanFields: Structure['orphanFields'] = [];
  const pageObjects = new Map<string, Set<string>>();
  for (const { c, p } of items) for (const e of c.entities) if (isObject.has(e.name)) (pageObjects.get(p.rec.id) ?? pageObjects.set(p.rec.id, new Set()).get(p.rec.id)!).add(e.name);
  for (const [f, fc] of fieldClaims) {
    if ([...objects.values()].some((o) => o.fields.some((x) => x.name === f))) continue;
    const po = [...(pageObjects.get(fc.page) ?? [])];
    const claims = fc.claims.filter((x) => !x.startsWith('pick:'));
    if (po.length === 1) obj(po[0], fc.module).fields.push({ name: f, claims, origin: 'page' });
    else orphanFields.push({ name: f, module: fc.module, claims, picklists: fc.claims.filter((x) => x.startsWith('pick:')).map((x) => x.slice(5)) });
  }
  // UI steps with nothing named: the objects of the page.
  for (const u of uiSteps)
    if (!u.touches.length) {
      u.touches = [...(pageObjects.get(u.page) ?? [])];
      u.origin = 'page';
    }
  for (const o of objects.values()) o.claims = [...new Set(o.claims)];
  void pages;
  return { objects: [...objects.values()].sort((a, b) => a.name.localeCompare(b.name)), orphanFields, automation, uiSteps };
}

const structureStep: StepDef = {
  id: '4B',
  stage: 4,
  title: 'Structure maps',
  about: 'Maps what the product is made of from the verified claims: objects and their fields, links between objects, record types, picklists, automation and jobs, and which objects each UI step touches. One map per module; every line cites a claim.',
  async run(job) {
    const S = job.ctx.store;
    const st = buildStructure(job);
    S.writeJson(d(job, 'structure.json'), st);
    const { pages, wd } = usable(job);
    const where = new Map<string, ActivePage>();
    for (const p of pages) for (const c of p.cited) if (!where.has(c)) where.set(c, p);
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    let lines = 0;
    for (const mod of modules) {
      const cited = new Set<string>();
      const claims = new Map<string, Claim>();
      const refs = new Map<string, SectionRef>();
      const cite = (id: string) => {
        const p = where.get(id);
        if (!p) return '';
        const w = wd(p.rec.activeWave!);
        const c = w.claims.get(id)!;
        claims.set(id, c);
        refs.set(c.sectionRef, w.refs.get(c.sectionRef)!);
        cited.add(id);
        return ` [^${id}]`;
      };
      const stmt = (id: string) => (where.get(id) ? wd(where.get(id)!.rec.activeWave!).claims.get(id)!.statement : '');
      const out = [`# ${mod} — structure map`, '', `> **Note:** objects, fields, links, record types, automation and UI steps named in the verified claims of ${mod}. Each line leads to its source.`, ''];
      const objs = st.objects.filter((o) => o.module === mod);
      if (objs.length) {
        out.push('## Objects', '');
        for (const o of objs) {
          out.push(`### ${o.name}${o.home ? ` — [page](page:${o.home})` : ''}`, '');
          const shown = new Set([...o.recordTypes, ...o.lookups.map((l) => l.claim)]);
          const intro = o.claims.find((c) => !shown.has(c));
          if (intro) out.push(`- ${stmt(intro)}${cite(intro)}`);
          for (const id of o.recordTypes.slice(0, 3)) out.push(`- Record types: ${stmt(id)}${cite(id)}`);
          for (const l of o.lookups) out.push(`- Links to \`${l.to}\`: ${stmt(l.claim)}${cite(l.claim)}`);
          for (const f of o.fields.slice(0, 30)) out.push(`- Field \`${f.name}\`${f.origin === 'page' ? ' (object taken from the page)' : ''}: ${stmt(f.claims[0])}${cite(f.claims[0])}`);
          for (const pk of o.picklists.slice(0, 10)) out.push(`- Values of \`${pk.field}\`: ${stmt(pk.claim)}${cite(pk.claim)}`);
          out.push('');
        }
      }
      const orphans = st.orphanFields.filter((f) => f.module === mod);
      if (orphans.length) {
        out.push('## Fields with no known object', '');
        for (const f of orphans) out.push(`- \`${f.name}\`: ${stmt(f.claims[0])}${cite(f.claims[0])}`);
        out.push('');
      }
      const auto = st.automation.filter((a) => a.module === mod);
      if (auto.length) {
        out.push('## Automation and jobs', '');
        for (const a of auto.slice(0, 20)) out.push(`- ${a.named ? `\`${a.name}\`: ` : ''}${stmt(a.claim)}${a.objects.length ? ` (acts on ${a.objects.map((x) => `\`${x}\``).join(', ')})` : ''}${cite(a.claim)}`);
        out.push('');
      }
      const ui = st.uiSteps.filter((u) => u.module === mod);
      if (ui.length) {
        out.push('## UI step → backend', '');
        for (const u of ui.slice(0, 30)) out.push(`- ${u.statement} → ${u.touches.length ? u.touches.map((x) => `\`${x}\``).join(', ') + (u.origin === 'page' ? ' (from the page)' : '') : 'no object or field named in the documents'}${cite(u.claim)}`);
        out.push('');
      }
      if (out.length === 4) out.push('> **Note:** nothing structural (objects, fields, jobs, UI steps) is named in this module’s claims.', '');
      S.write(d(job, 'structure', `${slugify(mod)}.md`), `${out.join('\n')}\n\n${footnotes(cited, claims, refs, (id) => sources.get(id) ?? id)}\n`);
      lines += cited.size;
    }
    const fields = st.objects.reduce((n, o) => n + o.fields.length, 0);
    return { summary: `${st.objects.length} object(s), ${fields} field(s) on objects, ${st.orphanFields.length} without a known object, ${st.objects.reduce((n, o) => n + o.lookups.length, 0)} link(s), ${st.automation.length} automation item(s), ${st.uiSteps.length} UI step(s)`, counts: { objects: st.objects.length, fields, orphans: st.orphanFields.length, automation: st.automation.length, uiSteps: st.uiSteps.length, cited: lines } };
  },
};

// ---------------------------------------------------------------- 4C live check

const fid = (kind: string, subject: string) => `lf-${shortId(hashValue(`${kind}:${subject}`)).slice(0, 10)}`;

/** Compare the structure map with a snapshot of the system. Pure: used by the step and by tests. */
export function checkLive(st: Structure, snap: SysSnapshot | null, noneStatus: LiveStatus, noneReason: string, claimText: (id: string) => string): LiveFact[] {
  const facts: LiveFact[] = [];
  const add = (f: Omit<LiveFact, 'id'>) => facts.push({ id: fid(f.kind, f.subject), ...f });
  const find = (n: string): SysObject | undefined => snap?.objects.find((o) => nameKey(o.name) === nameKey(n) || (o.label && nameKey(o.label) === nameKey(n)));
  const fieldOf = (o: SysObject, n: string) => o.fields.find((f) => nameKey(f.name) === nameKey(n) || (f.label && nameKey(f.label) === nameKey(n)));
  for (const o of st.objects) {
    if (!snap) {
      add({ subject: o.name, kind: 'object', module: o.module, status: noneStatus, detail: noneReason, claim: o.claims[0] });
      for (const f of o.fields) add({ subject: `${o.name}.${f.name}`, kind: 'field', module: o.module, status: noneStatus, detail: noneReason, claim: f.claims[0] });
      for (const l of o.lookups) add({ subject: `${o.name} → ${l.to}`, kind: 'lookup', module: o.module, status: noneStatus, detail: noneReason, claim: l.claim });
      if (o.recordTypes.length) add({ subject: `${o.name} record types`, kind: 'record_types', module: o.module, status: noneStatus, detail: noneReason, claim: o.recordTypes[0] });
      for (const pk of o.picklists) add({ subject: `${o.name}.${pk.field} values`, kind: 'picklist', module: o.module, status: noneStatus, detail: noneReason, claim: pk.claim });
      continue;
    }
    const so = find(o.name);
    if (!so) {
      const unread = snap.unreadable.some((u) => u.startsWith(`${o.name} `));
      add({ subject: o.name, kind: 'object', module: o.module, status: unread ? 'not_checked' : 'missing', detail: unread ? `Could not read it: ${snap.unreadable.find((u) => u.startsWith(`${o.name} `))}` : `Not found in ${snap.system}.`, claim: o.claims[0] });
      for (const f of o.fields) add({ subject: `${o.name}.${f.name}`, kind: 'field', module: o.module, status: 'not_checked', detail: 'Its object was not found.', claim: f.claims[0] });
      continue;
    }
    add({ subject: o.name, kind: 'object', module: o.module, status: 'evidenced', detail: `Exists in ${snap.system}${so.label ? ` (label "${so.label}")` : ''}.`, claim: o.claims[0], label: so.label });
    for (const f of o.fields) {
      const sf = fieldOf(so, f.name);
      add({ subject: `${o.name}.${f.name}`, kind: 'field', module: o.module, status: sf ? 'evidenced' : 'missing', detail: sf ? `Exists (type ${sf.type}).` : `No field ${f.name} on ${so.name} in ${snap.system}.`, claim: f.claims[0], label: sf?.label, objectLabel: so.label });
    }
    for (const l of o.lookups) {
      const target = find(l.to);
      const ref = so.fields.find((f) => (f.referenceTo ?? []).some((r) => nameKey(r) === nameKey(target?.name ?? l.to)));
      add({ subject: `${o.name} → ${l.to}`, kind: 'lookup', module: o.module, status: ref ? 'evidenced' : target ? 'mismatch' : 'not_checked', detail: ref ? `Field ${ref.name} references ${l.to}.` : target ? `Both exist, but no field on ${so.name} references ${target.name}.` : `${l.to} was not found, so the link could not be checked.`, claim: l.claim });
    }
    if (o.recordTypes.length) {
      const docs = o.recordTypes.map(claimText).join(' ').toLowerCase();
      const sys = so.recordTypes ?? [];
      const undocumented = sys.filter((r) => !docs.includes(r.toLowerCase()));
      add({ subject: `${o.name} record types`, kind: 'record_types', module: o.module, status: !sys.length ? 'mismatch' : undocumented.length ? 'mismatch' : 'evidenced', detail: !sys.length ? 'The system has no record types on this object.' : undocumented.length ? `The system also has: ${undocumented.join(', ')}.` : `All ${sys.length} record type(s) in the system are documented: ${sys.join(', ')}.`, claim: o.recordTypes[0] });
    }
    const byField = new Map<string, string[]>();
    for (const pk of o.picklists) byField.set(pk.field, [...(byField.get(pk.field) ?? []), pk.claim]);
    for (const [field, cl] of byField) {
      const sf = fieldOf(so, field);
      if (!sf) continue;
      const docs = cl.map(claimText).join(' ').toLowerCase();
      if (!sf.picklist?.length) {
        add({ subject: `${o.name}.${field} values`, kind: 'picklist', module: o.module, status: /picklist/i.test(docs) && !/picklist/i.test(sf.type) ? 'mismatch' : 'not_checked', detail: `In the system the field is of type ${sf.type} with no value list.`, claim: cl[0] });
        continue;
      }
      const undocumented = sf.picklist.filter((v) => !docs.includes(v.toLowerCase()));
      add({ subject: `${o.name}.${field} values`, kind: 'picklist', module: o.module, status: undocumented.length ? 'mismatch' : 'evidenced', detail: undocumented.length ? `The system also has value(s) the documents do not mention: ${undocumented.join(', ')}.` : `All ${sf.picklist.length} value(s) are documented.`, claim: cl[0], label: sf.label, objectLabel: so.label });
    }
  }
  for (const f of st.orphanFields) {
    if (!snap) {
      add({ subject: f.name, kind: 'field', module: f.module, status: noneStatus, detail: noneReason, claim: f.claims[0] });
      continue;
    }
    const hits = snap.objects.filter((o) => fieldOf(o, f.name));
    if (hits.length) {
      const sf = fieldOf(hits[0], f.name)!;
      add({ subject: f.name, kind: 'field', module: f.module, status: 'evidenced', detail: `Found on ${hits.map((h) => h.name).join(', ')} (the documents do not name the object).`, claim: f.claims[0], label: sf.label, objectLabel: hits[0].label });
      if (f.picklists.length && sf.picklist?.length) {
        const docs = f.picklists.map(claimText).join(' ').toLowerCase();
        const undocumented = sf.picklist.filter((v) => !docs.includes(v.toLowerCase()));
        add({ subject: `${hits[0].name}.${f.name} values`, kind: 'picklist', module: f.module, status: undocumented.length ? 'mismatch' : 'evidenced', detail: undocumented.length ? `The system also has value(s) the documents do not mention: ${undocumented.join(', ')}.` : `All ${sf.picklist.length} value(s) are documented.`, claim: f.picklists[0], label: sf.label, objectLabel: hits[0].label });
      }
      continue;
    }
    // The section may name the object by its label ("Attendee fields"): then the field is missing there.
    const text = f.claims.map(claimText).join(' ').toLowerCase();
    const named = snap.objects.filter((o) => o.label && o.label.length > 2 && new RegExp(`\\b${esc(o.label.toLowerCase())}\\b`).test(text));
    if (named.length === 1) add({ subject: f.name, kind: 'field', module: f.module, status: 'missing', detail: `The documents describe it with ${named[0].label} (${named[0].name}), which has no such field in ${snap.system}.`, claim: f.claims[0] });
    else add({ subject: f.name, kind: 'field', module: f.module, status: 'not_checked', detail: 'The documents do not name its object, and it is not on any object that was checked.', claim: f.claims[0] });
  }
  for (const a of st.automation) {
    if (!snap || !a.named) {
      add({ subject: a.name, kind: 'automation', module: a.module, status: snap ? 'not_checked' : noneStatus, detail: snap ? 'The documents describe it but give no name to look up.' : noneReason, claim: a.claim });
      continue;
    }
    const hit = snap.automation.find((x) => nameKey(x.name) === nameKey(a.name));
    add({ subject: a.name, kind: 'automation', module: a.module, status: hit ? 'evidenced' : 'missing', detail: hit ? `Found: ${hit.kind}${hit.object ? ` on ${hit.object}` : ''}.` : `No trigger, flow, job or procedure with this name in ${snap.system}.`, claim: a.claim });
  }
  // One fact per subject (the first wins).
  const seen = new Set<string>();
  return facts.filter((f) => !seen.has(f.id) && !!seen.add(f.id));
}

const live: StepDef = {
  id: '4C',
  stage: 4,
  title: 'Live check (optional)',
  about: 'If the knowledge base has a Salesforce connection or a schema file, reads the structure of the real system (never its records) and checks every object, field, link, record type, value list and named job on the structure maps. Otherwise records, for each, that it was not checked and why.',
  async run(job) {
    const S = job.ctx.store;
    const st = S.readJson<Structure>(d(job, 'structure.json'));
    const sc = S.readJson<Scope>(d(job, 'scope.json'));
    const { items } = usable(job);
    const text = new Map(items.map(({ c }) => [c.id, `${c.statement} ${c.quote}`]));
    const claimText = (id: string) => text.get(id) ?? '';
    let snap: SysSnapshot | null = null;
    let error: string | null = null;
    const g = job.kb.grounding;
    try {
    if (g?.kind === 'salesforce') {
      const names = st.objects.map((o) => o.name).filter((n) => /^[A-Za-z][A-Za-z0-9_]*$/.test(n));
      job.lanes(names.slice(0, 80).map((n) => ({ name: n, status: 'waiting' })));
      snap = await salesforceSnapshot(job.ctx, g.connectionId, names, (n, ok) => {
        const i = names.indexOf(n);
        if (i >= 0 && i < 80) job.lane(i, { status: ok ? 'done' : 'failed', detail: ok ? 'described' : 'not found or not readable' });
      });
    } else if (g?.kind === 'schema') {
      snap = parseSchemaFile(g.fileName, S.readBytes(kbPath(job.kb.id, 'grounding', 'schema', g.fileName)));
    }
    } catch (e) {
      // The system could not be read: nothing is claimed about it, and stage 5 reports grounding as blocked.
      error = (e as Error).message.slice(0, 300);
      snap = null;
    }
    const noneStatus: LiveStatus = job.kb.platform === 'other' && !error ? 'not_applicable' : 'not_checked';
    const facts = checkLive(st, snap, noneStatus, error ? `The live check failed: ${error}` : sc.planes.live.reason, claimText);
    const snapHash = snap ? hashValue(snap) : null;
    if (snap) S.writeJson(d(job, 'system_snapshot.json'), { ...snap, hash: snapHash });
    S.writeLines(d(job, 'live.jsonl'), facts);
    const count = (s: LiveStatus) => facts.filter((f) => f.status === s).length;
    const meta = { adapter: sc.adapter, error, system: snap?.system ?? null, takenAt: snap?.takenAt ?? null, snapshotHash: snapHash, reason: sc.planes.live.reason, evidenced: count('evidenced'), missing: count('missing'), mismatch: count('mismatch'), not_checked: count('not_checked'), not_applicable: count('not_applicable'), unreadable: snap?.unreadable ?? [] };
    S.writeJson(d(job, 'live.json'), meta);
    return {
      summary: error ? `Live check failed: ${error}` : snap ? `${snap.system}: ${meta.evidenced} evidenced, ${meta.missing} missing, ${meta.mismatch} mismatch, ${meta.not_checked} not checked` : `No live check: ${facts.length} fact(s) recorded as ${noneStatus.replace('_', ' ')}`,
      counts: { evidenced: meta.evidenced, missing: meta.missing, mismatch: meta.mismatch, not_checked: meta.not_checked, not_applicable: meta.not_applicable },
    };
  },
};

// ---------------------------------------------------------------- 4D coverage + dependencies

const entityId = (name: string) => `entity:${squash(name).replace(/\s+/g, '_')}`;
const worst = (ss: LiveStatus[]): LiveStatus => (ss.includes('mismatch') ? 'mismatch' : ss.includes('missing') ? 'missing' : ss.includes('evidenced') ? 'evidenced' : ss.includes('not_checked') ? 'not_checked' : 'not_applicable');

const coverage: StepDef = {
  id: '4D',
  stage: 4,
  title: 'Coverage matrix and dependencies',
  about: 'One row per topic (page, object, named gap) showing what the documents, the structure map, the screens and the live check say about it. Then the dependency graph both ways: what each part uses, and what is affected if it changes.',
  async run(job) {
    const S = job.ctx.store;
    const { pages, wd } = usable(job);
    const st = S.readJson<Structure>(d(job, 'structure.json'));
    const facts = S.lines<LiveFact>(d(job, 'live.jsonl'));
    const sc = S.readJson<Scope>(d(job, 'scope.json'));
    const w3 = stage3Wave(job);
    const pageGaps = S.lines<Gap>(job.k('map', w3, 'page_gaps.jsonl'));
    const s1 = S.readJson<{ wave: string } | null>(job.k('active', 'stage1.json'), null)?.wave ?? job.run.id;
    const carried = S.lines<Gap>(job.k('waves', s1, 'registers', 'gaps.jsonl'));
    const subjectsOf = (claims: Set<string>) => facts.filter((f) => f.claim && claims.has(f.claim));
    const rows: CoverageRow[] = [];
    for (const p of pages) {
      const w = wd(p.rec.activeWave!);
      const cl = p.cited.map((c) => w.claims.get(c)).filter((c): c is Claim => !!c);
      const ids = new Set(p.cited);
      const structural = cl.filter((c) => c.entities.some((e) => st.objects.some((o) => o.name === e.name || o.fields.some((f) => f.name === e.name)) || st.orphanFields.some((f) => f.name === e.name))).length;
      const shot = cl.some((c) => w.refs.get(c.sectionRef)?.evidenceType === 'screenshot');
      const lf = subjectsOf(ids);
      rows.push({
        id: p.rec.id,
        kind: 'page',
        topic: p.rec.title,
        module: p.rec.module,
        page: p.rec.id,
        gaps: pageGaps.filter((g) => g.ref === p.rec.id).map((g) => g.id),
        docs: p.cited.length,
        structure: structural,
        ui: cl.some((c) => c.kind === 'step') ? 'steps' : shot ? 'screenshot' : 'none',
        live: lf.length ? worst(lf.map((f) => f.status)) : sc.adapter === 'none' ? (job.kb.platform === 'other' ? 'not_applicable' : 'not_checked') : 'not_applicable',
      });
    }
    const pageIds = new Set(pages.map((p) => p.rec.id));
    for (const o of st.objects) {
      const lf = facts.filter((f) => f.subject === o.name || f.subject.startsWith(`${o.name}.`) || f.subject.startsWith(`${o.name} `));
      const home = o.home && pageIds.has(o.home) ? o.home : undefined;
      rows.push({ id: entityId(o.name), kind: 'object', topic: o.name, module: o.module, page: home, gaps: home ? [] : [`no home page for ${o.name}`], docs: o.claims.length, structure: o.fields.length + o.lookups.length + (o.recordTypes.length ? 1 : 0), ui: st.uiSteps.some((u) => u.touches.includes(o.name)) ? 'steps' : 'none', live: lf.length ? worst(lf.map((f) => f.status)) : 'not_checked' });
    }
    for (const g of carried) rows.push({ id: g.id, kind: 'gap', topic: g.title, module: '', gaps: [g.id], docs: 0, structure: 0, ui: 'none', live: 'not_applicable' });
    S.writeJson(d(job, 'coverage.json'), rows);

    // Dependency graph: page links from the active graph + structure links.
    const s2 = job.run.stages.includes(2) ? job.run.id : S.readJson<{ wave: string } | null>(job.k('active', 'stage2.json'), null)?.wave;
    const graph = s2 ? S.readJson<{ edges: Edge[]; nodes: { id: string; label: string; kind: string }[] }>(job.k('graph', s2, 'graph.json'), { edges: [], nodes: [] }) : { edges: [], nodes: [] };
    const nodes = new Map<string, { id: string; label: string; kind: string }>();
    for (const p of pages) nodes.set(p.rec.id, { id: p.rec.id, label: p.rec.title, kind: 'page' });
    const ent = (name: string, kind: string) => {
      const id = entityId(name);
      if (!nodes.has(id)) nodes.set(id, { id, label: name, kind });
      return id;
    };
    const edges: { from: string; to: string; type: string; claim?: string }[] = [];
    for (const e of graph.edges) if (['uses', 'configures', 'depends_on'].includes(e.type) && pageIds.has(e.from) && pageIds.has(e.to)) edges.push({ from: e.from, to: e.to, type: e.type });
    for (const o of st.objects) {
      const oid = ent(o.name, 'object');
      for (const f of o.fields) edges.push({ from: ent(f.name, 'field'), to: oid, type: 'belongs_to', claim: f.claims[0] });
      for (const l of o.lookups) edges.push({ from: oid, to: ent(l.to, 'object'), type: 'lookup', claim: l.claim });
      if (o.home && pageIds.has(o.home)) edges.push({ from: o.home, to: oid, type: 'describes' });
    }
    for (const a of st.automation) {
      if (!a.objects.length) continue;
      const aid = `auto:${shortId(hashValue(a.name)).slice(0, 10)}`;
      nodes.set(aid, { id: aid, label: a.named ? a.name : `automation: ${a.name.slice(0, 50)}`, kind: 'automation' });
      for (const x of a.objects) edges.push({ from: aid, to: ent(x, 'object'), type: 'acts_on', claim: a.claim });
    }
    for (const u of st.uiSteps) for (const x of u.touches) edges.push({ from: u.page, to: ent(x, st.objects.some((o) => o.name === x) ? 'object' : 'field'), type: 'writes', claim: u.claim });
    const uniq = new Map(edges.map((e) => [`${e.from}|${e.to}|${e.type}`, e]));
    const all = [...uniq.values()];
    const reverse = new Map<string, string[]>();
    for (const e of all) reverse.set(e.to, [...(reverse.get(e.to) ?? []), e.from]);
    // Impact: what may be affected if a node changes = everything that reaches it within 3 hops.
    const impact: Record<string, string[]> = {};
    for (const id of nodes.keys()) {
      const seen = new Set<string>();
      let frontier = [id];
      for (let hop = 0; hop < 3 && frontier.length; hop++) {
        frontier = frontier.flatMap((n) => reverse.get(n) ?? []).filter((n) => n !== id && !seen.has(n) && !!seen.add(n));
      }
      if (seen.size) impact[id] = [...seen];
    }
    S.writeJson(d(job, 'deps.json'), { nodes: [...nodes.values()], edges: all, impact });
    const gapRows = rows.filter((r) => !r.page).length;
    return { summary: `${rows.length} coverage row(s) (${gapRows} without a page); ${nodes.size} dependency node(s), ${all.length} edge(s)`, counts: { rows: rows.length, gapRows, nodes: nodes.size, edges: all.length } };
  },
};

// ---------------------------------------------------------------- 4E negative cases

const negatives: StepDef = {
  id: '4E',
  stage: 4,
  title: 'Negative cases',
  about: `Sub-agents, one per module, write ${NEG_MIN}–${NEG_MAX} negative cases: what happens when someone breaks a documented rule or limit, skips a setting or hits a known issue. Code keeps only cases tied to a verified claim.`,
  async run(job) {
    const S = job.ctx.store;
    const { pages, items } = usable(job);
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    const kinds = ['limit', 'rule', 'issue', 'setting'];
    const done = new Set(S.lines<NegCase>(d(job, 'negatives.jsonl')).map((n) => n.module));
    job.lanes(modules.map((mdl) => ({ name: mdl, status: done.has(mdl) ? 'done' : 'waiting' })));
    await mapLimit(modules, job.ctx.cfg.llm.parallel, async (mod, i) => {
      if (done.has(mod)) return;
      job.checkPause();
      job.lane(i, { status: 'working' });
      const pool = items.filter(({ c, p }) => p.rec.module === mod && kinds.includes(c.kind));
      const uniq = new Map(pool.map((x) => [x.c.id, x]));
      const offered = [...uniq.values()].slice(0, 30);
      const allowed = new Map(offered.map((x) => [x.c.id, x]));
      const drafts = offered.length ? await job.brain.negatives(mod, offered.map(({ c }) => ({ id: c.id, statement: c.statement, kind: c.kind }))) : [];
      const kept: NegCase[] = [];
      const used = new Set<string>();
      for (const n of drafts) {
        const src = allowed.get(n.claim);
        const sc = n.scenario.trim().slice(0, 400);
        const ex = n.expected.trim().slice(0, 400);
        if (!src || used.has(n.claim) || sc.length < 10 || ex.length < 10 || overclaims(`${sc} ${ex}`).length) continue;
        used.add(n.claim);
        kept.push({ id: `neg-${shortId(hashValue(`${mod}:${n.claim}:${sc}`)).slice(0, 10)}`, module: mod, scenario: sc, expected: ex, claim: n.claim, page: src.p.rec.id, kind: src.c.kind });
        if (kept.length >= NEG_MAX) break;
      }
      for (const k of kept) S.append(d(job, 'negatives.jsonl'), k);
      if (!kept.length) S.append(d(job, 'negatives_empty.jsonl'), { module: mod, offered: offered.length });
      job.lane(i, { status: kept.length >= NEG_MIN ? 'done' : 'failed', detail: `${kept.length} case(s) from ${offered.length} rule/limit/setting/issue claim(s)` });
    });
    const all = S.lines<NegCase>(d(job, 'negatives.jsonl'));
    const short = modules.filter((mod) => all.filter((n) => n.module === mod).length < NEG_MIN);
    return { summary: `${all.length} negative case(s) in ${modules.length} module(s); ${short.length} module(s) below ${NEG_MIN}`, counts: { cases: all.length, short: short.length } };
  },
};

// ---------------------------------------------------------------- 4F all-sides summary + gate

export function planeScores(sc: Scope, rows: CoverageRow[], st: Structure, facts: LiveFact[]): Record<'docs' | 'structure' | 'ui' | 'live', PlaneScore> {
  const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : null);
  const status = (s: number | null): PlaneScore['status'] => (s === null ? 'not_applicable' : s >= 80 ? 'proven' : s >= 40 ? 'partial' : 'unproven');
  const pr = rows.filter((r) => r.kind === 'page');
  const docs = pct(pr.filter((r) => r.docs > 2).length, pr.length);
  const ost = st.objects.length ? pct(st.objects.filter((o) => o.fields.length || o.lookups.length || o.recordTypes.length).length, st.objects.length) : null;
  const ui = sc.planes.ui.applies ? pct(pr.filter((r) => r.ui !== 'none').length, pr.length) : null;
  const checkable = facts.filter((f) => f.status !== 'not_applicable');
  const ev = facts.filter((f) => f.status === 'evidenced').length;
  const liveScore = sc.adapter === 'none' ? null : pct(ev, checkable.length);
  return {
    docs: { score: docs, status: status(docs), detail: `${pr.filter((r) => r.docs > 2).length} of ${pr.length} page(s) cite more than 2 verified claims.` },
    structure: { score: ost, status: status(ost), detail: st.objects.length ? `${st.objects.filter((o) => o.fields.length || o.lookups.length || o.recordTypes.length).length} of ${st.objects.length} object(s) have fields, links or record types mapped; ${st.orphanFields.length} field(s) without a known object.` : 'No objects are named in the claims.' },
    ui: { score: ui, status: status(ui), detail: sc.planes.ui.applies ? `${pr.filter((r) => r.ui !== 'none').length} of ${pr.length} page(s) have steps or screenshots.` : sc.planes.ui.reason },
    live:
      sc.adapter === 'none'
        ? { score: null, status: sc.platform === 'other' ? 'not_applicable' : 'unproven', detail: sc.planes.live.reason }
        : { score: liveScore, status: status(liveScore), detail: `${ev} of ${checkable.length} structural fact(s) evidenced in the live system; ${facts.filter((f) => f.status === 'missing').length} missing, ${facts.filter((f) => f.status === 'mismatch').length} mismatch.` },
  };
}

const gate4: StepDef = {
  id: '4F',
  stage: 4,
  title: 'All-sides summary and gate',
  about: 'Scores each view (documents, structure, screens, live system) honestly, then code checks the deep pass: earlier gates passed, every structure line cites a verified claim, every coverage row has a page or a named gap, dependencies point to known parts, negative cases are tied to claims, and the live check claims nothing it did not see.',
  async run(job) {
    const S = job.ctx.store;
    const checks: Check[] = [];
    const add = (c: Check) => checks.push(c);
    const { pages, wd } = usable(job);
    // Earlier gates.
    const prior: string[] = [];
    for (const n of [1, 2, 3]) {
      const v = job.run.stages.includes(n) ? job.run.gates[String(n)] : S.readJson<{ verdict: string } | null>(job.k('active', `stage${n}.json`), null)?.verdict;
      if (v !== 'PASS' && v !== 'PASS_WITH_GAPS') prior.push(`stage ${n}: ${v ?? 'not active'}`);
    }
    add({ id: 'prior', label: 'Stages 1–3 passed their gates', ok: !prior.length, severity: 'fail', detail: prior.length ? prior.join('; ') : 'all passed', items: prior });
    const sc = S.readJson<Scope>(d(job, 'scope.json'));
    const st = S.readJson<Structure>(d(job, 'structure.json'));
    const facts = S.lines<LiveFact>(d(job, 'live.jsonl'));
    const meta = S.readJson<any>(d(job, 'live.json'));
    const rows = S.readJson<CoverageRow[]>(d(job, 'coverage.json'));
    const deps = S.readJson<{ nodes: { id: string }[]; edges: { from: string; to: string; type: string }[] }>(d(job, 'deps.json'));
    const negs = S.lines<NegCase>(d(job, 'negatives.jsonl'));
    // Structure maps cite verified claims.
    const allClaims = new Map<string, { kind: string; ok: boolean }>();
    for (const p of pages) {
      const w = wd(p.rec.activeWave!);
      for (const id of p.cited) allClaims.set(id, { kind: w.claims.get(id)?.kind ?? '', ok: !!w.claims.get(id) && w.support.get(id)?.status !== 'unsupported' });
    }
    const smap: string[] = [];
    const wording: string[] = [];
    for (const f of S.list(d(job, 'structure'))) {
      const md = S.readText(d(job, 'structure', f));
      const defs = new Set([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((x) => x[1]));
      const ec = enforceCitations(strip(md), defs);
      if (ec.removed.length) smap.push(`structure/${f}: ${ec.removed.length} uncited line(s)`);
      const bad = [...defs].filter((x) => !allClaims.get(x)?.ok);
      if (bad.length) smap.push(`structure/${f}: ${bad.length} claim(s) not verified`);
      const dead = [...md.matchAll(/\(page:([^)]+)\)/g)].map((x) => x[1]).filter((id) => !pages.some((p) => p.rec.id === id));
      if (dead.length) smap.push(`structure/${f}: ${dead.length} dead link(s)`);
      const oc = overclaims(strip(md));
      if (oc.length) wording.push(`structure/${f}: ${oc.join(', ')}`);
    }
    add({ id: 'structure', label: 'Structure maps cite verified claims and link to live pages only', ok: !smap.length, severity: 'fail', detail: `${S.list(d(job, 'structure')).length} map(s), ${smap.length} problem(s)`, items: smap });
    const noHome = rows.filter((r) => !r.page && !r.gaps.length);
    add({ id: 'coverage', label: 'Every coverage row has a page or a named gap', ok: !noHome.length, severity: 'fail', detail: `${rows.length} row(s), ${noHome.length} with neither`, items: noHome.map((r) => r.topic) });
    const ids = new Set(deps.nodes.map((n) => n.id));
    const dangling = deps.edges.filter((e) => !ids.has(e.from) || !ids.has(e.to));
    add({ id: 'deps', label: 'Every dependency points to a known page, object, field or automation', ok: !dangling.length, severity: 'fail', detail: `${deps.edges.length} edge(s), ${dangling.length} dangling`, items: dangling.map((e) => `${e.from} → ${e.to}`).slice(0, 50) });
    const badNeg = negs.filter((n) => !allClaims.get(n.claim)?.ok || !['limit', 'rule', 'issue', 'setting'].includes(allClaims.get(n.claim)!.kind));
    for (const n of negs) if (overclaims(`${n.scenario} ${n.expected}`).length) wording.push(`negative case ${n.id}`);
    add({ id: 'negatives', label: 'Every negative case is tied to a verified rule, limit, setting or known issue', ok: !badNeg.length, severity: 'fail', detail: `${negs.length} case(s), ${badNeg.length} not tied`, items: badNeg.map((n) => n.id) });
    // Honest live check.
    const lie: string[] = [];
    for (const f of facts) {
      if (!LIVE.includes(f.status)) lie.push(`${f.subject}: unknown status ${f.status}`);
      if (['evidenced', 'missing', 'mismatch'].includes(f.status) && !meta.snapshotHash) lie.push(`${f.subject}: ${f.status} without a system snapshot`);
      if (f.claim && !allClaims.has(f.claim)) lie.push(`${f.subject}: cites an unknown claim`);
    }
    if (meta.snapshotHash) {
      const snap = S.readJson<any>(d(job, 'system_snapshot.json'), null);
      const { hash, ...rest } = snap ?? {};
      if (!snap || hashValue(rest) !== hash || hash !== meta.snapshotHash) lie.push('system snapshot changed after the check');
    }
    add({ id: 'honest', label: 'The live check claims only what it saw (a snapshot backs every evidenced, missing or mismatch fact)', ok: !lie.length, severity: 'fail', detail: sc.adapter === 'none' ? `No live system: ${facts.length} fact(s) marked not checked or not applicable` : `${meta.system}: ${facts.length} fact(s)`, items: lie.slice(0, 50) });
    add({ id: 'wording', label: 'No over-claims in structure maps or negative cases', ok: !wording.length, severity: 'fail', detail: `${wording.length} problem(s)`, items: wording });
    // Gaps.
    const modules = sc.modules;
    const shortMods = modules.filter((mod) => negs.filter((n) => n.module === mod).length < NEG_MIN);
    add({ id: 'neg_count', label: `${NEG_MIN}–${NEG_MAX} negative cases per module`, ok: !shortMods.length, severity: 'gap', detail: `${modules.length - shortMods.length} of ${modules.length} module(s)`, items: shortMods.map((mod) => `${mod}: ${negs.filter((n) => n.module === mod).length} case(s) — add sources with rules, limits or known issues`) });
    const missing = facts.filter((f) => f.status === 'missing');
    const mismatch = facts.filter((f) => f.status === 'mismatch');
    add({ id: 'live_missing', label: 'Everything the documents name exists in the live system', ok: !missing.length, severity: 'gap', detail: sc.adapter === 'none' ? 'not checked' : `${missing.length} missing`, items: missing.map((f) => `${f.subject}: ${f.detail}`) });
    add({ id: 'live_mismatch', label: 'The live system agrees with the documents', ok: !mismatch.length, severity: 'gap', detail: sc.adapter === 'none' ? 'not checked' : `${mismatch.length} mismatch(es)`, items: mismatch.map((f) => `${f.subject}: ${f.detail}`) });
    const orphanOpen = st.orphanFields.filter((f) => !facts.some((x) => x.subject === f.name && x.status === 'evidenced'));
    add({ id: 'orphans', label: 'Every field has a known object', ok: !orphanOpen.length, severity: 'gap', detail: `${orphanOpen.length} field(s) without a known object`, items: orphanOpen.map((f) => f.name) });
    const gapRows = rows.filter((r) => !r.page);
    add({ id: 'gap_rows', label: 'Every topic has a page', ok: !gapRows.length, severity: 'gap', detail: `${rows.length - gapRows.length} of ${rows.length} row(s) have a page`, items: gapRows.map((r) => r.topic).slice(0, 50) });
    if (meta.error) add({ id: 'live_failed', label: 'The live system could be read', ok: false, severity: 'gap', detail: meta.error });
    if (sc.adapter === 'none') add({ id: 'live_none', label: 'Checked against a live system', ok: job.kb.platform === 'other', severity: job.kb.platform === 'other' ? 'info' : 'gap', detail: sc.planes.live.reason });

    const scores = planeScores(sc, rows, st, facts);
    S.writeJson(d(job, 'summary.json'), { wave: job.run.id, planes: scores, adapter: sc.adapter, system: meta.system, at: new Date().toISOString() });
    const snapshot = { wave: job.run.id, files: ['structure'].flatMap((dir) => S.list(d(job, dir)).map((f) => [`${dir}/${f}`, hashBytes(S.readText(d(job, dir, f)))])), structure: hashValue(st), live: hashValue(facts), coverage: hashValue(rows), deps: hashValue(deps), negatives: hashValue(negs), scores: hashValue(scores) };
    const snapHash = hashValue(snapshot);
    S.writeJson(d(job, 'snapshot.json'), { ...snapshot, hash: snapHash });
    const g = gate(4, checks, snapHash);
    S.writeJson(d(job, 'gate.json'), g);
    S.writeJson(job.w('gates', 'stage4.json'), g);
    job.run.gates['4'] = g.verdict;
    if (g.verdict !== 'PASS' && g.verdict !== 'PASS_WITH_GAPS') return { summary: `Gate ${g.verdict}: deep pass not activated` };
    // Gap register for the review inbox.
    const gid = (k: string, r: string) => `gap-${shortId(hashValue(`${k}:${r}`)).slice(0, 10)}`;
    const gaps: Gap[] = [
      ...missing.map((f) => ({ id: gid('missing', f.id), kind: 'live_missing' as const, ref: f.id, title: f.subject, detail: f.detail })),
      ...mismatch.map((f) => ({ id: gid('mismatch', f.id), kind: 'live_mismatch' as const, ref: f.id, title: f.subject, detail: f.detail })),
      ...orphanOpen.map((f) => ({ id: gid('orphan', f.name), kind: 'orphan_field' as const, ref: f.name, title: f.name, detail: 'The documents do not say which object this field is on.' })),
      ...shortMods.map((mod) => ({ id: gid('neg', mod), kind: 'few_negatives' as const, ref: mod, title: `${mod}: negative cases`, detail: `Fewer than ${NEG_MIN} negative cases: the sources state few rules, limits or known issues.` })),
      ...(sc.adapter === 'none' && job.kb.platform !== 'other' ? [{ id: gid('nolive', job.kb.id), kind: 'no_live_check' as const, ref: job.kb.id, title: 'No live check', detail: sc.planes.live.reason }] : []),
    ];
    S.writeLines(d(job, 'gaps.jsonl'), gaps);
    const badge = g.verdict === 'PASS' ? 'DEEP_MAPPED' : 'DEEP_GAPS';
    const exit: Record<string, unknown> = { stage: 4, wave: job.run.id, verdict: g.verdict, badge, snapshotHash: snapHash, gateHash: hashValue(g) };
    exit.hash = hashValue(exit);
    S.writeJson(job.w('exit', 'stage4.json'), exit);
    const att: Record<string, unknown> = { validator: VALIDATOR, exitHash: exit.hash, at: new Date().toISOString() };
    att.hash = hashValue(att);
    S.writeJson(job.w('exit', 'stage4_attestation.json'), att);
    const live = { adapter: sc.adapter, error: meta.error ?? null, system: meta.system, evidenced: meta.evidenced, missing: meta.missing, mismatch: meta.mismatch, not_checked: meta.not_checked, not_applicable: meta.not_applicable, takenAt: meta.takenAt };
    S.writeJson(job.k('active', 'stage4.json'), { wave: job.run.id, verdict: g.verdict, badge, live, exitHash: exit.hash, attestationHash: att.hash, at: att.at });
    return { summary: `Gate ${g.verdict} (${badge}); live: ${sc.adapter === 'none' ? 'not checked' : `${meta.evidenced} evidenced, ${meta.missing} missing, ${meta.mismatch} mismatch`}` };
  },
};

export const STAGE4_STEPS: StepDef[] = [scope, structureStep, live, coverage, negatives, gate4];
