import * as crypto from 'node:crypto';
import type { Ctx } from '../context';
import { slugify, squash } from '../ingest/sections';
import { getKb, kbPath, listSources } from '../kb';
import { azureBrain, demoBrain, type AnswerDraft, type Brain, type Evidence } from '../pipeline/brain';
import { overclaims } from '../pipeline/gates';
import type { PageRecord } from '../pipeline/stage1';
import type { Claim, Edge, SectionRef, Support } from '../pipeline/types';
import { HttpError } from '../util/misc';
import { redact } from '../util/redact';

/**
 * Ask the wiki. Follows the wiki's own reading rule:
 *   route to ONE module hub → read only that hub's best pages (+ strong matches elsewhere, + graph neighbours)
 *   → give the model the verified claims of those pages → code checks the answer.
 *
 * Search is BM25 over the live pages (title counted three times). No embedding index is the authority.
 * Code checks: every line of the short answer, steps and checks must cite a claim that was given; other lines
 * are removed and counted. Disputed claims always add a caveat. The grounding state is always stated: what
 * the live check confirmed, found missing or different, or that nothing was checked.
 */

const STOP = new Set('a an and are as at be by can do does for from has have how i if in is it its me my of on or the this to was what when where which who why will with you your should there their than then into about'.split(' '));
export const tokens = (t: string) =>
  squash(t)
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')) : w));

/** Okapi BM25 over a small in-memory corpus. */
export function bm25(docs: string[][], query: string[], k1 = 1.4, b = 0.75): number[] {
  const N = docs.length || 1;
  const avg = docs.reduce((s, d) => s + d.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const q = [...new Set(query)];
  return docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
    }
    return s;
  });
}

interface LivePage {
  id: string;
  title: string;
  module: string;
  client?: string;
  wave: string;
  claims: string[];
  text: string;
}
export interface AskRecord {
  id: string;
  question: string;
  /** Answered for this client (base product plus its customisations); absent: the base product only. */
  client?: string;
  at: string;
  user: string;
  provider: string;
  answer: AnswerDraft;
  citations: { id: string; statement: string; quote: string; page: string; pageTitle: string; source: string; disputed: boolean }[];
  route: { module: string; hub: string; pages: { id: string; title: string; score: number; why: string }[] };
  checks: { removed: string[]; evidence: number; grounded: number };
  confidence: 'high' | 'medium' | 'low';
  /** What the live check (stage 4) said about objects and fields named in the cited claims. */
  live?: { subject: string; status: string; detail: string }[];
}

/** save=false: trial questions of stage 5 (not added to the people's question history). */
export async function ask(ctx: Ctx, kbId: string, question: string, user: string, opts: { save?: boolean; brain?: Brain; client?: string } = {}): Promise<AskRecord> {
  const kb = getKb(ctx, kbId);
  const client = String(opts.client ?? '').trim() || undefined;
  if (client && !(kb.clients ?? []).includes(client)) throw new HttpError(400, 'No such client in this knowledge base.');
  const S = ctx.store;
  const q = String(question ?? '').trim().slice(0, 1000);
  if (q.length < 3) throw new HttpError(400, 'Ask a question.');
  const a2 = S.readJson<{ wave: string } | null>(kbPath(kbId, 'active', 'stage2.json'), null);
  if (!S.readJson(kbPath(kbId, 'active', 'stage1.json'), null)) throw new HttpError(409, 'The wiki has no published pages yet: run a wave first.');

  // Live pages and their claims.
  const all: LivePage[] = S.list(kbPath(kbId, 'pages'))
    .map((id) => S.readJson<PageRecord>(kbPath(kbId, 'pages', id, 'page.json')))
    .filter((p) => p.activeRevision)
    .map((p) => {
      const md = S.readText(kbPath(kbId, 'pages', p.id, 'revisions', `${p.activeRevision}.md`));
      const wave = p.revisions.find((r) => r.id === p.activeRevision)?.wave ?? p.activeWave!;
      return { id: p.id, title: p.title, module: p.module, client: p.client, wave, claims: [...new Set([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((m) => m[1]))], text: md.replace(/^---[\s\S]*?---\n/, '').replace(/\n\[\^[^\]]+\]:.*$/gm, '').replace(/\[\^[^\]]+\]/g, '') };
    });
  const regs = new Map<string, { claims: Map<string, Claim>; support: Map<string, Support>; refs: Map<string, SectionRef> }>();
  const reg = (wave: string) => {
    if (!regs.has(wave)) {
      const r = (n: string) => kbPath(kbId, 'waves', wave, 'registers', `${n}.jsonl`);
      regs.set(wave, { claims: new Map(S.lines<Claim>(r('claims')).map((c) => [c.id, c])), support: new Map(S.lines<Support>(r('claim_support')).map((s) => [s.claimId, s])), refs: new Map(S.lines<SectionRef>(r('sections')).map((s) => [s.ref, s])) });
    }
    return regs.get(wave)!;
  };

  // Base product, plus the chosen client's customisation pages. Other clients' pages are never read.
  const pages = all.filter((p) => !p.client || p.client === client);
  const hidden = all.filter((p) => p.client && p.client !== client);

  // 1. Route: score pages, then modules; pick one hub.
  const qt = tokens(q);
  const scores = bm25(pages.map((p) => [...tokens(p.title), ...tokens(p.title), ...tokens(p.title), ...tokens(p.text)]), qt);
  const ranked = pages.map((p, i) => ({ p, s: scores[i] })).sort((a, b) => b.s - a.s);
  // A module's score is the sum of its three best pages: one strong page beats many weak ones.
  const modScore = new Map<string, number>();
  const seenPer = new Map<string, number>();
  for (const { p, s } of ranked) {
    const n = seenPer.get(p.module) ?? 0;
    if (n < 3) modScore.set(p.module, (modScore.get(p.module) ?? 0) + s);
    seenPer.set(p.module, n + 1);
  }
  const module = [...modScore].sort((a, b) => b[1] - a[1])[0]?.[0] ?? kb.modules[0] ?? '';
  const top = ranked[0]?.s ?? 0;

  // 2. Read: best pages of that hub, strong matches elsewhere, graph neighbours of the best page.
  const read = new Map<string, { p: LivePage; score: number; why: string }>();
  for (const x of ranked.filter((x) => x.p.module === module && x.s > 0).slice(0, 4)) read.set(x.p.id, { p: x.p, score: x.s, why: 'best match on the hub' });
  for (const x of ranked.filter((x) => x.p.module !== module && x.s > 0.8 * top).slice(0, 2)) read.set(x.p.id, { p: x.p, score: x.s, why: 'strong match in another module' });
  // For a client: its customisation pages on the topic are always read, whatever their rank.
  if (client) for (const x of ranked.filter((x) => x.p.client === client && x.s > 0.3 * top).slice(0, 2)) if (!read.has(x.p.id)) read.set(x.p.id, { p: x.p, score: x.s, why: `customisation for ${client}` });
  const graph = a2 ? S.readJson<{ edges: Edge[] } | null>(kbPath(kbId, 'graph', a2.wave, 'graph.json'), null) : null;
  const best = ranked[0]?.p;
  if (best && graph)
    for (const e of graph.edges.filter((e) => (e.from === best.id || e.to === best.id) && ['uses', 'configures', 'depends_on', 'see_also'].includes(e.type)).slice(0, 2)) {
      const other = pages.find((p) => p.id === (e.from === best.id ? e.to : e.from));
      if (other && !read.has(other.id)) read.set(other.id, { p: other, score: 0, why: `linked from "${best.title}" (${e.type.replace('_', ' ')})` });
    }

  // 3. Evidence: verified claims of the pages read, ranked by the question.
  const pool: (Evidence & { quote: string; source: string })[] = [];
  const labels = new Map(listSources(ctx, kbId).map((s) => [s.id, s.label]));
  for (const { p } of read.values()) {
    const r = reg(p.wave);
    for (const cid of p.claims) {
      const c = r.claims.get(cid);
      const sup = r.support.get(cid);
      if (!c || sup?.status === 'unsupported') continue;
      const ref = r.refs.get(c.sectionRef);
      pool.push({ id: c.id, statement: c.statement, kind: c.kind, page: p.id, pageTitle: p.title, ...(p.client ? { client: p.client } : {}), disputed: sup?.condition === 'sources disagree', conditional: sup?.status === 'conditional' && sup.condition !== 'sources disagree' ? sup.condition : undefined, quote: c.quote, source: ref ? `${labels.get(ref.sourceId) ?? ''} › ${ref.trail.join(' › ')}` : '' });
    }
  }
  const cs = bm25(pool.map((e) => [...tokens(e.statement), ...tokens(e.pageTitle)]), qt);
  const topClaim = Math.max(0, ...cs);
  const pageRank = new Map([...read.values()].map((x, i) => [x.p.id, i]));
  const evidence = pool
    .map((e, i) => ({ e, s: cs[i] }))
    // A client's customisation on the topic comes before the standard statement it replaces or extends.
    .map((x) => ({ ...x, s: x.e.client && x.s > 0 ? x.s + topClaim : x.s }))
    .sort((a, b) => b.s - a.s || (pageRank.get(a.e.page) ?? 9) - (pageRank.get(b.e.page) ?? 9))
    .slice(0, 30)
    .map((x) => x.e);

  // 4. Draft.
  const brain = opts.brain ?? (ctx.cfg.llm.provider === 'azure' ? azureBrain(ctx, kbId, user) : demoBrain());
  const draft: AnswerDraft = evidence.length && top > 0 ? await brain.answer(q, module, evidence) : { short: '', steps: [], verify: [], caveats: [], unknown: [] };

  // 5. Code checks.
  const allowed = new Set(evidence.map((e) => e.id));
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const removed: string[] = [];
  const cited = new Set<string>();
  const keep = (line: string): string | null => {
    let ok = false;
    const fixed = line.replace(/\[\^([A-Za-z0-9_-]+)\]/g, (m, id) => {
      if (allowed.has(id)) {
        ok = true;
        cited.add(id);
        return m;
      }
      return '';
    });
    if (!ok || overclaims(fixed).length) {
      if (line.trim()) removed.push(line.slice(0, 200));
      return null;
    }
    // A line resting on a customisation says whose it is (code adds it when the draft does not).
    const owner = [...fixed.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((m) => byId.get(m[1])?.client).find(Boolean);
    return redact(owner && !fixed.toLowerCase().includes(owner.toLowerCase()) ? `For ${owner}: ${fixed.trim()}` : fixed.trim());
  };
  const free = (line: string) => redact(line.replace(/\[\^[^\]]*\]/g, '').trim());
  const answer: AnswerDraft = {
    short: (draft.short.split(/(?<=\])\s+(?=[A-Z])/).map(keep).filter(Boolean) as string[]).join(' '),
    steps: draft.steps.map(keep).filter((x): x is string => !!x),
    verify: draft.verify.map(keep).filter((x): x is string => !!x),
    caveats: draft.caveats.map(free).filter(Boolean),
    unknown: draft.unknown.map(free).filter(Boolean),
  };
  const used = evidence.filter((e) => cited.has(e.id));
  for (const e of used.filter((e) => e.disputed)) if (!answer.caveats.some((c) => c.includes(e.statement.slice(0, 30)))) answer.caveats.push(`Sources disagree on this: "${e.statement}". See the Review inbox.`);
  for (const e of used.filter((e) => e.conditional)) answer.caveats.push(`Applies only when: ${e.conditional}.`);
  if (used.some((e) => e.client)) answer.caveats.push(`Includes ${client}'s customisation: lines marked "For ${client}" apply to ${client} only, not to the standard product.`);
  // Customisations of other clients on the same topic are named, never mixed in.
  if (hidden.length && top > 0) {
    const both = [...pages, ...hidden];
    const sc = bm25(both.map((p) => [...tokens(p.title), ...tokens(p.title), ...tokens(p.title), ...tokens(p.text)]), qt);
    const best = Math.max(...sc.slice(0, pages.length), 0);
    const near = hidden.filter((_, i) => sc[pages.length + i] > 0 && sc[pages.length + i] >= 0.6 * best);
    for (const c of [...new Set(near.map((p) => p.client!))]) answer.caveats.push(`${c} has a customisation on this topic ("${near.find((p) => p.client === c)!.title}"). This answer is ${client ? `for ${client}` : 'for the standard product'}; ask for ${c} to see theirs.`);
  }
  if (!answer.short) {
    answer.short = 'The wiki does not answer this question.';
    if (!answer.unknown.length) answer.unknown.push(top > 0 ? 'The closest pages do not contain a verified statement that answers it.' : 'No page of the wiki matches the words of the question.');
  }
  // Live check (stage 4): what the live system said about the objects and fields in this answer.
  const a4 = S.readJson<{ wave: string; live?: { adapter: string; system: string | null; takenAt: string | null } } | null>(kbPath(kbId, 'active', 'stage4.json'), null);
  const liveFacts: { subject: string; status: string; detail: string }[] = [];
  if (a4?.live && a4.live.adapter !== 'none') {
    const text = used.map((e) => e.statement.toLowerCase()).join(' ');
    const ids = new Set(used.map((e) => e.id));
    const word = (label: string) => new RegExp(`\\b${label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es)?\\b`).test(text);
    const named = (f: { subject: string; kind: string; label?: string; objectLabel?: string }) => {
      if (f.kind === 'automation') return false;
      const key = f.subject.split(/[.\s]/)[f.subject.includes('.') ? 1 : 0].toLowerCase();
      if (text.includes(key)) return true;
      // By label in the system ("Event" for LE_Event__c; "Event" and "Status" for LE_Event__c.LE_Status__c), as whole words.
      return !!f.label && f.label.length > 2 && word(f.label) && (!f.objectLabel || word(f.objectLabel));
    };
    for (const f of S.lines<{ subject: string; status: string; detail: string; claim?: string; kind: string; label?: string; objectLabel?: string }>(kbPath(kbId, 'deep', a4.wave, 'live.jsonl')))
      if (['evidenced', 'missing', 'mismatch'].includes(f.status) && ((f.claim && ids.has(f.claim)) || named(f))) liveFacts.push({ subject: f.subject, status: f.status, detail: f.detail });
    const when = a4.live.takenAt ? a4.live.takenAt.slice(0, 10) : '';
    for (const f of liveFacts.filter((x) => x.status !== 'evidenced')) answer.caveats.push(`Live system (${a4.live.system}, ${when}) — ${f.subject}: ${f.detail}`);
    const ev = liveFacts.filter((x) => x.status === 'evidenced');
    if (ev.length) answer.caveats.push(`Checked against the live system (${a4.live.system}, ${when}): ${ev.map((x) => x.subject).slice(0, 6).join(', ')} ${ev.length === 1 ? 'exists' : 'exist'}${ev.length > 6 ? `, and ${ev.length - 6} more` : ''}. Behaviour such as limits and rules is not checked there.`);
    else if (!liveFacts.length) answer.caveats.push('From documentation; nothing in this answer names an object or field the live system check could confirm.');
  } else answer.caveats.push(kb.platform === 'other' ? 'Documentation only: this product has no live system to check against.' : 'From documentation; not checked against a live system (no live check is set for this knowledge base).');
  answer.caveats = [...new Set(answer.caveats)];
  const confidence: AskRecord['confidence'] = !used.length ? 'low' : removed.length || used.some((e) => e.disputed) || top < 1 ? 'medium' : 'high';

  const rec: AskRecord = {
    id: `q-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    question: redact(q),
    ...(client ? { client } : {}),
    at: new Date().toISOString(),
    user,
    provider: ctx.cfg.llm.provider,
    answer,
    citations: used.map((e) => ({ id: e.id, statement: e.statement, quote: e.quote, page: e.page, pageTitle: e.pageTitle, source: e.source, disputed: !!e.disputed })),
    route: { module, hub: `module:${slugify(module)}`, pages: [...read.values()].map((x) => ({ id: x.p.id, title: x.p.title, score: Math.round(x.score * 100) / 100, why: x.why })) },
    checks: { removed, evidence: evidence.length, grounded: used.length },
    confidence,
    live: liveFacts,
  };
  if (opts.save !== false) S.append(kbPath(kbId, 'asks.jsonl'), rec);
  return rec;
}

export type Verdict = 'right' | 'partly' | 'wrong';
export function listAsks(ctx: Ctx, kbId: string): (AskRecord & { feedback?: { verdict: Verdict; note: string; by: string; at: string } })[] {
  getKb(ctx, kbId);
  const fb = ctx.store.readJson<Record<string, { verdict: Verdict; note: string; by: string; at: string }>>(kbPath(kbId, 'ask_feedback.json'), {});
  return ctx.store
    .lines<AskRecord>(kbPath(kbId, 'asks.jsonl'))
    .reverse()
    .slice(0, 200)
    .map((a) => ({ ...a, feedback: fb[a.id] }));
}
export function giveFeedback(ctx: Ctx, kbId: string, id: string, verdict: Verdict, note: string, user: string): void {
  if (!['right', 'partly', 'wrong'].includes(verdict) || !/^q-[0-9a-z-]+$/.test(id)) throw new HttpError(400, 'Choose right, partly or wrong.');
  if (!ctx.store.lines<AskRecord>(kbPath(kbId, 'asks.jsonl')).some((a) => a.id === id)) throw new HttpError(404, 'No such question.');
  const fb = ctx.store.readJson<Record<string, unknown>>(kbPath(kbId, 'ask_feedback.json'), {});
  fb[id] = { verdict, note: redact(String(note ?? '').slice(0, 1000)), by: user, at: new Date().toISOString() };
  ctx.store.writeJson(kbPath(kbId, 'ask_feedback.json'), fb);
}
