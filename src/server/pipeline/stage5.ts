import { ask, bm25, listAsks, tokens } from '../ask/agent';
import type { Ctx } from '../context';
import type { LiveFact, LiveStatus } from '../grounding/types';
import { slugify, squash } from '../ingest/sections';
import { kbPath, listSources } from '../kb';
import { hashBytes, hashValue, shortId } from '../util/hash';
import { mapLimit } from '../util/misc';
import { enforceCitations, gate, overclaims, VALIDATOR } from './gates';
import type { Job, StepDef } from './run';
import { footnotes } from './stage1';
import { citedLines, strip, type ActivePage, type Concept } from './stage3';
import { usable, type NegCase, type Structure } from './stage4';
import type { Check, Claim, Gap, SectionRef } from './types';

/**
 * Stage 5 — Expert. Makes the wiki usable by a support team and an AI agent, and proves it can answer.
 *
 *   5A object families → 5B issue router + debug playbooks → 5C trial questions
 *   → 5D answers + blind review → 5E prompt pack → 5F gate + expert badge
 *
 * The trial answers go through the same Ask agent people use, and a separate reviewer that sees only the
 * question, the expected facts and the answer scores them. The badge says whether the structure was checked
 * against a live system (EXPERT_READY_GROUNDED), could not be (EXPERT_READY_DOCS_ONLY), or should have been
 * but the check failed (GROUNDING_BLOCKED). Output lives under expert/<wave>/; the stage marker is written last.
 */

const x = (job: Job, ...p: string[]) => job.k('expert', job.run.id, ...p);
/** Generated trial questions per wave (people's "right"/"partly" answers are added as golden questions). */
export const TRIALS = 10;
export const TRIAL_MIN = 5;
/** The knowledge score a wave needs (spec: 9 of 10). */
export const PASS_SCORE = 0.9;
const SLOTS = ['definition', 'fields', 'links', 'values', 'ui', 'rules', 'issues', 'negatives', 'live'] as const;
type Slot = (typeof SLOTS)[number];

export interface Family {
  id: string;
  name: string;
  kind: 'object' | 'module';
  module: string;
  home?: string;
  slots: Record<Slot, { filled: boolean; detail: string; claims: string[] }>;
  completeness: number;
  live: LiveStatus;
}
export interface RouteEntry {
  id: string;
  module: string;
  page: string;
  title: string;
  symptom: string;
  claims: string[];
  checks: string[];
  objects: string[];
  live: { subject: string; status: string; detail: string }[];
}
export interface Trial {
  id: string;
  origin: 'generated' | 'golden';
  module: string;
  question: string;
  expect: string[];
  answer: { short: string; steps: string[]; verify: string[]; caveats: string[]; unknown: string[] };
  cited: string[];
  routed: string;
  confidence: string;
  hit: boolean;
  review: { score: number; reason: string };
  score: number;
  note?: string;
}

function stage4(job: Job): { wave: string; live: { adapter: string; error?: string | null; system: string | null; takenAt: string | null; snapshotHash?: string; evidenced?: number } } {
  const w = job.run.stages.includes(4) ? job.run.id : job.ctx.store.readJson<{ wave: string } | null>(job.k('active', 'stage4.json'), null)?.wave;
  if (!w) throw new Error('Stage 5 needs an active deep pass: run stage 4 first.');
  const live = job.ctx.store.readJson<any>(job.k('deep', w, 'live.json'));
  return { wave: w, live };
}
const deep = (job: Job, ...p: string[]) => job.k('deep', stage4(job).wave, ...p);

/** Which object each field is on: from the structure map, else from where the live check found it. */
export function fieldOwners(st: Structure, facts: LiveFact[]): Map<string, string> {
  const own = new Map<string, string>();
  for (const o of st.objects) for (const f of o.fields) own.set(f.name, o.name);
  for (const f of facts)
    if (f.kind === 'field' && !f.subject.includes('.')) {
      const m = /Found on ([A-Za-z0-9_]+)/.exec(f.detail) ?? /\(([A-Za-z0-9_]+)\), which has no such field/.exec(f.detail);
      if (m && !own.has(f.subject)) own.set(f.subject, m[1]);
    }
  return own;
}

/** Plain label for the live state, used in prompt packs and on the badge. */
export function liveLabel(live: { adapter: string; error?: string | null; system: string | null; takenAt: string | null; evidenced?: number }, platform: string): string {
  if (live.error) return `Live check failed (${live.error}): nothing here is confirmed against the live system.`;
  if (live.adapter === 'none') return platform === 'other' ? 'Documentation only: this product has no live system to check against.' : 'Documentation only: not checked against a live system.';
  if (!live.evidenced) return `Documentation only: the live check ran against ${live.system} but confirmed nothing (no object or field named in the documents could be checked there).`;
  return `Structure checked against ${live.system} on ${String(live.takenAt ?? '').slice(0, 10)} (read-only); behaviour such as rules and limits comes from documentation.`;
}

// ---------------------------------------------------------------- 5A object families

const families: StepDef = {
  id: '5A',
  stage: 5,
  title: 'Object families',
  about: 'Groups everything known about each object (or, when no objects are named, each module) into one family with slots: definition, fields, links, values, screens, rules, known issues, negative cases and live state. Empty slots show where the wiki is thin.',
  async run(job) {
    const S = job.ctx.store;
    const { items } = usable(job);
    const st = S.readJson<Structure>(deep(job, 'structure.json'));
    const facts = S.lines<LiveFact>(deep(job, 'live.jsonl'));
    const negs = S.lines<NegCase>(deep(job, 'negatives.jsonl'));
    const s3 = S.readJson<{ wave: string } | null>(job.k('active', 'stage3.json'), null)?.wave ?? job.run.id;
    const concepts = S.readJson<Concept[]>(job.k('map', s3, 'concepts.json'), []);
    const owners = fieldOwners(st, facts);
    const byId = new Map(items.map(({ c }) => [c.id, c]));
    const out: Family[] = [];
    const slot = (claims: string[], detail: string) => ({ filled: claims.length > 0 || /^(\d+ (field|link|value|step)|confirmed)/.test(detail), detail, claims: [...new Set(claims)].slice(0, 12) });
    const worst = (ss: LiveStatus[]): LiveStatus => (ss.includes('mismatch') ? 'mismatch' : ss.includes('missing') ? 'missing' : ss.includes('evidenced') ? 'evidenced' : ss.includes('not_checked') ? 'not_checked' : 'not_applicable');
    for (const o of st.objects) {
      const fields = [...new Set([...o.fields.map((f) => f.name), ...[...owners].filter(([, ob]) => ob === o.name).map(([f]) => f)])];
      const names = [o.name, ...fields];
      const mentions = (c: Claim) => c.entities.some((e) => names.includes(e.name)) || names.some((n) => c.statement.includes(n));
      const about = items.filter(({ c }) => mentions(c)).map(({ c }) => c);
      const incoming = st.objects.filter((p) => p.lookups.some((l) => l.to === o.name));
      const lf = facts.filter((f) => f.subject === o.name || f.subject.startsWith(`${o.name}.`) || f.subject.startsWith(`${o.name} `) || fields.includes(f.subject));
      const def = concepts.find((c) => c.term === o.name)?.definition ?? o.claims[0];
      const fam: Family = {
        id: `fam-${slugify(o.name)}`,
        name: o.name,
        kind: 'object',
        module: o.module,
        home: o.home,
        slots: {
          definition: slot(def ? [def] : [], def ? byId.get(def)?.statement ?? '' : 'no definition'),
          fields: slot(o.fields.flatMap((f) => f.claims.slice(0, 1)), fields.length ? `${fields.length} field(s): ${fields.join(', ')}` : 'no fields named'),
          links: slot([...o.lookups.map((l) => l.claim), ...incoming.flatMap((p) => p.lookups.filter((l) => l.to === o.name).map((l) => l.claim))], o.lookups.length + incoming.length ? `${o.lookups.length + incoming.length} link(s): ${[...o.lookups.map((l) => `→ ${l.to}`), ...incoming.map((p) => `← ${p.name}`)].join(', ')}` : 'no links named'),
          values: slot([...o.recordTypes, ...o.picklists.map((p) => p.claim), ...about.filter((c) => /\b(picklist|values?|statuse?s?)\b/i.test(c.statement) && c.entities.some((e) => fields.includes(e.name))).map((c) => c.id)], 'record types and value lists'),
          ui: slot(st.uiSteps.filter((u) => u.touches.some((t) => names.includes(t))).map((u) => u.claim), 'UI steps that touch it'),
          rules: slot(about.filter((c) => c.kind === 'rule' || c.kind === 'limit').map((c) => c.id), 'rules and limits'),
          issues: slot(about.filter((c) => c.kind === 'issue').map((c) => c.id), 'known issues'),
          negatives: slot(negs.filter((n) => byId.get(n.claim) && mentions(byId.get(n.claim)!)).map((n) => n.claim), 'negative cases'),
          live: { filled: lf.some((f) => f.status === 'evidenced'), detail: lf.length ? lf.map((f) => `${f.subject}: ${f.status.replace('_', ' ')}`).join('; ') : 'not checked', claims: [] },
        },
        completeness: 0,
        live: lf.length ? worst(lf.map((f) => f.status)) : 'not_checked',
      };
      fam.completeness = Math.round((100 * SLOTS.filter((s) => fam.slots[s].filled).length) / SLOTS.length);
      out.push(fam);
    }
    // No objects named in a module: the module is the family (structure slots are not applicable there).
    const modules = [...new Set(items.map(({ p }) => p.rec.module))].sort();
    for (const mod of modules.filter((mm) => !out.some((f) => f.module === mm))) {
      const mc = items.filter(({ p }) => p.rec.module === mod).map(({ c }) => c);
      const has = (k: string[]) => mc.filter((c) => k.includes(c.kind)).map((c) => c.id);
      const fam: Family = {
        id: `fam-module-${slugify(mod)}`,
        name: mod,
        kind: 'module',
        module: mod,
        slots: {
          definition: slot(has(['fact']).slice(0, 1), 'what the module is'),
          fields: slot(has(['setting']), 'settings'),
          links: { filled: false, detail: 'no objects named', claims: [] },
          values: { filled: false, detail: 'no objects named', claims: [] },
          ui: slot(has(['step']), 'steps'),
          rules: slot(has(['rule', 'limit']), 'rules and limits'),
          issues: slot(has(['issue']), 'known issues'),
          negatives: slot(negs.filter((n) => n.module === mod).map((n) => n.claim), 'negative cases'),
          live: { filled: false, detail: 'nothing structural to check', claims: [] },
        },
        completeness: 0,
        live: job.kb.platform === 'other' ? 'not_applicable' : 'not_checked',
      };
      fam.completeness = Math.round((100 * SLOTS.filter((s) => fam.slots[s].filled).length) / SLOTS.length);
      out.push(fam);
    }
    S.writeJson(x(job, 'families.json'), out);
    const thin = out.filter((f) => f.completeness < 50).length;
    return { summary: `${out.length} famil${out.length === 1 ? 'y' : 'ies'}; average ${Math.round(out.reduce((n, f) => n + f.completeness, 0) / Math.max(1, out.length))}% of slots filled; ${thin} under half`, counts: { families: out.length, thin } };
  },
};

// ---------------------------------------------------------------- 5B issue router + debug playbooks

/** Rank router entries for a problem description (used by the API and the support agent). */
/** Words every problem description uses ("does not work", "fails with an error"): they say nothing about which problem. */
const GENERIC = new Set('not no never cannot cant dont doesnt isnt work works working worked fail fails failed failing error errors issue problem problems happen happens happening broken wrong still any anymore get gets got'.split(' '));
const problemTokens = (t: string) => tokens(t.replace(/n't\b/g, ' not')).filter((w) => !GENERIC.has(w));

export function routeProblem(entries: RouteEntry[], text: string): { entry: RouteEntry; score: number }[] {
  const s = bm25(entries.map((e) => [...problemTokens(e.title), ...problemTokens(e.title), ...problemTokens(e.symptom), ...e.objects.flatMap(tokens)]), problemTokens(text));
  return entries
    .map((entry, i) => ({ entry, score: Math.round(s[i] * 100) / 100 }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

const router: StepDef = {
  id: '5B',
  stage: 5,
  title: 'Issue router and debug playbooks',
  about: 'Turns every known issue the documentation states (for example a "Known issues" section or release notes) into a route: symptom → module, page, objects involved and what the live check said about them, plus the rules to check first. One debug playbook per module; every line cites a claim. Incident history is not read here: that belongs to the incident tools.',
  async run(job) {
    const S = job.ctx.store;
    const { pages, items, wd } = usable(job);
    const st = S.readJson<Structure>(deep(job, 'structure.json'));
    const facts = S.lines<LiveFact>(deep(job, 'live.jsonl'));
    const owners = fieldOwners(st, facts);
    const entries: RouteEntry[] = [];
    const objectNames = new Set([...st.objects.map((o) => o.name), ...owners.keys()]);
    // Each known issue is routed once: from the page that holds most of the issue claims.
    const routed = new Set<string>();
    const issuePages = pages
      .map((p) => ({ p, issues: items.filter((i) => i.p === p && i.c.kind === 'issue').map((i) => i.c) }))
      .filter((z) => z.issues.length)
      .sort((a, b) => b.issues.length - a.issues.length || a.p.rec.title.localeCompare(b.p.rec.title));
    for (const { p, issues } of issuePages) {
      const mine = issues.filter((c) => !routed.has(c.id));
      if (!mine.length) continue;
      for (const c of mine) routed.add(c.id);
      const objs = [...new Set(mine.flatMap((c) => c.entities.map((e) => e.name)).filter((n) => objectNames.has(n)))];
      const fams = [...new Set(objs.map((o) => owners.get(o) ?? o))];
      const all = [...new Set([...objs, ...fams])];
      const checks = items
        .filter(({ c, p: q }) => q.rec.module === p.rec.module && (c.kind === 'rule' || c.kind === 'limit') && (c.entities.some((e) => all.includes(e.name)) || mine.some((m) => tokens(m.statement).filter((t) => t.length > 5 && tokens(c.statement).includes(t)).length >= 2)))
        .map(({ c }) => c.id);
      entries.push({
        id: `route-${shortId(hashValue(p.rec.id)).slice(0, 10)}`,
        module: p.rec.module,
        page: p.rec.id,
        // A "Known issues" section lists issues: name the route after the first one, not the section.
        title: /known (issue|problem|limitation)s?/i.test(p.rec.title) ? mine[0].statement.split(/[:;]|\.\s/)[0].replace(/\.$/, '').slice(0, 100) : p.rec.title.replace(/^[A-Z]+-\d+:\s*/, ''),
        symptom: mine[0].statement,
        claims: mine.map((c) => c.id),
        checks: [...new Set(checks)].slice(0, 3),
        objects: all,
        live: facts.filter((f) => all.some((o) => f.subject === o || f.subject.startsWith(`${o}.`))).map((f) => ({ subject: f.subject, status: f.status, detail: f.detail })),
      });
    }
    S.writeJson(x(job, 'router.json'), entries);
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    const where = new Map<string, ActivePage>();
    for (const p of pages) for (const c of p.cited) if (!where.has(c)) where.set(c, p);
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    for (const mod of modules) {
      const cited = new Set<string>();
      const claims = new Map<string, Claim>();
      const refs = new Map<string, SectionRef>();
      const line = (id: string, prefix = '') => {
        const p = where.get(id)!;
        const w = wd(p.rec.activeWave!);
        const c = w.claims.get(id)!;
        claims.set(id, c);
        refs.set(c.sectionRef, w.refs.get(c.sectionRef)!);
        cited.add(id);
        return `- ${prefix}${c.statement} [^${id}]`;
      };
      const mine = entries.filter((e) => e.module === mod);
      const out = [`# ${mod} — debug playbook`, '', `> **Note:** match the symptom, then follow the lines under it. Built only from verified claims; the live state comes from the stage 4 check.`, '', '## Start here', ''];
      out.push(mine.length ? `- Describe the problem in the router on the Expert tab, or scan the ${mine.length} symptom(s) below.` : '- The documentation states no known issues for this module. Known issues come from documents that list them, such as release notes or a "Known issues" section.', '');
      for (const e of mine) {
        out.push(`## ${e.title} — [page](page:${e.page})`, '');
        for (const c of e.claims) out.push(line(c));
        for (const c of e.checks) out.push(line(c, 'Check first: '));
        if (e.live.length) out.push('', `> **Note:** live state — ${e.live.map((l) => `\`${l.subject}\` ${l.status.replace('_', ' ')}`).join('; ')}.`);
        out.push('');
      }
      S.write(x(job, 'debug', `${slugify(mod)}.md`), `${out.join('\n')}\n\n${footnotes(cited, claims, refs, (id) => sources.get(id) ?? id)}\n`);
    }
    return { summary: `${entries.length} route(s) from known issues; ${modules.length} debug playbook(s)`, counts: { routes: entries.length, playbooks: modules.length } };
  },
};

// ---------------------------------------------------------------- 5C trial questions

const questions: StepDef = {
  id: '5C',
  stage: 5,
  title: 'Trial questions',
  about: `Sub-agents write ${TRIALS} questions a colleague would really ask, spread over the modules, each tied to the verified claims a right answer must rest on. Answers people marked right or partly in the Ask tab are added as golden questions.`,
  async run(job) {
    const S = job.ctx.store;
    if (S.exists(x(job, 'questions.json'))) {
      const q = S.readJson<any[]>(x(job, 'questions.json'));
      return { summary: `${q.length} question(s) (kept from before the pause)`, counts: { questions: q.length } };
    }
    const { pages, wd } = usable(job);
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    // Questions per module in proportion to its pages, at least one each.
    const share = new Map(modules.map((mm) => [mm, Math.max(1, Math.round((TRIALS * pages.filter((p) => p.rec.module === mm).length) / pages.length))]));
    while ([...share.values()].reduce((a, b) => a + b, 0) > TRIALS) {
      const big = [...share].sort((a, b) => b[1] - a[1])[0];
      share.set(big[0], big[1] - 1);
    }
    const out: { id: string; origin: 'generated' | 'golden'; module: string; question: string; expect: string[] }[] = [];
    job.lanes(modules.map((mm) => ({ name: mm, status: 'waiting' })));
    await mapLimit(modules, job.ctx.cfg.llm.parallel, async (mod, i) => {
      job.checkPause();
      job.lane(i, { status: 'working' });
      const mp = pages
        .filter((p) => p.rec.module === mod && p.cited.length >= 2)
        .sort((a, b) => b.cited.length - a.cited.length || a.rec.title.localeCompare(b.rec.title))
        .slice(0, 12);
      const input = mp.map((p) => {
        const w = wd(p.rec.activeWave!);
        return { title: p.rec.title, claims: p.cited.map((c) => w.claims.get(c)).filter((c): c is Claim => !!c && w.support.get(c.id)?.status !== 'unsupported').map((c) => ({ id: c.id, statement: c.statement, kind: c.kind })) };
      });
      const allowed = new Set(input.flatMap((p) => p.claims.map((c) => c.id)));
      const drafts = input.length ? await job.brain.questions(mod, input, share.get(mod)!) : [];
      const seen = new Set(out.map((q) => squash(q.question)));
      let n = 0;
      for (const d of drafts) {
        const q = d.question.trim().slice(0, 300);
        const expect = [...new Set(d.expect.filter((e) => allowed.has(e)))].slice(0, 4);
        if (q.length < 10 || !expect.length || seen.has(squash(q)) || n >= share.get(mod)!) continue;
        seen.add(squash(q));
        out.push({ id: `t-${shortId(hashValue(`${mod}:${q}`)).slice(0, 10)}`, origin: 'generated', module: mod, question: q, expect });
        n++;
      }
      job.lane(i, { status: n ? 'done' : 'failed', detail: `${n} question(s) from ${input.length} page(s)` });
    });
    // Golden questions: what people marked right or partly, with the claims that answer cited (still live).
    const live = new Set(pages.flatMap((p) => p.cited));
    const golden = listAsks(job.ctx, job.kb.id)
      .filter((a) => a.feedback && a.feedback.verdict !== 'wrong')
      .map((a) => ({ a, expect: a.citations.map((c) => c.id).filter((c) => live.has(c)) }))
      .filter((g) => g.expect.length);
    const seenQ = new Set(out.map((q) => squash(q.question)));
    for (const g of golden.slice(0, 10))
      if (!seenQ.has(squash(g.a.question))) {
        seenQ.add(squash(g.a.question));
        out.push({ id: `t-${shortId(hashValue(`golden:${g.a.id}`)).slice(0, 10)}`, origin: 'golden', module: g.a.route.module, question: g.a.question, expect: g.expect.slice(0, 4) });
      }
    S.writeJson(x(job, 'questions.json'), out);
    return { summary: `${out.filter((q) => q.origin === 'generated').length} generated and ${out.filter((q) => q.origin === 'golden').length} golden question(s)`, counts: { questions: out.length } };
  },
};

// ---------------------------------------------------------------- 5D answers + blind review

export const plainAnswer = (a: Trial['answer']) => [a.short, ...a.steps, ...a.verify].join('\n').replace(/\[\^[^\]]+\]/g, '').trim();

const answers: StepDef = {
  id: '5D',
  stage: 5,
  title: 'Answers and blind review',
  about: 'The Ask agent answers every trial question exactly as it would answer a person. A separate reviewer, which sees only the question, the expected facts and the answer, scores each one right (1), partly (½) or wrong (0). Code gives 0 to an answer with no sources.',
  async run(job) {
    const S = job.ctx.store;
    const qs = S.readJson<{ id: string; origin: 'generated' | 'golden'; module: string; question: string; expect: string[] }[]>(x(job, 'questions.json'));
    const { items } = usable(job);
    const stmt = new Map(items.map(({ c }) => [c.id, c.statement]));
    const done = new Set(S.lines<Trial>(x(job, 'trials.jsonl')).map((t) => t.id));
    job.lanes(qs.slice(0, 80).map((q) => ({ name: q.question.slice(0, 70), status: done.has(q.id) ? 'done' : 'waiting' })));
    // One at a time keeps the review independent of the order answers come back in, and the log readable.
    await mapLimit(qs, Math.min(2, job.ctx.cfg.llm.parallel), async (q, i) => {
      if (done.has(q.id)) return;
      job.checkPause();
      if (i < 80) job.lane(i, { status: 'working' });
      const rec = await ask(job.ctx, job.kb.id, q.question, 'stage5', { save: false, brain: job.brain });
      const text = plainAnswer(rec.answer);
      const cited = rec.citations.map((c) => c.id);
      const hit = cited.some((c) => q.expect.includes(c));
      const review = await job.brain.review(q.question, q.expect.map((e) => stmt.get(e) ?? '').filter(Boolean), text);
      // Code overrides: an answer with no sources, or one that says it does not know, scores 0.
      let score: number = review.score;
      let note: string | undefined;
      if (!cited.length) {
        score = 0;
        note = 'no sources cited';
      } else if (/does not answer this question/.test(rec.answer.short)) {
        score = 0;
        note = 'the wiki said it does not know';
      }
      const t: Trial = { id: q.id, origin: q.origin, module: q.module, question: q.question, expect: q.expect, answer: rec.answer, cited, routed: rec.route.module, confidence: rec.confidence, hit, review, score, note };
      S.append(x(job, 'trials.jsonl'), t);
      if (i < 80) job.lane(i, { status: score === 1 ? 'done' : 'failed', detail: `${score === 1 ? 'right' : score === 0.5 ? 'partly' : 'wrong'} — ${note ?? review.reason}` });
    });
    const ts = S.lines<Trial>(x(job, 'trials.jsonl'));
    const total = ts.reduce((n, t) => n + t.score, 0);
    return { summary: `${total} of ${ts.length} (${ts.length ? Math.round((100 * total) / ts.length) : 0}%); sources found for ${ts.filter((t) => t.hit).length} of ${ts.length}`, counts: { questions: ts.length, right: ts.filter((t) => t.score === 1).length, partly: ts.filter((t) => t.score === 0.5).length, wrong: ts.filter((t) => t.score === 0).length } };
  },
};

// ---------------------------------------------------------------- 5E prompt pack

const prompts: StepDef = {
  id: '5E',
  stage: 5,
  title: 'Prompt pack',
  about: 'One context file per module for an AI agent (Forge Agent, Forge Orgsmith): how to answer, the pages to read first, what the live check found, and the rules, settings, steps and known issues it may rely on, each with its source.',
  async run(job) {
    const S = job.ctx.store;
    const { pages, items, wd } = usable(job);
    const s4 = stage4(job);
    const facts = S.lines<LiveFact>(deep(job, 'live.jsonl'));
    const label = liveLabel(s4.live, job.kb.platform);
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    const seen = new Set<string>();
    const uniq = items.filter(({ c }) => !seen.has(c.id) && !!seen.add(c.id));
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    let total = 0;
    for (const mod of modules) {
      const cited = new Set<string>();
      const claims = new Map<string, Claim>();
      const refs = new Map<string, SectionRef>();
      const mc = uniq.filter(({ p }) => p.rec.module === mod);
      const line = ({ c, p }: { c: Claim; p: ActivePage }) => {
        const w = wd(p.rec.activeWave!);
        claims.set(c.id, c);
        refs.set(c.sectionRef, w.refs.get(c.sectionRef)!);
        cited.add(c.id);
        return `- ${c.statement}${w.support.get(c.id)?.condition === 'sources disagree' ? ' (sources disagree)' : ''} [^${c.id}]`;
      };
      const read = pages.filter((p) => p.rec.module === mod).sort((a, b) => b.cited.length - a.cited.length).slice(0, 6);
      const diff = facts.filter((f) => f.module === mod && (f.status === 'missing' || f.status === 'mismatch'));
      const out = [
        `# ${mod} — prompt pack`,
        '',
        `> **Note:** context for an AI agent that answers questions about ${mod}. Wave ${job.run.id}.`,
        '',
        '## Start here',
        '',
        '- Answer only from the facts below and the pages they cite; keep the [^id] marker of every fact you use.',
        '- If the facts do not answer the question, say that the wiki does not know. Never guess names, numbers or steps.',
        '- Where sources disagree, give both statements and say so.',
        `- Live state: ${label}`,
        ...diff.map((f) => `- Differs in the live system: \`${f.subject}\` — ${f.detail}`),
        ...read.map((p) => `- Read first: [${p.rec.title}](page:${p.rec.id})`),
        '',
      ];
      const group = (h: string, kinds: string[], max: number) => {
        const g = mc.filter(({ c }) => kinds.includes(c.kind)).slice(0, max);
        if (g.length) out.push(`## ${h}`, '', ...g.map(line), '');
      };
      group('Rules and limits', ['rule', 'limit'], 25);
      group('Settings and fields', ['setting'], 25);
      group('How to', ['step'], 20);
      group('Known issues', ['issue'], 15);
      group('Background', ['fact'], 15);
      S.write(x(job, 'prompts', `${slugify(mod)}.md`), `${out.join('\n')}\n\n${footnotes(cited, claims, refs, (id) => sources.get(id) ?? id)}\n`);
      total += cited.size;
    }
    S.writeJson(x(job, 'pack.json'), { wave: job.run.id, modules: modules.map((mm) => ({ module: mm, file: `prompts/${slugify(mm)}.md` })), live: label });
    return { summary: `${modules.length} module prompt(s), ${total} cited fact(s); live state: ${s4.live.error ? 'check failed' : s4.live.adapter === 'none' || !s4.live.evidenced ? 'documentation only' : 'checked'}`, counts: { modules: modules.length, facts: total } };
  },
};

// ---------------------------------------------------------------- 5F gate + badge

const gate5: StepDef = {
  id: '5F',
  stage: 5,
  title: 'Expert gate and badge',
  about: `Code checks the expert pass: earlier gates passed, the trial score is at least ${Math.round(PASS_SCORE * 10)} of 10, answers cite only verified claims, debug playbooks and prompt packs cite verified claims and link to live pages, and every prompt states the live state honestly. Then it awards the badge: grounded, documentation only, or grounding blocked.`,
  async run(job) {
    const S = job.ctx.store;
    const checks: Check[] = [];
    const add = (c: Check) => checks.push(c);
    const { pages, items } = usable(job);
    const prior: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const v = job.run.stages.includes(n) ? job.run.gates[String(n)] : S.readJson<{ verdict: string } | null>(job.k('active', `stage${n}.json`), null)?.verdict;
      if (v !== 'PASS' && v !== 'PASS_WITH_GAPS') prior.push(`stage ${n}: ${v ?? 'not active'}`);
    }
    add({ id: 'prior', label: 'Stages 1–4 passed their gates', ok: !prior.length, severity: 'fail', detail: prior.length ? prior.join('; ') : 'all passed', items: prior });
    const verified = new Set(items.map(({ c }) => c.id));
    const ts = S.lines<Trial>(x(job, 'trials.jsonl'));
    const total = ts.reduce((n, t) => n + t.score, 0);
    const ratio = ts.length ? total / ts.length : 0;
    add({ id: 'trial_count', label: `At least ${TRIAL_MIN} trial questions (${TRIALS} wanted)`, ok: ts.length >= TRIALS, severity: 'gap', detail: `${ts.length} question(s)` });
    const enough = ts.length >= TRIAL_MIN;
    add({ id: 'score', label: `Trial score at least ${Math.round(PASS_SCORE * 10)} of 10 (blind review)`, ok: enough && ratio >= PASS_SCORE, severity: enough ? 'fail' : 'gap', detail: enough ? `${total} of ${ts.length} = ${(ratio * 10).toFixed(1)} of 10` : `too few questions to judge (${ts.length}); add sources`, items: ts.filter((t) => t.score < 1).map((t) => `${t.score === 0.5 ? 'partly' : 'wrong'}: ${t.question} — ${t.note ?? t.review.reason}`) });
    const badCite = ts.filter((t) => t.cited.some((c) => !verified.has(c)));
    add({ id: 'answers', label: 'Trial answers cite only verified claims', ok: !badCite.length, severity: 'fail', detail: `${ts.length - badCite.length} of ${ts.length}`, items: badCite.map((t) => t.question) });
    const docs: string[] = [];
    const wording: string[] = [];
    const known = new Set(pages.map((p) => p.rec.id));
    for (const dir of ['debug', 'prompts'])
      for (const f of S.list(x(job, dir))) {
        const md = S.readText(x(job, dir, f));
        const defs = new Set([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((m) => m[1]));
        const ec = enforceCitations(citedLines(strip(md)), defs);
        if (ec.removed.length) docs.push(`${dir}/${f}: ${ec.removed.length} uncited line(s)`);
        const bad = [...defs].filter((d) => !verified.has(d));
        if (bad.length) docs.push(`${dir}/${f}: ${bad.length} claim(s) not verified`);
        const dead = [...md.matchAll(/\(page:([^)]+)\)/g)].map((m) => m[1]).filter((id) => !known.has(id));
        if (dead.length) docs.push(`${dir}/${f}: ${dead.length} dead link(s)`);
        const oc = overclaims(strip(md));
        if (oc.length) wording.push(`${dir}/${f}: ${oc.join(', ')}`);
      }
    add({ id: 'docs', label: 'Debug playbooks and prompt packs cite verified claims and link to live pages only', ok: !docs.length, severity: 'fail', detail: `${docs.length} problem(s)`, items: docs });
    const routes = S.readJson<RouteEntry[]>(x(job, 'router.json'), []);
    const deadRoutes = routes.filter((r) => !known.has(r.page) || r.claims.some((c) => !verified.has(c)));
    add({ id: 'router', label: 'Every route leads to a live page and cites verified claims', ok: !deadRoutes.length, severity: 'fail', detail: `${routes.length} route(s)`, items: deadRoutes.map((r) => r.title) });
    // Honest live state in every prompt.
    const s4 = stage4(job);
    const label = liveLabel(s4.live, job.kb.platform);
    const dishonest = S.list(x(job, 'prompts')).filter((f) => !S.readText(x(job, 'prompts', f)).includes(`Live state: ${label}`));
    add({ id: 'honest', label: 'Every prompt pack states the live state (checked, documentation only, or failed)', ok: !dishonest.length, severity: 'fail', detail: label, items: dishonest });
    add({ id: 'wording', label: 'No over-claims in debug playbooks or prompt packs', ok: !wording.length, severity: 'fail', detail: `${wording.length} problem(s)`, items: wording });
    const fams = S.readJson<Family[]>(x(job, 'families.json'), []);
    const thin = fams.filter((f) => f.completeness < 50);
    add({ id: 'families', label: 'Every object family has at least half of its slots filled', ok: !thin.length, severity: 'gap', detail: `${fams.length - thin.length} of ${fams.length}`, items: thin.map((f) => `${f.name}: ${f.completeness}% (empty: ${SLOTS.filter((s) => !f.slots[s].filled).join(', ')})`) });
    const facts = S.lines<LiveFact>(deep(job, 'live.jsonl'));
    const open = facts.filter((f) => f.status === 'missing' || f.status === 'mismatch');
    add({ id: 'live_open', label: 'No open differences between the documents and the live system', ok: !open.length, severity: 'gap', detail: s4.live.adapter === 'none' ? 'not checked' : `${open.length} open`, items: open.map((f) => `${f.subject}: ${f.detail}`) });
    const modsNoIssues = [...new Set(pages.map((p) => p.rec.module))].filter((mm) => !routes.some((r) => r.module === mm));
    add({ id: 'issues', label: 'Every module has known issues to route', ok: !modsNoIssues.length, severity: 'info', detail: modsNoIssues.length ? `none for: ${modsNoIssues.join(', ')}` : 'all modules' });
    const blocked = !!s4.live.error;
    if (blocked) add({ id: 'grounding', label: 'The live check that is set for this knowledge base ran', ok: false, severity: 'fail', detail: `${s4.live.error}. Fix the connection and run stage 4 again.` });

    const summary = { wave: job.run.id, questions: ts.length, score: total, ratio: Math.round(ratio * 1000) / 1000, right: ts.filter((t) => t.score === 1).length, partly: ts.filter((t) => t.score === 0.5).length, wrong: ts.filter((t) => t.score === 0).length, live: label, at: new Date().toISOString() };
    S.writeJson(x(job, 'score.json'), summary);
    const snapshot = { wave: job.run.id, files: ['debug', 'prompts'].flatMap((d) => S.list(x(job, d)).map((f) => [`${d}/${f}`, hashBytes(S.readText(x(job, d, f)))])), families: hashValue(fams), router: hashValue(routes), trials: hashValue(ts), score: hashValue(summary) };
    const snapHash = hashValue(snapshot);
    S.writeJson(x(job, 'snapshot.json'), { ...snapshot, hash: snapHash });
    const g = gate(5, checks, snapHash);
    if (blocked) g.verdict = 'BLOCKED';
    S.writeJson(x(job, 'gate.json'), g);
    S.writeJson(job.w('gates', 'stage5.json'), g);
    job.run.gates['5'] = g.verdict;
    const gid = (k: string, r: string) => `gap-${shortId(hashValue(`${k}:${r}`)).slice(0, 10)}`;
    const gaps: Gap[] = [
      ...ts.filter((t) => t.score < 1).map((t) => ({ id: gid('trial', t.id), kind: 'trial_miss' as const, ref: t.id, title: `Trial question: ${t.question}`, detail: `${t.score === 0.5 ? 'Partly right' : 'Wrong'} — ${t.note ?? t.review.reason}` })),
      ...thin.map((f) => ({ id: gid('fam', f.id), kind: 'thin_family' as const, ref: f.id, title: `${f.name}: ${f.completeness}% of slots filled`, detail: `Empty: ${SLOTS.filter((s) => !f.slots[s].filled).join(', ')}.` })),
    ];
    S.writeLines(x(job, 'gaps.jsonl'), gaps);
    if (g.verdict !== 'PASS' && g.verdict !== 'PASS_WITH_GAPS') return { summary: blocked ? `Gate BLOCKED (GROUNDING_BLOCKED): ${s4.live.error}` : `Gate ${g.verdict}: expert pass not activated (score ${total} of ${ts.length})` };
    // Grounded only when the live system confirmed something; a check that confirmed nothing is documentation only.
    const badge = s4.live.adapter !== 'none' && (s4.live.evidenced ?? 0) > 0 ? 'EXPERT_READY_GROUNDED' : 'EXPERT_READY_DOCS_ONLY';
    const exit: Record<string, unknown> = { stage: 5, wave: job.run.id, verdict: g.verdict, badge, snapshotHash: snapHash, gateHash: hashValue(g), score: summary };
    exit.hash = hashValue(exit);
    S.writeJson(job.w('exit', 'stage5.json'), exit);
    const att: Record<string, unknown> = { validator: VALIDATOR, exitHash: exit.hash, at: new Date().toISOString() };
    att.hash = hashValue(att);
    S.writeJson(job.w('exit', 'stage5_attestation.json'), att);
    S.writeJson(job.k('active', 'stage5.json'), { wave: job.run.id, verdict: g.verdict, badge, score: { questions: ts.length, total, ratio: summary.ratio }, live: label, exitHash: exit.hash, attestationHash: att.hash, at: att.at });
    return { summary: `Gate ${g.verdict} (${badge}): trial score ${total} of ${ts.length}` };
  },
};

export const STAGE5_STEPS: StepDef[] = [families, router, questions, answers, prompts, gate5];

/** For the API: route a problem description with the active router. */
export function routeFor(ctx: Ctx, kbId: string, text: string): { entry: RouteEntry; score: number }[] {
  const a = ctx.store.readJson<{ wave: string } | null>(kbPath(kbId, 'active', 'stage5.json'), null);
  if (!a) return [];
  return routeProblem(ctx.store.readJson<RouteEntry[]>(kbPath(kbId, 'expert', a.wave, 'router.json'), []), String(text ?? '').slice(0, 2000));
}
