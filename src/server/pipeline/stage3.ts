import { slugify, squash } from '../ingest/sections';
import { listSources } from '../kb';
import { hashBytes, hashValue, shortId } from '../util/hash';
import { mapLimit } from '../util/misc';
import { enforceCitations, gate, overclaims, VALIDATOR } from './gates';
import type { Job, StepDef } from './run';
import { footnotes, type PageRecord } from './stage1';
import type { Check, Claim, Contradiction, Gap, SectionRef, Support } from './types';

/**
 * Stage 3 — Map. Makes the wiki easy to navigate and honest about what it does not cover.
 *
 *   3A concepts + glossary → 3B thin pages (enrich from related claims) → 3C module playbooks → 3D lint + gate
 *
 * Everything new that states a fact cites a claim that stage 1 already verified; nothing new is extracted
 * from the sources here. Enriched page revisions become active only when the gate passes; the stage marker
 * is written last. Output lives under map/<wave>/.
 */

const m = (job: Job, ...p: string[]) => job.k('map', job.run.id, ...p);
/** A page with this many cited claims or fewer is "thin". */
export const THIN = 2;
/** A page citing more claims than this, drawn from several sections, probably mixes topics. */
export const BROAD = 20;
/** Playbook sections that may hold lines without citations (they list what is NOT known). */
const EXEMPT = new Set(['open questions', 'start here']);

export interface Concept {
  id: string;
  term: string;
  kind: string;
  module: string;
  home: string;
  pages: string[];
  definition?: string;
}
export interface ActivePage {
  rec: PageRecord;
  md: string;
  body: string;
  cited: string[];
}

export const strip = (md: string) => md.replace(/^---[\s\S]*?---\n/, '').replace(/\n\[\^[^\]]+\]:.*$/gm, '');

export function activePages(job: Job): ActivePage[] {
  const S = job.ctx.store;
  return S.list(job.k('pages'))
    .map((id) => S.readJson<PageRecord>(job.k('pages', id, 'page.json')))
    .filter((p) => p.activeRevision)
    .map((rec) => {
      const md = S.readText(job.k('pages', rec.id, 'revisions', `${rec.activeRevision}.md`));
      return { rec, md, body: strip(md), cited: [...new Set([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((x) => x[1]))] };
    });
}

/**
 * Base-product pages only. Glossaries, enriched pages, playbooks and everything in stages 4 and 5 describe the
 * product itself; a client's customisation pages stay out of them and get their own customisation list (3C).
 */
export function basePages(job: Job): ActivePage[] {
  return activePages(job).filter((p) => !p.rec.client);
}

/** Claims, support and sections of one wave (cached per job). */
export function waveData(job: Job) {
  const cache = new Map<string, { claims: Map<string, Claim>; support: Map<string, Support>; refs: Map<string, SectionRef> }>();
  return (wave: string) => {
    if (!cache.has(wave)) {
      const S = job.ctx.store;
      const r = (n: string) => job.k('waves', wave, 'registers', `${n}.jsonl`);
      cache.set(wave, {
        claims: new Map(S.lines<Claim>(r('claims')).map((c) => [c.id, c])),
        support: new Map(S.lines<Support>(r('claim_support')).map((s) => [s.claimId, s])),
        refs: new Map(S.lines<SectionRef>(r('sections')).map((s) => [s.ref, s])),
      });
    }
    return cache.get(wave)!;
  };
}

function graphWave(job: Job): string {
  if (job.run.stages.includes(2)) return job.run.id;
  const a = job.ctx.store.readJson<{ wave: string } | null>(job.k('active', 'stage2.json'), null);
  if (!a) throw new Error('Stage 3 needs an active graph: run stage 2 first.');
  return a.wave;
}

/** Lines that state facts must cite; exempt sections (by "## " heading) may not. */
export function citedLines(md: string): string {
  let exempt = false;
  return md
    .split('\n')
    .filter((l) => {
      const h = /^##\s+(.*)$/.exec(l);
      if (h) exempt = EXEMPT.has(h[1].trim().toLowerCase());
      return !exempt || /^#/.test(l);
    })
    .join('\n');
}

// ---------------------------------------------------------------- 3A concepts + glossary

const concepts: StepDef = {
  id: '3A',
  stage: 3,
  title: 'Concepts and glossary',
  about: 'Every object, field, role and term found in the claims gets one home page (where it is described most) and a cited one-line definition. One glossary per module.',
  async run(job) {
    const S = job.ctx.store;
    const pages = basePages(job);
    const byId = new Map(pages.map((p) => [p.rec.id, p]));
    const wd = waveData(job);
    const ents = S.readJson<{ id: string; label: string; kind: string; module: string; pages: string[] }[]>(job.k('graph', graphWave(job), 'entities.json'), []);
    const out: Concept[] = [];
    for (const e of ents) {
      const live = e.pages.filter((p) => byId.has(p));
      if (!live.length) continue;
      const key = squash(e.label);
      // Home: the page with the most claims mentioning the term; ties go to the shorter title.
      const score = (pid: string) => {
        const p = byId.get(pid)!;
        const cl = wd(p.rec.activeWave!).claims;
        return p.cited.filter((c) => cl.get(c)?.entities.some((x) => squash(x.name) === key)).length;
      };
      const home = [...live].sort((a, b) => score(b) - score(a) || byId.get(a)!.rec.title.length - byId.get(b)!.rec.title.length)[0];
      const hp = byId.get(home)!;
      const cl = wd(hp.rec.activeWave!);
      const mentioning = hp.cited.map((c) => cl.claims.get(c)).filter((c): c is Claim => !!c && c.entities.some((x) => squash(x.name) === key) && cl.support.get(c.id)?.status !== 'unsupported');
      const def = mentioning.find((c) => c.kind === 'fact' || c.kind === 'setting') ?? mentioning[0];
      out.push({ id: e.id, term: e.label, kind: e.kind, module: hp.rec.module, home, pages: live, definition: def?.id });
    }
    S.writeJson(m(job, 'concepts.json'), out);
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    for (const mod of modules) {
      const cs = out.filter((c) => c.module === mod && c.definition).sort((a, b) => a.term.localeCompare(b.term));
      const lines = [`# ${mod} — glossary`, '', `> **Note:** one line per object, field, role or term, with the page that describes it best. ${cs.length} term(s).`, ''];
      const cited = new Set<string>();
      const claims = new Map<string, Claim>();
      const refs = new Map<string, SectionRef>();
      for (const c of cs) {
        const w = wd(byId.get(c.home)!.rec.activeWave!);
        const cl = w.claims.get(c.definition!)!;
        claims.set(cl.id, cl);
        refs.set(cl.sectionRef, w.refs.get(cl.sectionRef)!);
        cited.add(cl.id);
        lines.push(`- **${c.term}** _(${c.kind})_ — ${cl.statement} → [${byId.get(c.home)!.rec.title}](page:${c.home}) [^${cl.id}]`);
      }
      S.write(m(job, 'glossary', `${slugify(mod)}.md`), `${lines.join('\n')}\n\n${footnotes(cited, claims, refs, (id) => sources.get(id) ?? id)}\n`);
    }
    const defined = out.filter((c) => c.definition).length;
    return { summary: `${out.length} concept(s), ${defined} with a cited definition; ${modules.length} glossar${modules.length === 1 ? 'y' : 'ies'}`, counts: { concepts: out.length, defined } };
  },
};

// ---------------------------------------------------------------- 3B thin and broad pages

const thinPages: StepDef = {
  id: '3B',
  stage: 3,
  title: 'Thin and broad pages',
  about: 'Sub-agents enrich pages with too little on them, using only claims already verified elsewhere that mention the same objects. Pages that mix many topics and duplicate titles are listed for a person to split.',
  async run(job) {
    const S = job.ctx.store;
    const pages = basePages(job);
    const wd = waveData(job);
    const gaps: Gap[] = [];
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    // Broad pages and duplicate titles.
    for (const p of pages) {
      const w = wd(p.rec.activeWave!);
      const sections = new Set(p.cited.map((c) => w.claims.get(c)?.sectionRef));
      if (p.cited.length > BROAD && sections.size >= 3) gaps.push({ id: `gap-${shortId(hashValue(`broad:${p.rec.id}`)).slice(0, 10)}`, kind: 'broad_page', ref: p.rec.id, title: p.rec.title, detail: `${p.cited.length} claims from ${sections.size} sections: probably more than one concept. Consider splitting the source section.` });
    }
    const seen = new Map<string, string>();
    for (const p of pages) {
      const k = `${p.rec.module}|${squash(p.rec.title)}`;
      if (seen.has(k)) gaps.push({ id: `gap-${shortId(hashValue(`dup:${p.rec.id}`)).slice(0, 10)}`, kind: 'duplicate_title', ref: p.rec.id, title: p.rec.title, detail: `Same title as page ${seen.get(k)} in module ${p.rec.module}.` });
      else seen.set(k, p.rec.id);
    }
    // Thin pages: enrich from claims of the same wave that share an object or term.
    const thin = pages.filter((p) => p.cited.length <= THIN);
    const done = new Map(S.lines<{ pageId: string; revision: string | null }>(m(job, 'enrich.jsonl')).map((d) => [d.pageId, d]));
    job.lanes(thin.slice(0, 80).map((p) => ({ name: p.rec.title, status: done.has(p.rec.id) ? 'done' : 'waiting' })));
    await mapLimit(thin, job.ctx.cfg.llm.parallel, async (p, i) => {
      if (done.has(p.rec.id)) return;
      job.checkPause();
      if (i < 80) job.lane(i, { status: 'working' });
      const w = wd(p.rec.activeWave!);
      const own = p.cited.map((c) => w.claims.get(c)).filter((c): c is Claim => !!c);
      const terms = new Set(own.flatMap((c) => c.entities.map((e) => squash(e.name))));
      const titleWords = new Set(squash(p.rec.title).split(/[^a-z0-9_]+/).filter((x) => x.length > 4));
      const extras = [...w.claims.values()]
        .filter((c) => !p.cited.includes(c.id) && c.module === p.rec.module && !c.client && w.support.get(c.id)?.status === 'supported')
        .map((c) => ({ c, score: c.entities.filter((e) => terms.has(squash(e.name))).length * 2 + [...titleWords].filter((t) => squash(c.statement).includes(t)).length }))
        .filter((x) => x.score >= 2)
        .sort((a, b) => b.score - a.score || a.c.id.localeCompare(b.c.id))
        .slice(0, 6)
        .map((x) => x.c);
      if (!extras.length) {
        S.append(m(job, 'enrich.jsonl'), { pageId: p.rec.id, revision: null, reason: 'no related verified claims' });
        gaps.push({ id: `gap-${shortId(hashValue(`thin:${p.rec.id}`)).slice(0, 10)}`, kind: 'thin_page', ref: p.rec.id, title: p.rec.title, detail: `Only ${p.cited.length} cited claim(s) and no related verified claim to add. Add a source that describes it.` });
        if (i < 80) job.lane(i, { status: 'done', detail: 'nothing related to add' });
        return;
      }
      const all = [...own, ...extras];
      const allowed = new Set(all.map((c) => c.id));
      const md = await job.brain.draft({ title: p.rec.title, module: p.rec.module, claims: all.map((c) => ({ id: c.id, statement: c.statement, kind: c.kind, disputed: w.support.get(c.id)?.condition === 'sources disagree' })) });
      const cleaned = enforceCitations(md.split('\n').filter((l) => !overclaims(l).length).join('\n'), allowed);
      const keptOwn = own.every((c) => cleaned.cited.has(c.id));
      if (!keptOwn || cleaned.cited.size <= p.cited.length) {
        S.append(m(job, 'enrich.jsonl'), { pageId: p.rec.id, revision: null, reason: keptOwn ? 'the redraft added nothing' : 'the redraft dropped original claims' });
        gaps.push({ id: `gap-${shortId(hashValue(`thin:${p.rec.id}`)).slice(0, 10)}`, kind: 'thin_page', ref: p.rec.id, title: p.rec.title, detail: `Only ${p.cited.length} cited claim(s); enrichment was rejected by the citation check.` });
        if (i < 80) job.lane(i, { status: 'failed', detail: 'rejected by the citation check' });
        return;
      }
      // Same front matter as the active revision, marked as enriched by this wave.
      const front = (/^---\n[\s\S]*?\n---\n/.exec(p.md)?.[0] ?? '---\n---\n').replace(/\n---\n$/, `\nenriched: ${job.run.id}\n---\n`);
      const banner = /^> \*\*Draft[^\n]*\n/m.exec(p.md)?.[0] ?? '';
      const body = cleaned.markdown.trim();
      const refs = new Map([...cleaned.cited].map((id) => [w.claims.get(id)!.sectionRef, w.refs.get(w.claims.get(id)!.sectionRef)!]));
      const out = `${front}\n${body.startsWith('# ') ? body.replace(/\n/, `\n\n${banner}`) : `# ${p.rec.title}\n\n${banner}${body}`}\n\n${footnotes(cleaned.cited, w.claims, refs, (id) => sources.get(id) ?? id)}\n`;
      const rev = shortId(hashBytes(out));
      S.writeOnce(job.k('pages', p.rec.id, 'revisions', `${rev}.md`), out);
      const rec = S.readJson<PageRecord>(job.k('pages', p.rec.id, 'page.json'));
      // The revision keeps the wave whose registers hold its claims.
      if (!rec.revisions.some((x) => x.id === rev)) rec.revisions.push({ id: rev, wave: p.rec.activeWave!, at: new Date().toISOString(), status: 'candidate', claims: cleaned.cited.size });
      S.writeJson(job.k('pages', p.rec.id, 'page.json'), rec);
      S.append(m(job, 'enrich.jsonl'), { pageId: p.rec.id, revision: rev, added: cleaned.cited.size - p.cited.length });
      if (i < 80) job.lane(i, { status: 'done', detail: `+${cleaned.cited.size - p.cited.length} related claim(s)` });
    });
    S.writeLines(m(job, 'page_gaps.jsonl'), gaps);
    const e = S.lines<{ revision: string | null }>(m(job, 'enrich.jsonl'));
    return { summary: `${thin.length} thin page(s): ${e.filter((x) => x.revision).length} enriched; ${gaps.length} page gap(s)`, counts: { thin: thin.length, enriched: e.filter((x) => x.revision).length, gaps: gaps.length } };
  },
};

// ---------------------------------------------------------------- 3C playbooks

const playbooks: StepDef = {
  id: '3C',
  stage: 3,
  title: 'Playbooks',
  about: 'One short playbook per module: common tasks step by step, the rules and limits to remember, known issues, and the open questions the wiki cannot answer yet. Every fact is a cited claim.',
  async run(job) {
    const S = job.ctx.store;
    const pages = basePages(job);
    const wd = waveData(job);
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    const modules = [...new Set(pages.map((p) => p.rec.module))].sort();
    const stage1Wave = job.ctx.store.readJson<{ wave: string } | null>(job.k('active', 'stage1.json'), null)?.wave ?? job.run.id;
    const gaps = S.lines<Gap>(job.k('waves', stage1Wave, 'registers', 'gaps.jsonl'));
    const open = S.lines<Contradiction>(job.k('waves', stage1Wave, 'registers', 'contradictions.jsonl')).filter((x) => x.status === 'open');
    const pageGaps = S.lines<Gap>(m(job, 'page_gaps.jsonl'));
    const secModule = new Map(S.lines<SectionRef>(job.k('waves', stage1Wave, 'registers', 'sections.jsonl')).flatMap((r) => [[r.ref, r.module] as const, [r.normalizationId, r.module] as const]));
    let total = 0;
    for (const mod of modules) {
      const mp = pages.filter((p) => p.rec.module === mod).sort((a, b) => a.rec.title.localeCompare(b.rec.title));
      const cited = new Set<string>();
      const claims = new Map<string, Claim>();
      const refs = new Map<string, SectionRef>();
      const use = (p: ActivePage, c: Claim) => {
        const w = wd(p.rec.activeWave!);
        claims.set(c.id, c);
        refs.set(c.sectionRef, w.refs.get(c.sectionRef)!);
        cited.add(c.id);
        return `[^${c.id}]`;
      };
      const ofKind = (p: ActivePage, kinds: string[]) => {
        const w = wd(p.rec.activeWave!);
        return p.cited.map((c) => w.claims.get(c)).filter((c): c is Claim => !!c && kinds.includes(c.kind) && w.support.get(c.id)?.status !== 'unsupported');
      };
      const lines = [`# ${mod} — playbook`, '', `> **Note:** how to work with ${mod} using this wiki. Built only from claims the wiki has verified; open questions are listed at the end.${job.kb.clients?.length ? ' Standard product behaviour only: client customisations are listed per client.' : ''}`, '', '## Start here', '', `- Open the ${mod} hub first, then only the pages you need.`, `- Each number in a page leads to the exact sentence in the source.`, ''];
      const tasks = mp.map((p) => ({ p, steps: ofKind(p, ['step']) })).filter((x) => x.steps.length);
      if (tasks.length) {
        lines.push('## Common tasks', '');
        for (const t of tasks.slice(0, 8)) {
          lines.push(`### [${t.p.rec.title}](page:${t.p.rec.id})`, '');
          t.steps.slice(0, 6).forEach((c, i) => lines.push(`${i + 1}. ${c.statement} ${use(t.p, c)}`));
          lines.push('');
        }
      }
      const rules = mp.flatMap((p) => ofKind(p, ['limit', 'rule']).map((c) => ({ p, c })));
      if (rules.length) {
        lines.push('## Rules and limits to remember', '');
        for (const { p, c } of rules.slice(0, 14)) lines.push(`- ${c.statement}${wd(p.rec.activeWave!).support.get(c.id)?.condition === 'sources disagree' ? ' (sources disagree)' : ''} — [${p.rec.title}](page:${p.rec.id}) ${use(p, c)}`);
        lines.push('');
      }
      const issues = mp.flatMap((p) => ofKind(p, ['issue']).map((c) => ({ p, c })));
      if (issues.length) {
        lines.push('## Known issues', '');
        for (const { p, c } of issues.slice(0, 10)) lines.push(`- ${c.statement} — [${p.rec.title}](page:${p.rec.id}) ${use(p, c)}`);
        lines.push('');
      }
      const modGaps = [...gaps.filter((g) => (secModule.get(g.ref) ?? '') === mod), ...pageGaps.filter((g) => mp.some((p) => p.rec.id === g.ref))];
      const modOpen = open.filter((x) => mp.some((p) => p.cited.includes(x.a) || p.cited.includes(x.b)));
      lines.push('## Open questions', '');
      if (!modGaps.length && !modOpen.length) lines.push('- None recorded.');
      for (const x of modOpen) lines.push(`- Sources disagree: ${x.explanation} Decide it in the Review inbox.`);
      for (const g of modGaps.slice(0, 20)) lines.push(`- ${g.title}: ${g.detail}`);
      if (job.kb.platform === 'other') lines.push('- This product has no live system to check against: everything here comes from documentation only.');
      else lines.push('- Nothing here has been checked against a live system yet (stages 4–5).');
      S.write(m(job, 'playbooks', `${slugify(mod)}.md`), `${lines.join('\n')}\n\n${footnotes(cited, claims, refs, (id) => sources.get(id) ?? id)}\n`);
      total += cited.size;
    }
    // One customisation list per client: what differs from the base product, page by page, every line cited.
    const clientPages = activePages(job).filter((p) => p.rec.client);
    const clients = [...new Set(clientPages.map((p) => p.rec.client!))].sort();
    for (const client of clients) {
      const cited = new Set<string>();
      const claims = new Map<string, Claim>();
      const refs = new Map<string, SectionRef>();
      const lines = [`# ${client} — customisations`, '', `> **Note:** what is configured or built for ${client} on top of the base product. These statements apply to ${client} only. They are not checked against the live system unless that system is ${client}'s own.`, ''];
      for (const mod of [...new Set(clientPages.filter((p) => p.rec.client === client).map((p) => p.rec.module))].sort()) {
        lines.push(`## ${mod}`, '');
        for (const p of clientPages.filter((x) => x.rec.client === client && x.rec.module === mod).sort((a, b) => a.rec.title.localeCompare(b.rec.title))) {
          const w = wd(p.rec.activeWave!);
          const cs = p.cited.map((id) => w.claims.get(id)).filter((c): c is Claim => !!c && w.support.get(c.id)?.status !== 'unsupported');
          if (!cs.length) continue;
          lines.push(`### [${p.rec.title}](page:${p.rec.id})`, '');
          for (const c of cs.slice(0, 12)) {
            claims.set(c.id, c);
            refs.set(c.sectionRef, w.refs.get(c.sectionRef)!);
            cited.add(c.id);
            const cond = w.support.get(c.id)?.condition;
            lines.push(`- ${c.statement}${cond ? ` (${cond})` : ''} [^${c.id}]`);
          }
          lines.push('');
        }
      }
      S.write(m(job, 'clients', `${slugify(client)}.md`), `${lines.join('\n')}\n\n${footnotes(cited, claims, refs, (id) => sources.get(id) ?? id)}\n`);
    }
    return { summary: `${modules.length} playbook(s), ${total} cited claim(s)${clients.length ? `; customisation list for ${clients.length} client(s)` : ''}`, counts: { playbooks: modules.length, claims: total, clients: clients.length } };
  },
};

// ---------------------------------------------------------------- 3D lint + gate

const gate3: StepDef = {
  id: '3D',
  stage: 3,
  title: 'Lint and gate',
  about: 'Code checks the whole map: registry matches the files on disk, footnotes and citations are intact, every page is on a hub, glossaries and playbooks cite verified claims only, no over-claims. Then enriched pages go live and the map becomes active.',
  async run(job) {
    const S = job.ctx.store;
    const wd = waveData(job);
    const gw = graphWave(job);
    const checks: Check[] = [];
    const add = (c: Check) => checks.push(c);
    const enrich = S.lines<{ pageId: string; revision: string | null }>(m(job, 'enrich.jsonl')).filter((e) => e.revision);
    const candidate = new Map(enrich.map((e) => [e.pageId, e.revision!]));
    // Registry vs disk, for every page and every revision.
    const registry: string[] = [];
    const recs = S.list(job.k('pages')).map((id) => S.readJson<PageRecord>(job.k('pages', id, 'page.json')));
    for (const r of recs)
      for (const v of r.revisions) {
        const f = job.k('pages', r.id, 'revisions', `${v.id}.md`);
        if (!S.exists(f)) registry.push(`${r.id}: revision ${v.id} missing`);
        else if (shortId(hashBytes(S.readText(f))) !== v.id) registry.push(`${r.id}: revision ${v.id} changed on disk`);
      }
    add({ id: 'registry', label: 'Page registry matches the files on disk (every revision present and unchanged)', ok: !registry.length, severity: 'fail', detail: `${recs.length} page(s), ${registry.length} problem(s)`, items: registry.slice(0, 50) });
    // Pages as they will be after publication.
    const live = recs.filter((r) => r.activeRevision).map((r) => {
      const rev = candidate.get(r.id) ?? r.activeRevision!;
      const md = S.readText(job.k('pages', r.id, 'revisions', `${rev}.md`));
      return { r, rev, md, wave: r.revisions.find((x) => x.id === rev)?.wave ?? r.activeWave! };
    });
    const foot: string[] = [];
    const cites: string[] = [];
    const verified: string[] = [];
    const front: string[] = [];
    const wording: string[] = [];
    for (const p of live) {
      const defs = new Set([...p.md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((x) => x[1]));
      const body = strip(p.md);
      const used = new Set([...body.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((x) => x[1]));
      const undef = [...used].filter((u) => !defs.has(u));
      const unused = [...defs].filter((d) => !used.has(d));
      if (undef.length || unused.length) foot.push(`${p.r.id}: ${undef.length} undefined, ${unused.length} unused`);
      const ec = enforceCitations(body, defs);
      if (ec.removed.length) cites.push(`${p.r.id}: ${ec.removed.length} uncited line(s)`);
      const w = wd(p.wave);
      const bad = [...defs].filter((d) => !w.claims.has(d) || w.support.get(d)?.status === 'unsupported');
      if (bad.length) verified.push(`${p.r.id}: ${bad.join(', ')}`);
      const fm = /^---\n([\s\S]*?)\n---/.exec(p.md)?.[1] ?? '';
      const missing = ['id', 'title', 'module', 'kind', 'wave', 'evidence'].filter((k) => !new RegExp(`^${k}: `, 'm').test(fm));
      if (missing.length || !new RegExp(`^id: ${p.r.id}$`, 'm').test(fm)) front.push(`${p.r.id}: ${missing.length ? `missing ${missing.join(', ')}` : 'id does not match'}`);
      const oc = overclaims(body);
      if (oc.length) wording.push(`${p.r.id}: ${oc.join(', ')}`);
    }
    add({ id: 'footnotes', label: 'Every citation has a source note and every source note is used', ok: !foot.length, severity: 'fail', detail: `${foot.length} page(s)`, items: foot });
    add({ id: 'citations', label: 'Every line of every page cites a claim (including enriched pages)', ok: !cites.length, severity: 'fail', detail: `${cites.length} page(s)`, items: cites });
    add({ id: 'verified', label: 'Pages cite only claims that stage 1 verified', ok: !verified.length, severity: 'fail', detail: `${verified.length} page(s)`, items: verified });
    add({ id: 'frontmatter', label: 'Every page has complete front matter', ok: !front.length, severity: 'fail', detail: `${front.length} page(s)`, items: front });
    // Hubs cover every page.
    const hubDir = job.k('graph', gw, 'hubs');
    const onHub = new Set(S.list(hubDir).flatMap((f) => [...S.readText(`${hubDir}/${f}`).matchAll(/\(page:([^)]+)\)/g)].map((x) => x[1])));
    const offHub = live.filter((p) => !onHub.has(p.r.id)).map((p) => p.r.title);
    add({ id: 'hubs', label: 'Every page is listed on its module hub', ok: !offHub.length, severity: 'fail', detail: `${live.length - offHub.length} of ${live.length}`, items: offHub });
    // Glossaries and playbooks.
    const extra: string[] = [];
    const known = new Set(live.map((p) => p.r.id));
    const allClaims = new Set(live.flatMap((p) => [...wd(p.wave).claims.keys()]));
    for (const dir of ['glossary', 'playbooks', 'clients'])
      for (const f of S.list(m(job, dir))) {
        const md = S.readText(m(job, dir, f));
        const defs = new Set([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((x) => x[1]));
        const ec = enforceCitations(citedLines(strip(md)), defs);
        if (ec.removed.length) extra.push(`${dir}/${f}: ${ec.removed.length} uncited line(s)`);
        const unknown = [...defs].filter((d) => !allClaims.has(d));
        if (unknown.length) extra.push(`${dir}/${f}: ${unknown.length} unknown claim(s)`);
        const dead = [...md.matchAll(/\(page:([^)]+)\)/g)].map((x) => x[1]).filter((id) => !known.has(id));
        if (dead.length) extra.push(`${dir}/${f}: ${dead.length} dead link(s)`);
        const oc = overclaims(strip(md));
        if (oc.length) wording.push(`${dir}/${f}: ${oc.join(', ')}`);
      }
    add({ id: 'map', label: 'Glossaries, playbooks and client customisation lists cite verified claims and link to live pages only', ok: !extra.length, severity: 'fail', detail: `${extra.length} problem(s)`, items: extra });
    add({ id: 'wording', label: 'No over-claims anywhere in the map', ok: !wording.length, severity: 'fail', detail: `${wording.length} file(s)`, items: wording });
    // Gaps: named, not hidden.
    const pageGaps = S.lines<Gap>(m(job, 'page_gaps.jsonl'));
    const kind = (k: string) => pageGaps.filter((g) => g.kind === k);
    add({ id: 'thin', label: `No thin pages (more than ${THIN} cited claims each)`, ok: !kind('thin_page').length, severity: 'gap', detail: `${kind('thin_page').length} thin page(s) left, ${enrich.length} enriched`, items: kind('thin_page').map((g) => g.title) });
    add({ id: 'broad', label: 'One concept per page', ok: !kind('broad_page').length, severity: 'gap', detail: `${kind('broad_page').length} page(s) may mix topics`, items: kind('broad_page').map((g) => g.title) });
    add({ id: 'dup', label: 'No two pages share a title in a module', ok: !kind('duplicate_title').length, severity: 'gap', detail: `${kind('duplicate_title').length} duplicate(s)`, items: kind('duplicate_title').map((g) => g.title) });
    const concepts = S.readJson<Concept[]>(m(job, 'concepts.json'), []);
    const undefinedTerms = concepts.filter((c) => !c.definition);
    add({ id: 'concepts', label: 'Every object and term has a cited definition', ok: !undefinedTerms.length, severity: 'gap', detail: `${concepts.length - undefinedTerms.length} of ${concepts.length}`, items: undefinedTerms.map((c) => c.term).slice(0, 50) });
    const stage1Wave = S.readJson<{ wave: string } | null>(job.k('active', 'stage1.json'), null)?.wave ?? job.run.id;
    const carried = S.lines<Gap>(job.k('waves', stage1Wave, 'registers', 'gaps.jsonl'));
    add({ id: 'carried', label: 'No gaps carried over from stage 1', ok: !carried.length, severity: 'gap', detail: `${carried.length} named gap(s) — listed in each playbook's open questions` });

    const snapshot = { wave: job.run.id, graphWave: gw, pages: live.map((p) => [p.r.id, p.rev]), concepts: hashValue(concepts), files: ['glossary', 'playbooks'].flatMap((d) => S.list(m(job, d)).map((f) => [`${d}/${f}`, hashBytes(S.readText(m(job, d, f)))])) };
    const snapHash = hashValue(snapshot);
    S.writeJson(m(job, 'snapshot.json'), { ...snapshot, hash: snapHash });
    const g = gate(3, checks, snapHash);
    S.writeJson(m(job, 'gate.json'), g);
    S.writeJson(job.w('gates', 'stage3.json'), g);
    job.run.gates['3'] = g.verdict;
    if (g.verdict !== 'PASS' && g.verdict !== 'PASS_WITH_GAPS') return { summary: `Gate ${g.verdict}: map not activated` };
    // Consolidated gap register for the map.
    S.writeLines(m(job, 'gaps.jsonl'), [...carried, ...pageGaps]);
    // Publish enriched revisions, then exit, attestation and the stage marker LAST.
    for (const [pageId, rev] of candidate) {
      const p = S.readJson<PageRecord>(job.k('pages', pageId, 'page.json'));
      for (const r of p.revisions) {
        if (r.id === rev) r.status = 'published';
        else if (r.status === 'published') r.status = 'superseded';
      }
      p.activeRevision = rev;
      S.writeJson(job.k('pages', pageId, 'page.json'), p);
    }
    const badge = g.verdict === 'PASS' ? 'MAPPED' : 'MAP_GAPS';
    const exit: Record<string, unknown> = { stage: 3, wave: job.run.id, verdict: g.verdict, badge, snapshotHash: snapHash, gateHash: hashValue(g) };
    exit.hash = hashValue(exit);
    S.writeJson(job.w('exit', 'stage3.json'), exit);
    const att: Record<string, unknown> = { validator: VALIDATOR, exitHash: exit.hash, at: new Date().toISOString() };
    att.hash = hashValue(att);
    S.writeJson(job.w('exit', 'stage3_attestation.json'), att);
    S.writeJson(job.k('active', 'stage3.json'), { wave: job.run.id, verdict: g.verdict, badge, exitHash: exit.hash, attestationHash: att.hash, at: att.at });
    return { summary: `Gate ${g.verdict} (${badge}): ${candidate.size} enriched page(s) published` };
  },
};

export const STAGE3_STEPS: StepDef[] = [concepts, thinPages, playbooks, gate3];
