import type { Ctx } from '../context';
import type { LiveFact, SysSnapshot } from '../grounding/types';
import { slugify } from '../ingest/sections';
import { getKb, kbPath, listSources } from '../kb';
import type { PageRecord } from '../pipeline/stage1';
import type { NegCase, Structure } from '../pipeline/stage4';
import { fieldOwners, liveLabel, type Family, type RouteEntry } from '../pipeline/stage5';
import type { Claim, Edge, SectionRef, Support } from '../pipeline/types';
import { hashBytes } from '../util/hash';
import { HttpError } from '../util/misc';

/**
 * Promotion and the knowledge pack (spec §9).
 *
 * Promoting copies what is active now (stages 1–5) into an immutable folder kb/<id>/versions/<version>/.
 * The pack is plain files, so it can be read from a folder or served over HTTP, and other tools (Forge
 * Orgsmith, Forge Agent) never see work in progress:
 *
 *   pack.json        manifest: product, modules, version, badge, live-check state, file hashes
 *   pages/<module>/<page>.md   cited pages (front matter: id, module, kind, version, wave, status)
 *   claims.jsonl     every cited claim: statement, quote, source, kind, page, disputed
 *   graph.json       pages, entities and typed links
 *   objects.json     one card per object: what the documents say and what the live system has
 *                    (fields, values, record types, links, automation, rules, known issues, negative cases,
 *                    impact). The card an agent reads before it proposes a change.
 *   router.json      known issues: symptom → page, cause and workaround lines, objects, live state
 *   negatives.json   things that must NOT happen (regression checks for a change)
 *   live.json        the live check: what it was, what it confirmed, what differs
 *   system.json      the live system's structure as read in stage 4 (no records)
 *   prompts/<module>.md  context for an AI agent
 *   clients/<client>.md  one client's customisations (stage 3), every line cited; client facts stay out of
 *                    object cards, rules and impact unless a caller asks for that client
 *   CHANGES.md, changes.json  what changed since the previous version
 *
 * Nothing in a pack is new knowledge: every line comes from a gated stage output.
 */

export const PACK_SCHEMA = 'forgewiki.pack/1';

export interface Line {
  claim: string;
  text: string;
}
export interface ObjectCard {
  name: string;
  label?: string;
  module: string;
  home?: string;
  pages: string[];
  definition: Line[];
  fields: { name: string; label?: string; type?: string; documented: Line[]; live: string; detail: string }[];
  /** Custom fields the live system has on this object that no document mentions. */
  undocumentedFields: { name: string; label?: string; type: string }[];
  values: { field: string; documented: Line[]; system?: string[]; live: string; detail: string }[];
  recordTypes: { documented: string[]; system?: string[] };
  links: { direction: 'out' | 'in'; object: string; line?: Line }[];
  automation: { name: string; kind?: string; documented?: Line; inSystem: boolean; live: string }[];
  rules: Line[];
  steps: Line[];
  issues: { route: string; title: string; symptom: string }[];
  negatives: { scenario: string; expected: string; claim: string }[];
  /** Pages and entities that may be affected when this object changes (from the dependency map). */
  impact: { id: string; label: string; kind: string }[];
  live: string;
  completeness?: number;
  /** Client customisations that name this object (never mixed into the lines above). */
  customisations: { client: string; claim: string; text: string }[];
}
export interface PackClaim {
  id: string;
  page: string;
  module: string;
  kind: Claim['kind'];
  statement: string;
  quote: string;
  source: string;
  status: 'supported' | 'conditional';
  condition?: string;
  disputed: boolean;
  entities: string[];
  /** A client's customisation; absent for the base product. */
  client?: string;
}
export interface PackManifest {
  schema: typeof PACK_SCHEMA;
  kb: { id: string; name: string; product: string; platform: string; scope: string; modules: string[]; clients?: string[] };
  version: string;
  previous: string | null;
  promotedAt: string;
  promotedBy: string;
  note: string;
  waves: Record<string, string | null>;
  verdicts: Record<string, string | null>;
  badge: string | null;
  score: { questions: number; total: number; ratio: number } | null;
  live: { label: string; adapter: string; system: string | null; takenAt: string | null; evidenced: number; missing: number; mismatch: number; error: string | null };
  counts: { pages: number; claims: number; objects: number; routes: number; negatives: number; differences: number };
  files: Record<string, string>;
  hash: string;
}
export interface VersionEntry {
  version: string;
  promotedAt: string;
  promotedBy: string;
  note: string;
  badge: string | null;
  score: number | null;
  hash: string;
  summary: string;
}

/** A rule or limit, or a fact worded as one ("events above 5000 USD require approval"). */
export const isRule = (c: PackClaim) => c.kind === 'rule' || c.kind === 'limit' || (c.kind === 'fact' && /\b(must|requires?|cannot|can't|only|maximum|minimum|at (least|most)|above|below|never|always)\b/i.test(c.statement));

const versionsFile = (kbId: string) => kbPath(kbId, 'versions', 'versions.json');
export const versionDir = (kbId: string, v: string, ...rest: string[]) => kbPath(kbId, 'versions', v, ...rest);
export const listVersions = (ctx: Ctx, kbId: string): VersionEntry[] => ctx.store.readJson<VersionEntry[]>(versionsFile(kbId), []);
export const currentVersion = (ctx: Ctx, kbId: string): string | null => listVersions(ctx, kbId).at(-1)?.version ?? null;

function nextVersion(prev: string | null, major: boolean): string {
  if (!prev) return '1.0';
  const [a, b] = prev.split('.').map(Number);
  return major ? `${a + 1}.0` : `${a}.${b + 1}`;
}

/** Everything active now, assembled into pack files (in memory). */
export function assemble(ctx: Ctx, kbId: string): { files: Map<string, string>; meta: Omit<PackManifest, 'schema' | 'version' | 'previous' | 'promotedAt' | 'promotedBy' | 'note' | 'files' | 'hash'> } {
  const S = ctx.store;
  const kb = getKb(ctx, kbId);
  const active = (n: number) => S.readJson<any>(kbPath(kbId, 'active', `stage${n}.json`), null);
  const a = [1, 2, 3, 4, 5].map(active);
  if (!a[0]) throw new HttpError(409, 'Nothing to promote: no wave has passed stage 1 yet.');
  const files = new Map<string, string>();
  const labels = new Map(listSources(ctx, kbId).map((s) => [s.id, s.label]));

  // Pages and their claims.
  const regs = new Map<string, { claims: Map<string, Claim>; support: Map<string, Support>; refs: Map<string, SectionRef> }>();
  const reg = (wave: string) => {
    if (!regs.has(wave)) {
      const r = (n: string) => kbPath(kbId, 'waves', wave, 'registers', `${n}.jsonl`);
      regs.set(wave, { claims: new Map(S.lines<Claim>(r('claims')).map((c) => [c.id, c])), support: new Map(S.lines<Support>(r('claim_support')).map((s) => [s.claimId, s])), refs: new Map(S.lines<SectionRef>(r('sections')).map((s) => [s.ref, s])) });
    }
    return regs.get(wave)!;
  };
  const recs = S.list(kbPath(kbId, 'pages'))
    .map((id) => S.readJson<PageRecord>(kbPath(kbId, 'pages', id, 'page.json')))
    .filter((p) => p.activeRevision)
    .sort((x, y) => x.id.localeCompare(y.id));
  const claims: PackClaim[] = [];
  const claimText = new Map<string, string>();
  for (const p of recs) {
    const md = S.readText(kbPath(kbId, 'pages', p.id, 'revisions', `${p.activeRevision}.md`));
    const wave = p.revisions.find((r) => r.id === p.activeRevision)?.wave ?? p.activeWave!;
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(md)?.[1] ?? '';
    const status = /^status:\s*(.+)$/m.exec(fm)?.[1] ?? 'unreviewed';
    const evidence = /^evidence:\s*(.+)$/m.exec(fm)?.[1] ?? 'documentation';
    const body = md.replace(/^---[\s\S]*?---\n/, '');
    files.set(`pages/${slugify(p.module)}/${p.id}.md`, `---\nid: ${p.id}\ntitle: ${JSON.stringify(p.title)}\nmodule: ${JSON.stringify(p.module)}\nkind: ${p.kind}\n${p.client ? `client: ${JSON.stringify(p.client)}\n` : ''}wave: ${wave}\nstatus: ${status}\nevidence: ${evidence}\n---\n${body}`);
    const r = reg(wave);
    for (const id of new Set([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((m) => m[1]))) {
      const c = r.claims.get(id);
      const sup = r.support.get(id);
      if (!c || !sup || sup.status === 'unsupported' || claimText.has(id)) continue;
      const ref = r.refs.get(c.sectionRef);
      claimText.set(id, c.statement);
      claims.push({ id, page: p.id, module: p.module, ...(c.client ? { client: c.client } : {}), kind: c.kind, statement: c.statement, quote: c.quote, source: ref ? `${labels.get(ref.sourceId) ?? ''} › ${ref.trail.join(' › ')}` : '', status: sup.status as 'supported' | 'conditional', ...(sup.condition ? { condition: sup.condition } : {}), disputed: sup.condition === 'sources disagree', entities: c.entities.map((e) => e.name) });
    }
  }
  files.set('claims.jsonl', claims.map((c) => JSON.stringify(c)).join('\n') + (claims.length ? '\n' : ''));
  const line = (id: string | undefined): Line | undefined => (id && claimText.has(id) ? { claim: id, text: claimText.get(id)! } : undefined);
  const lines = (ids: string[]) => [...new Set(ids)].map(line).filter((x): x is Line => !!x);

  // Graph.
  const graph = a[1] ? S.readJson<{ nodes: unknown[]; edges: Edge[] }>(kbPath(kbId, 'graph', a[1].wave, 'graph.json'), { nodes: [], edges: [] }) : { nodes: [], edges: [] };
  files.set('graph.json', JSON.stringify({ nodes: graph.nodes, edges: graph.edges }, null, 1));

  // Deep (stage 4) and expert (stage 5).
  const d = (f: string) => (a[3] ? kbPath(kbId, 'deep', a[3].wave, f) : '');
  const st: Structure = a[3] ? S.readJson<Structure>(d('structure.json')) : { objects: [], orphanFields: [], automation: [], uiSteps: [] };
  const facts: LiveFact[] = a[3] ? S.lines<LiveFact>(d('live.jsonl')) : [];
  const negs: NegCase[] = a[3] ? S.lines<NegCase>(d('negatives.jsonl')) : [];
  const deps = a[3] ? S.readJson<{ nodes: { id: string; label: string; kind: string }[]; impact: Record<string, string[]> }>(d('deps.json'), { nodes: [], impact: {} }) : { nodes: [], impact: {} };
  const snap: SysSnapshot | null = a[3] ? S.readJson<SysSnapshot | null>(d('system_snapshot.json'), null) : null;
  const liveMeta = a[3] ? S.readJson<any>(d('live.json'), {}) : {};
  const x = (f: string) => (a[4] ? kbPath(kbId, 'expert', a[4].wave, f) : '');
  const router: RouteEntry[] = a[4] ? S.readJson<RouteEntry[]>(x('router.json'), []) : [];
  const fams: Family[] = a[4] ? S.readJson<Family[]>(x('families.json'), []) : [];

  // Object cards.
  const owners = fieldOwners(st, facts);
  const sysObj = new Map((snap?.objects ?? []).map((o) => [o.name, o]));
  const depNode = new Map(deps.nodes.map((n) => [n.id, n]));
  const cards: ObjectCard[] = st.objects.map((o) => {
    const so = sysObj.get(o.name);
    const fieldNames = [...new Set([...o.fields.map((f) => f.name), ...[...owners].filter(([, ob]) => ob === o.name).map(([f]) => f)])];
    const names = [o.name, ...fieldNames];
    const named = (c: PackClaim) => c.entities.some((e) => names.includes(e)) || names.some((n) => c.statement.includes(n));
    // Rules often use the business word ("events with a budget above…"), not the API name: match labels too.
    const labelWords = [so?.label, ...fieldNames.map((f) => so?.fields.find((x) => x.name === f)?.label)].filter((l): l is string => !!l && l.length > 3);
    const byLabel = (c: PackClaim) => labelWords.some((l) => new RegExp(`\\b${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es)?\\b`, 'i').test(c.statement));
    const about = claims.filter((c) => !c.client && (named(c) || (isRule(c) && byLabel(c))));
    const custom = claims.filter((c) => c.client && (named(c) || byLabel(c)));
    const fact = (subject: string) => facts.find((f) => f.subject === subject || f.subject === `${o.name}.${subject}`);
    const docFields = fieldNames.map((fname) => {
      const sf = so?.fields.find((f) => f.name.toLowerCase() === fname.toLowerCase());
      const lf = fact(fname);
      return { name: fname, ...(sf?.label ? { label: sf.label } : {}), ...(sf?.type ? { type: sf.type } : {}), documented: lines([...(o.fields.find((f) => f.name === fname)?.claims ?? []), ...about.filter((c) => c.entities.includes(fname)).map((c) => c.id)]).slice(0, 6), live: lf?.status ?? (so ? (sf ? 'evidenced' : 'missing') : 'not_checked'), detail: lf?.detail ?? '' };
    });
    const known = new Set(fieldNames.map((f) => f.toLowerCase()));
    const valueFacts = facts.filter((f) => f.kind === 'picklist' && (f.subject.startsWith(`${o.name}.`) || fieldNames.some((n) => f.subject.startsWith(`${n} `) || f.subject.startsWith(`${o.name}.${n}`))));
    const valueFields = [...new Set([...o.picklists.map((p) => p.field), ...valueFacts.map((f) => f.subject.replace(`${o.name}.`, '').split(' ')[0])])];
    const autoDoc = st.automation.filter((au) => au.objects.includes(o.name));
    const autoSys = (snap?.automation ?? []).filter((au) => au.object === o.name);
    const impactIds = Object.entries(deps.impact).find(([k]) => depNode.get(k)?.label === o.name && depNode.get(k)?.kind === 'object')?.[1] ?? [];
    const fam = fams.find((f) => f.name === o.name);
    const ownFacts = facts.filter((f) => f.subject === o.name || f.subject.startsWith(`${o.name}.`) || fieldNames.includes(f.subject));
    const worst = ['mismatch', 'missing', 'evidenced', 'not_checked', 'not_applicable'].find((s) => ownFacts.some((f) => f.status === s)) ?? 'not_checked';
    return {
      name: o.name,
      ...(so?.label ? { label: so.label } : {}),
      module: o.module,
      ...(o.home ? { home: o.home } : {}),
      pages: [...new Set(about.map((c) => c.page))],
      definition: lines(o.claims.slice(0, 2)),
      fields: docFields,
      // A lookup to an object the documents already link to is documented by that link.
      undocumentedFields: (so?.fields ?? []).filter((f) => /__c$/i.test(f.name) && !known.has(f.name.toLowerCase()) && !(f.referenceTo ?? []).some((t) => o.lookups.some((l) => l.to === t))).map((f) => ({ name: f.name, ...(f.label ? { label: f.label } : {}), type: f.type })),
      values: valueFields.map((field) => {
        const lf = valueFacts.find((f) => f.subject.includes(field));
        const sf = so?.fields.find((f) => f.name === field);
        return { field, documented: lines([...o.picklists.filter((p) => p.field === field).map((p) => p.claim), ...(lf?.claim ? [lf.claim] : [])]), ...(sf?.picklist ? { system: sf.picklist } : {}), live: lf?.status ?? 'not_checked', detail: lf?.detail ?? '' };
      }),
      recordTypes: { documented: lines(o.recordTypes).map((l) => l.text), ...(so?.recordTypes ? { system: so.recordTypes } : {}) },
      links: [...o.lookups.map((l) => ({ direction: 'out' as const, object: l.to, line: line(l.claim) })), ...st.objects.filter((p) => p.lookups.some((l) => l.to === o.name)).map((p) => ({ direction: 'in' as const, object: p.name, line: line(p.lookups.find((l) => l.to === o.name)!.claim) }))],
      automation: [
        ...autoDoc.map((au) => {
          const sys = autoSys.find((s) => s.name === au.name);
          return { name: au.named ? au.name : `(unnamed) ${au.name.slice(0, 80)}`, ...(sys ? { kind: sys.kind } : {}), documented: line(au.claim), inSystem: !!sys, live: au.named ? (sys ? 'evidenced' : snap ? 'missing' : 'not_checked') : 'not_checked' };
        }),
        ...autoSys.filter((s) => !autoDoc.some((au) => au.name === s.name)).map((s) => ({ name: s.name, kind: s.kind, inSystem: true, live: 'undocumented' })),
      ],
      rules: lines(about.filter(isRule).map((c) => c.id)),
      steps: lines(about.filter((c) => c.kind === 'step').map((c) => c.id)).slice(0, 12),
      issues: router.filter((r) => r.objects.some((n) => names.includes(n))).map((r) => ({ route: r.id, title: r.title, symptom: r.symptom })),
      negatives: negs.filter((n) => about.some((c) => c.id === n.claim)).map((n) => ({ scenario: n.scenario, expected: n.expected, claim: n.claim })),
      impact: impactIds.map((id) => depNode.get(id)).filter((n): n is { id: string; label: string; kind: string } => !!n).slice(0, 40),
      live: snap ? worst : 'not_checked',
      ...(fam ? { completeness: fam.completeness } : {}),
      customisations: custom.map((c) => ({ client: c.client!, claim: c.id, text: c.statement })),
    };
  });
  files.set('objects.json', JSON.stringify(cards, null, 1));
  files.set('router.json', JSON.stringify(router.map((r) => ({ ...r, lines: lines(r.claims), checkLines: lines(r.checks) })), null, 1));
  files.set('negatives.json', JSON.stringify(negs, null, 1));
  const differences = facts.filter((f) => f.status === 'missing' || f.status === 'mismatch');
  const label = a[3] ? liveLabel(liveMeta, kb.platform) : 'Documentation only: no deep pass yet.';
  files.set('live.json', JSON.stringify({ label, adapter: liveMeta.adapter ?? 'none', system: liveMeta.system ?? null, takenAt: liveMeta.takenAt ?? null, error: liveMeta.error ?? null, facts }, null, 1));
  if (snap) files.set('system.json', JSON.stringify(snap, null, 1));
  if (a[3]) files.set('coverage.json', S.readText(d('coverage.json'), '[]'));
  if (a[2]) for (const f of S.list(kbPath(kbId, 'map', a[2].wave, 'clients'))) files.set(`clients/${f}`, S.readText(kbPath(kbId, 'map', a[2].wave, 'clients', f)));
  if (a[4]) for (const f of S.list(kbPath(kbId, 'expert', a[4].wave, 'prompts'))) files.set(`prompts/${f}`, S.readText(kbPath(kbId, 'expert', a[4].wave, 'prompts', f)));

  const meta = {
    kb: { id: kb.id, name: kb.name, product: kb.product, platform: kb.platform, scope: kb.scope, modules: [...new Set([...kb.modules, ...recs.map((p) => p.module)])], clients: [...new Set(recs.map((p) => p.client).filter((c): c is string => !!c))].sort() },
    waves: Object.fromEntries(a.map((m, i) => [String(i + 1), m?.wave ?? null])),
    verdicts: Object.fromEntries(a.map((m, i) => [String(i + 1), m?.verdict ?? null])),
    badge: a[4]?.badge ?? null,
    score: a[4]?.score ?? null,
    live: { label, adapter: liveMeta.adapter ?? 'none', system: liveMeta.system ?? null, takenAt: liveMeta.takenAt ?? null, evidenced: facts.filter((f) => f.status === 'evidenced').length, missing: facts.filter((f) => f.status === 'missing').length, mismatch: facts.filter((f) => f.status === 'mismatch').length, error: liveMeta.error ?? null },
    counts: { pages: recs.length, claims: claims.length, objects: cards.length, routes: router.length, negatives: negs.length, differences: differences.length },
  };
  return { files, meta };
}

// ---------------------------------------------------------------- what changed

export interface Changes {
  from: string | null;
  to: string;
  pages: { added: string[]; removed: string[]; changed: string[] };
  claims: { added: { id: string; statement: string; page: string }[]; removed: { id: string; statement: string; page: string }[] };
  objects: { added: string[]; removed: string[]; fieldsAdded: string[]; fieldsRemoved: string[] };
  live: { subject: string; from: string; to: string }[];
  routes: { added: string[]; removed: string[] };
  score: { from: number | null; to: number | null };
  badge: { from: string | null; to: string | null };
}

const pageTitle = (md: string) => /^title:\s*"?(.*?)"?$/m.exec(md)?.[1] ?? '';

export function diffPacks(prev: { files: Map<string, string>; manifest: Pick<PackManifest, 'version' | 'badge' | 'score'> } | null, cur: { files: Map<string, string>; version: string; badge: string | null; score: PackManifest['score'] }): Changes {
  const pagesOf = (f: Map<string, string>) => new Map([...f].filter(([k]) => k.startsWith('pages/')).map(([k, v]) => [k, v]));
  const claimsOf = (f: Map<string, string>) => new Map((f.get('claims.jsonl') ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PackClaim).map((c) => [c.id, c]));
  const json = <T>(f: Map<string, string>, n: string, fb: T): T => (f.has(n) ? (JSON.parse(f.get(n)!) as T) : fb);
  const pf = prev?.files ?? new Map<string, string>();
  const p0 = pagesOf(pf);
  const p1 = pagesOf(cur.files);
  const strip = (md: string) => md.replace(/^---[\s\S]*?---\n/, '');
  const c0 = claimsOf(pf);
  const c1 = claimsOf(cur.files);
  const o0 = json<ObjectCard[]>(pf, 'objects.json', []);
  const o1 = json<ObjectCard[]>(cur.files, 'objects.json', []);
  const fieldSet = (os: ObjectCard[]) => new Set(os.flatMap((o) => o.fields.map((f) => `${o.name}.${f.name}`)));
  const f0 = fieldSet(o0);
  const f1 = fieldSet(o1);
  const l0 = new Map(json<{ facts: LiveFact[] }>(pf, 'live.json', { facts: [] }).facts.map((f) => [f.subject, f.status]));
  const l1 = json<{ facts: LiveFact[] }>(cur.files, 'live.json', { facts: [] }).facts;
  const r0 = json<RouteEntry[]>(pf, 'router.json', []);
  const r1 = json<RouteEntry[]>(cur.files, 'router.json', []);
  const cl = (c: PackClaim) => ({ id: c.id, statement: c.statement, page: c.page });
  return {
    from: prev?.manifest.version ?? null,
    to: cur.version,
    pages: {
      added: [...p1.keys()].filter((k) => !p0.has(k)).map((k) => pageTitle(p1.get(k)!)),
      removed: [...p0.keys()].filter((k) => !p1.has(k)).map((k) => pageTitle(p0.get(k)!)),
      changed: [...p1.keys()].filter((k) => p0.has(k) && strip(p0.get(k)!) !== strip(p1.get(k)!)).map((k) => pageTitle(p1.get(k)!)),
    },
    claims: { added: [...c1.values()].filter((c) => !c0.has(c.id)).map(cl), removed: [...c0.values()].filter((c) => !c1.has(c.id)).map(cl) },
    objects: { added: o1.filter((o) => !o0.some((p) => p.name === o.name)).map((o) => o.name), removed: o0.filter((o) => !o1.some((p) => p.name === o.name)).map((o) => o.name), fieldsAdded: [...f1].filter((f) => !f0.has(f)), fieldsRemoved: [...f0].filter((f) => !f1.has(f)) },
    live: prev ? l1.filter((f) => l0.has(f.subject) && l0.get(f.subject) !== f.status).map((f) => ({ subject: f.subject, from: l0.get(f.subject)!, to: f.status })) : [],
    routes: { added: r1.filter((r) => !r0.some((p) => p.id === r.id)).map((r) => r.title), removed: r0.filter((r) => !r1.some((p) => p.id === r.id)).map((r) => r.title) },
    score: { from: prev?.manifest.score?.ratio ?? null, to: cur.score?.ratio ?? null },
    badge: { from: prev?.manifest.badge ?? null, to: cur.badge },
  };
}

const LIVE_WORD: Record<string, string> = { evidenced: 'confirmed', missing: 'missing', mismatch: 'different', not_checked: 'not checked', not_applicable: 'not applicable' };

export function changesMarkdown(c: Changes, kbName: string): string {
  const L: string[] = [`# ${kbName} — what changed in ${c.to}`, ''];
  if (!c.from) {
    L.push(`First version. ${c.claims.added.length} verified claim(s) on ${c.pages.added.length} page(s).`, '');
    return L.join('\n');
  }
  L.push(`Compared with ${c.from}.`, '');
  const list = (title: string, xs: string[]) => {
    if (xs.length) L.push(`## ${title}`, '', ...xs.map((x) => `- ${x}`), '');
  };
  list('Pages added', c.pages.added);
  list('Pages removed', c.pages.removed);
  list('Pages changed', c.pages.changed);
  list('New facts', c.claims.added.map((x) => x.statement));
  list('Facts no longer in the wiki', c.claims.removed.map((x) => x.statement));
  list('Objects added', c.objects.added);
  list('Objects removed', c.objects.removed);
  list('Fields added', c.objects.fieldsAdded);
  list('Fields removed', c.objects.fieldsRemoved);
  list('Live check changed', c.live.map((x) => `${x.subject}: ${LIVE_WORD[x.from] ?? x.from} → ${LIVE_WORD[x.to] ?? x.to}`));
  list('Known issues added', c.routes.added);
  list('Known issues removed', c.routes.removed);
  if (c.score.from !== c.score.to) L.push(`Trial score: ${c.score.from === null ? 'none' : (c.score.from * 10).toFixed(1)} → ${c.score.to === null ? 'none' : (c.score.to * 10).toFixed(1)} of 10.`, '');
  if (c.badge.from !== c.badge.to) L.push(`Badge: ${c.badge.from ?? 'none'} → ${c.badge.to ?? 'none'}.`, '');
  if (L.length === 3) L.push('No change to the knowledge.', '');
  return L.join('\n');
}

export function changeSummary(c: Changes): string {
  if (!c.from) return `first version: ${c.pages.added.length} page(s), ${c.claims.added.length} claim(s)`;
  const parts = [
    c.claims.added.length && `${c.claims.added.length} new fact(s)`,
    c.claims.removed.length && `${c.claims.removed.length} removed`,
    c.pages.changed.length && `${c.pages.changed.length} page(s) changed`,
    c.pages.added.length && `${c.pages.added.length} page(s) added`,
    c.live.length && `${c.live.length} live change(s)`,
  ].filter(Boolean);
  return parts.join(', ') || 'no change to the knowledge';
}

// ---------------------------------------------------------------- promote

export function readPack(ctx: Ctx, kbId: string, version: string): { files: Map<string, string>; manifest: PackManifest } {
  const manifest = ctx.store.readJson<PackManifest>(versionDir(kbId, version, 'pack.json'));
  const files = new Map<string, string>();
  for (const f of Object.keys(manifest.files)) files.set(f, ctx.store.readText(versionDir(kbId, version, f)));
  return { files, manifest };
}

export function promote(ctx: Ctx, kbId: string, user: string, opts: { note?: string; major?: boolean } = {}): { manifest: PackManifest; changes: Changes } {
  const kb = getKb(ctx, kbId);
  const { files, meta } = assemble(ctx, kbId);
  const failed = Object.entries(meta.verdicts).filter(([, v]) => v === 'FAIL' || v === 'BLOCKED');
  if (failed.length) throw new HttpError(409, `Stage ${failed.map(([n]) => n).join(', ')} did not pass: fix it before promoting.`);
  const prevV = currentVersion(ctx, kbId);
  const prev = prevV ? readPack(ctx, kbId, prevV) : null;
  const knowledge = (f: Map<string, string>) => hashBytes([...f].filter(([k]) => !['CHANGES.md', 'changes.json'].includes(k)).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => `${k}\n${v}`).join('\n\u0000'));
  if (prev && knowledge(prev.files) === knowledge(files) && !opts.major) throw new HttpError(409, `Nothing changed since version ${prevV}.`);
  const version = nextVersion(prevV, !!opts.major);
  const changes = diffPacks(prev, { files, version, badge: meta.badge, score: meta.score });
  files.set('changes.json', JSON.stringify(changes, null, 1));
  files.set('CHANGES.md', changesMarkdown(changes, kb.name));
  const hashes = Object.fromEntries([...files].sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, hashBytes(v)]));
  const manifest: PackManifest = { schema: PACK_SCHEMA, ...meta, version, previous: prevV, promotedAt: new Date().toISOString(), promotedBy: user, note: String(opts.note ?? '').slice(0, 500), files: hashes, hash: hashBytes(JSON.stringify(hashes)) };
  for (const [k, v] of files) ctx.store.write(versionDir(kbId, version, k), v);
  ctx.store.writeJson(versionDir(kbId, version, 'pack.json'), manifest);
  const list = listVersions(ctx, kbId);
  list.push({ version, promotedAt: manifest.promotedAt, promotedBy: user, note: manifest.note, badge: manifest.badge, score: manifest.score?.ratio ?? null, hash: manifest.hash, summary: changeSummary(changes) });
  ctx.store.writeJson(versionsFile(kbId), list);
  return { manifest, changes };
}

/** A version's files as one zip (pack.json included), for Orgsmith's folder source or an offline copy. */
export function packFiles(ctx: Ctx, kbId: string, version: string): Map<string, string> {
  const { files, manifest } = readPack(ctx, kbId, version);
  files.set('pack.json', JSON.stringify(manifest, null, 2));
  return files;
}
