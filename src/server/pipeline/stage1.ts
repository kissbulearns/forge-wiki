import * as path from 'node:path';
import { confluencePage, confluenceTree, jiraSearch } from '../ingest/atlassian';
import { allowed, NetError, safeFetch, type Allow } from '../ingest/net';
import { formatOf, normalize } from '../ingest/normalize';
import { scanText, SCANNER } from '../ingest/scan';
import { splitSections, slugify, type Section } from '../ingest/sections';
import { listSources, type Source } from '../kb';
import { hashBytes, hashValue, identity, selfHash, shortId } from '../util/hash';
import { mapLimit } from '../util/misc';
import { redact } from '../util/redact';
import { enforceCitations, gate, overclaims, quoteFound, VALIDATOR } from './gates';
import type { Job, StepDef } from './run';
import type { Candidate, Capture, Check, Claim, Contradiction, Gap, PagePlan, SectionRef, Support, Triage } from './types';

/**
 * Stage 1 — Evidence. From sources to published, fully cited candidate pages.
 *
 *   1A lock → 1B discover → 1C triage → 1D capture → 1E normalize → 1F admit
 *   → 1G claims (plan → contradictions → support) → 1H pages (plan → draft → cite-check) → 1I gate + publish
 *
 * Laws enforced here (and re-checked by the gate):
 *   - candidates are written once; captures and normalizations are immutable and content-addressed;
 *   - a claim is usable only if its quote is found verbatim in its section; unsupported claims are never drafted;
 *   - every line of a page cites a usable claim, or it is removed;
 *   - every section of every source ends up on a page, as structure, or as a named gap;
 *   - pages become active only after the gate passes, and the stage marker is written last.
 */

const reg = (job: Job, name: string) => job.w('registers', `${name}.jsonl`);

// ---------------------------------------------------------------- 1A lock

const lock: StepDef = {
  id: '1A',
  stage: 1,
  title: 'Lock the wave',
  about: 'Freezes what this wave covers: the knowledge base, its sources and the settings. Later steps check against this.',
  async run(job) {
    const sources = listSources(job.ctx, job.kb.id).filter((s) => job.run.sourceIds.includes(s.id));
    const manifest = {
      kb: { id: job.kb.id, name: job.kb.name, product: job.kb.product, scope: job.kb.scope, modules: job.kb.modules, platform: job.kb.platform },
      wave: job.run.id,
      stages: job.run.stages,
      sources,
      provider: job.run.provider,
      validator: VALIDATOR,
      scanner: SCANNER,
      settings: { maxPages: job.ctx.cfg.sources.maxPages },
      lockedAt: job.run.createdAt,
    };
    const hash = hashValue(manifest);
    job.ctx.store.writeOnce(job.w('manifest.json'), JSON.stringify({ ...manifest, hash }, null, 2));
    job.run.manifestHash = hash;
    return { summary: `${sources.length} source(s) locked`, counts: { sources: sources.length } };
  },
};

// ---------------------------------------------------------------- 1B discover

function links(html: string, base: string): string[] {
  return [...html.matchAll(/href\s*=\s*"([^"#]+)"/gi)]
    .map((m) => {
      try {
        const u = new URL(m[1], base);
        u.hash = '';
        return u.toString();
      } catch {
        return '';
      }
    })
    .filter((u) => u && !/\.(png|jpe?g|gif|svg|css|js|ico|zip|exe|woff2?)(\?|$)/i.test(u));
}

const discover: StepDef = {
  id: '1B',
  stage: 1,
  title: 'Discover',
  about: 'Expands each source into the documents it contains: the pages of a web guide, a Confluence page tree, the issues a JQL query returns.',
  async run(job) {
    if (job.ctx.store.exists(reg(job, 'candidates'))) return { summary: 'already discovered (candidates are written once)' };
    const sources = (job.ctx.store.readJson<{ sources: Source[] }>(job.w('manifest.json'))).sources;
    const cands: Candidate[] = [];
    const completeness: Record<string, unknown>[] = [];
    const gaps: Gap[] = [];
    job.lanes(sources.map((s) => ({ name: s.label, status: 'waiting' })));
    const add = (c: Omit<Candidate, 'id'>) => {
      const id = identity('candidate', { sourceId: c.sourceId, locator: c.locator }).id;
      if (!cands.some((x) => x.id === id)) cands.push({ id, ...c });
      return id;
    };
    for (const [i, s] of sources.entries()) {
      job.checkPause();
      job.lane(i, { status: 'working' });
      const base = { sourceId: s.id, module: s.module, authority: s.authority, ...(s.client ? { client: s.client } : {}) };
      const before = cands.length;
      const problems: string[] = [];
      try {
        if (s.kind === 'file') add({ ...base, kind: 'file', locator: job.k('uploads', s.id, s.fileName), title: s.label, mime: s.mime });
        else if (s.kind === 'url') {
          const start = new URL(s.url);
          const allow: Allow = { hosts: [start.hostname, ...job.ctx.cfg.sources.extraAllowedHosts], pathPrefixes: s.pathPrefix ? [s.pathPrefix] : [] };
          let level = [s.url];
          const seen = new Set<string>();
          for (let depth = 0; depth <= s.maxDepth && level.length; depth++) {
            const next: string[] = [];
            for (const url of level) {
              if (seen.has(url) || cands.length - before >= job.ctx.cfg.sources.maxPages) continue;
              seen.add(url);
              try {
                const r = await safeFetch(url, allow, { insecureHosts: job.ctx.cfg.sources.insecureTlsHosts });
                if (r.status !== 200) {
                  problems.push(`${url}: HTTP ${r.status}`);
                  continue;
                }
                const id = identity('candidate', { sourceId: s.id, locator: url }).id;
                job.ctx.store.write(job.w('scratch', `${id}.bin`), r.body);
                const title = /<title[^>]*>([^<]*)/i.exec(r.body.toString('utf8'))?.[1]?.trim() || url;
                add({ ...base, kind: 'web', locator: url, title, scratch: job.w('scratch', `${id}.bin`), mime: r.contentType.split(';')[0] });
                if (depth < s.maxDepth && /html/.test(r.contentType)) for (const l of links(r.body.toString('utf8'), r.url)) if (allowed(new URL(l), allow)) next.push(l);
              } catch (e) {
                problems.push(`${url}: ${e instanceof NetError ? e.kind : (e as Error).message}`);
              }
            }
            level = next;
          }
        } else if (s.kind === 'confluence') {
          const t = await confluenceTree(job.ctx, s.connectionId, s.rootIds, s.maxDepth, s.spaces, job.ctx.cfg.sources.maxPages);
          for (const p of t.pages) add({ ...base, kind: 'confluence', locator: p.id, title: p.title, revisionHint: `v${p.version}`, parent: p.parentId, mime: 'text/html' });
          for (const p of t.problems) problems.push(`page ${p.id}: ${p.reach}`);
        } else if (s.kind === 'jira') {
          const r = await jiraSearch(job.ctx, s.connectionId, s.jql, s.max, s.epicField);
          if (r.reach !== 'reachable') problems.push(`JQL search: ${r.reach}`);
          for (const it of r.issues) {
            const id = identity('candidate', { sourceId: s.id, locator: it.key }).id;
            job.ctx.store.write(job.w('scratch', `${id}.md`), it.markdown);
            // One feature per epic; an epic, or work outside any epic, is its own feature.
            const featureKey = /^epic$/i.test(it.type) ? it.key : (it.epic ?? it.key);
            const feature = { key: featureKey, title: featureKey === it.key ? it.summary : (r.epics.get(featureKey) ?? featureKey) };
            add({ ...base, kind: 'jira', locator: it.key, title: `${it.key}: ${it.summary}`, revisionHint: it.updated, scratch: job.w('scratch', `${id}.md`), mime: 'text/markdown', work: { key: it.key, type: it.type, status: it.status, done: it.done, feature, fixVersions: it.fixVersions } });
          }
        }
        job.lane(i, { status: problems.length && cands.length === before ? 'failed' : 'done', detail: `${cands.length - before} document(s)${problems.length ? `, ${problems.length} problem(s)` : ''}` });
      } catch (e) {
        problems.push((e as Error).message);
        job.lane(i, { status: 'failed', detail: (e as Error).message });
      }
      for (const p of problems) gaps.push({ id: `gap-${shortId(hashValue({ s: s.id, p })).slice(0, 10)}`, kind: 'unreachable', ref: s.id, title: s.label, detail: redact(p) });
      completeness.push({ sourceId: s.id, label: s.label, candidates: cands.length - before, problems: problems.map(redact) });
    }
    job.ctx.store.writeOnce(reg(job, 'candidates'), cands.map((c) => JSON.stringify(c)).join('\n') + '\n');
    job.ctx.store.writeJson(job.w('discovery_completeness.json'), { sources: completeness, total: cands.length });
    for (const g of gaps) job.ctx.store.append(reg(job, 'gaps'), g);
    if (!cands.length) throw new Error('Nothing was discovered. Check the sources (see the step lanes for the reason).');
    return { summary: `${cands.length} document(s) from ${sources.length} source(s)`, counts: { documents: cands.length, problems: gaps.length } };
  },
};

// ---------------------------------------------------------------- 1C triage

const triage: StepDef = {
  id: '1C',
  stage: 1,
  title: 'Triage',
  about: 'Decides, per document, what kind of evidence it is and whether to capture it. Every document gets a row; nothing is dropped silently.',
  async run(job) {
    const cands = job.ctx.store.lines<Candidate>(reg(job, 'candidates'));
    const seen = new Set<string>();
    const rows: Triage[] = cands.map((c) => {
      const fmt = formatOf(c.locator, c.mime);
      const evidence_type: Triage['evidence_type'] = c.kind === 'jira' ? 'work' : fmt === 'xlsx' || fmt === 'csv' ? 'sheet' : fmt === 'image' ? 'screenshot' : c.authority === 'notes' ? 'notes' : 'guide';
      const dup = seen.has(c.locator.toLowerCase());
      seen.add(c.locator.toLowerCase());
      return { candidateId: c.id, publisher_authority: c.authority, evidence_type, applicability_status: 'applicable', capture_eligibility: dup ? 'skip' : 'capture', reason: dup ? 'duplicate of another document in this wave' : undefined };
    });
    job.ctx.store.writeLines(reg(job, 'triage'), rows);
    const n = rows.filter((r) => r.capture_eligibility === 'capture').length;
    return { summary: `${n} to capture, ${rows.length - n} skipped`, counts: { capture: n, skipped: rows.length - n } };
  },
};

// ---------------------------------------------------------------- 1D capture

const extOf = (c: Candidate) => (c.kind === 'jira' ? '.md' : c.kind === 'confluence' || c.kind === 'web' ? (/pdf/.test(c.mime ?? '') ? '.pdf' : '.html') : path.extname(c.locator) || '.bin');

const capture: StepDef = {
  id: '1D',
  stage: 1,
  title: 'Capture',
  about: 'Stores the exact bytes of each document with a content hash. An unchanged document from an earlier wave is reused, not fetched again into a new copy.',
  async run(job) {
    const cands = new Map(job.ctx.store.lines<Candidate>(reg(job, 'candidates')).map((c) => [c.id, c]));
    const todo = job.ctx.store.lines<Triage>(reg(job, 'triage')).filter((t) => t.capture_eligibility === 'capture');
    const done = new Map(job.ctx.store.lines<Capture>(reg(job, 'captures')).map((c) => [c.candidateId, c]));
    job.lanes(todo.slice(0, 60).map((t) => ({ name: cands.get(t.candidateId)!.title, status: done.has(t.candidateId) ? 'done' : 'waiting' })));
    let reused = 0;
    await mapLimit(todo, job.ctx.cfg.llm.parallel, async (t, i) => {
      if (done.has(t.candidateId)) return;
      job.checkPause();
      const c = cands.get(t.candidateId)!;
      if (i < 60) job.lane(i, { status: 'working' });
      try {
        let bytes: Buffer;
        if (c.kind === 'file') bytes = job.ctx.store.readBytes(c.locator);
        else if (c.kind === 'confluence') {
          const src = listSources(job.ctx, job.kb.id).find((s) => s.id === c.sourceId);
          if (src?.kind !== 'confluence') throw new Error('source missing');
          bytes = Buffer.from((await confluencePage(job.ctx, src.connectionId, c.locator)).html, 'utf8');
        } else bytes = job.ctx.store.readBytes(c.scratch!);
        const rawHash = hashBytes(bytes);
        const sourceRevision = shortId(hashValue({ rawHash, hint: c.revisionHint ?? null }));
        const env = identity('capture', { sourceId: c.sourceId, locator: c.locator, rawHash });
        const dir = job.k('raw', 'captures', c.sourceId, sourceRevision, env.id);
        const ext = extOf(c);
        const isNew = job.ctx.store.writeOnce(`${dir}/content${ext}`, bytes);
        if (isNew) job.ctx.store.writeJson(`${dir}/capture.json`, { captureId: env.id, captureHash: env.hash, sourceId: c.sourceId, locator: c.locator, title: c.title, rawHash, sourceRevision, bytes: bytes.length, mime: c.mime ?? '', requestContext: { kind: c.kind, locator: c.locator, revisionHint: c.revisionHint ?? null }, capturedAt: new Date().toISOString() });
        else reused++;
        const rec: Capture = { candidateId: c.id, sourceId: c.sourceId, captureId: env.id, captureHash: env.hash, rawHash, sourceRevision, path: `${dir}/content${ext}`, bytes: bytes.length, reused: !isNew };
        job.ctx.store.append(reg(job, 'captures'), rec);
        if (i < 60) job.lane(i, { status: 'done', detail: isNew ? `${Math.round(bytes.length / 1024)} KB` : 'unchanged — reused' });
      } catch (e) {
        job.ctx.store.append(reg(job, 'gaps'), { id: `gap-${c.id.slice(0, 10)}`, kind: 'unreachable', ref: c.id, title: c.title, detail: redact((e as Error).message) } satisfies Gap);
        if (i < 60) job.lane(i, { status: 'failed', detail: redact((e as Error).message) });
      }
    });
    const n = job.ctx.store.lines<Capture>(reg(job, 'captures')).length;
    return { summary: `${n} captured (${reused} unchanged since an earlier wave)`, counts: { captured: n, reused } };
  },
};

// ---------------------------------------------------------------- 1E normalize

const normalizeStep: StepDef = {
  id: '1E',
  stage: 1,
  title: 'Normalize',
  about: 'Turns each capture into Markdown with its real headings (screenshots are read by the model), removes secrets and quarantines instructions aimed at an AI.',
  async run(job) {
    const caps = job.ctx.store.lines<Capture>(reg(job, 'captures'));
    const cands = new Map(job.ctx.store.lines<Candidate>(reg(job, 'candidates')).map((c) => [c.id, c]));
    const triage = new Map(job.ctx.store.lines<Triage>(reg(job, 'triage')).map((t) => [t.candidateId, t]));
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s]));
    const refs: SectionRef[] = [];
    let secrets = 0;
    let quarantined = 0;
    job.lanes(caps.slice(0, 60).map((c) => ({ name: cands.get(c.candidateId)!.title, status: 'waiting' })));
    await mapLimit(caps, job.ctx.cfg.llm.parallel, async (cap, i) => {
      job.checkPause();
      const cand = cands.get(cap.candidateId)!;
      const src = sources.get(cap.sourceId);
      const env = identity('normalization', { captureId: cap.captureId, normalizer: '1', scanner: SCANNER.ruleset });
      const dir = job.k('raw', 'normalized', cap.sourceId, cap.captureId, env.id);
      if (i < 60) job.lane(i, { status: 'working' });
      let sections: Section[];
      if (job.ctx.store.exists(`${dir}/sections.json`)) {
        sections = job.ctx.store.readJson<Section[]>(`${dir}/sections.json`);
        if (i < 60) job.lane(i, { status: 'done', detail: 'unchanged — reused' });
      } else {
        const bytes = job.ctx.store.readBytes(cap.path);
        const n = normalize(path.basename(cap.path) === 'content.md' ? 'content.md' : cand.kind === 'file' ? cand.locator : `content${path.extname(cap.path)}`, bytes, cand.mime);
        let md = n.markdown;
        if (n.report.format === 'image') {
          const mime = /\.png$/i.test(cand.locator) ? 'image/png' : 'image/jpeg';
          md = await job.brain.image(cand.title, `data:${mime};base64,${bytes.toString('base64')}`, src?.kind === 'file' ? src.notes : undefined);
          if (!/^#\s/m.test(md)) md = `# ${cand.title}\n\n${md}`;
          n.report.quality = job.run.provider === 'azure' || (src?.kind === 'file' && src.notes) ? 'partial' : 'low';
        }
        const scan = scanText(md);
        secrets += scan.secretsRedacted;
        quarantined += scan.quarantined.length;
        for (const q of scan.quarantined) job.ctx.store.append(reg(job, 'quarantine'), { normalizationId: env.id, captureId: cap.captureId, title: cand.title, ...q, scan: scan.record });
        sections = splitSections(scan.text);
        job.ctx.store.write(`${dir}/content.md`, scan.text);
        job.ctx.store.writeJson(`${dir}/report.json`, { normalizationId: env.id, normalizationHash: env.hash, captureId: cap.captureId, ...n.report, secretsRedacted: scan.secretsRedacted, quarantinedLines: scan.quarantined.length, scan: scan.record });
        job.ctx.store.writeJson(`${dir}/sections.json`, sections);
        if (n.report.quality === 'low') job.ctx.store.append(reg(job, 'gaps'), { id: `gap-${env.id.slice(0, 10)}`, kind: 'low_quality_source', ref: env.id, title: cand.title, detail: n.report.notes.join(' ') } satisfies Gap);
        if (i < 60) job.lane(i, { status: 'done', detail: `${sections.length} section(s)${scan.quarantined.length ? `, ${scan.quarantined.length} line(s) quarantined` : ''}` });
      }
      const docTitle = cand.kind === 'jira' ? cand.title : (sections[0]?.title ?? cand.title);
      for (const s of sections) refs.push({ ref: `${env.id}#${s.key}`, normalizationId: env.id, captureId: cap.captureId, sourceId: cap.sourceId, candidateId: cand.id, module: cand.module, authority: cand.authority, evidenceType: triage.get(cand.id)?.evidence_type ?? 'guide', docTitle, key: s.key, level: s.level, title: s.title, trail: s.trail, slug: s.slug, chars: s.chars, hash: hashBytes(s.body), ...(cand.client ? { client: cand.client } : {}), ...(cand.work ? { work: cand.work } : {}) });
    });
    refs.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));
    job.ctx.store.writeLines(reg(job, 'sections'), refs);
    return { summary: `${refs.length} section(s) from ${caps.length} document(s)${secrets ? `; ${secrets} secret(s) redacted` : ''}${quarantined ? `; ${quarantined} line(s) quarantined` : ''}`, counts: { sections: refs.length, secretsRedacted: secrets, quarantined } };
  },
};

// ---------------------------------------------------------------- 1F admit

export function sectionBody(job: Job, ref: SectionRef): string {
  const secs = job.ctx.store.readJson<Section[]>(job.k('raw', 'normalized', ref.sourceId, ref.captureId, ref.normalizationId, 'sections.json'));
  return secs.find((s) => s.key === ref.key)?.body ?? '';
}

const admit: StepDef = {
  id: '1F',
  stage: 1,
  title: 'Admit',
  about: 'Decides which documents may be used as evidence and builds the analysis view: the sections each module will be built from.',
  async run(job) {
    const refs = job.ctx.store.lines<SectionRef>(reg(job, 'sections'));
    const byNorm = new Map<string, SectionRef[]>();
    for (const r of refs) byNorm.set(r.normalizationId, [...(byNorm.get(r.normalizationId) ?? []), r]);
    const rows = [...byNorm].map(([normId, secs]) => {
      const r = secs[0];
      const report = job.ctx.store.readJson<any>(job.k('raw', 'normalized', r.sourceId, r.captureId, normId, 'report.json'));
      const chars = secs.reduce((n, s) => n + s.chars, 0);
      const status = chars < 20 ? 'inadmissible' : report.quality === 'low' ? 'admissible_with_conditions' : 'admissible';
      return { normalizationId: normId, docTitle: r.docTitle, module: r.module, status, reason: chars < 20 ? 'no usable text' : report.quality === 'low' ? report.notes?.join(' ') : undefined };
    });
    job.ctx.store.writeLines(reg(job, 'admissibility'), rows);
    const admitted = new Set(rows.filter((r) => r.status !== 'inadmissible').map((r) => r.normalizationId));
    const modules: Record<string, { sections: number; documents: number }> = {};
    for (const r of refs.filter((x) => admitted.has(x.normalizationId))) {
      modules[r.module] ??= { sections: 0, documents: 0 };
      modules[r.module].sections++;
    }
    for (const r of rows.filter((x) => admitted.has(x.normalizationId))) modules[r.module].documents++;
    job.ctx.store.writeJson(job.w('views', 'analysis.json'), { modules, admitted: [...admitted] });
    return { summary: `${admitted.size} of ${rows.length} document(s) admitted`, counts: { admitted: admitted.size, refused: rows.length - admitted.size } };
  },
};

// ---------------------------------------------------------------- page keys

/** Navigation-only sections: structure, not knowledge. */
const NAV = new Set(['see-also', 'related-topics', 'related-links', 'in-this-section', 'contents', 'table-of-contents']);
const GENERIC = new Set(['overview', 'introduction', 'prerequisites', 'before-you-begin', 'notes', 'summary', 'see-also', 'description', 'comments', 'steps', 'procedure', 'example', 'examples', 'related-topics', 'considerations', 'limitations', 'known-issues', 'document']);

/**
 * Which page a section belongs to. Same-titled sections of one module (from different sources) share a page.
 * Jira work goes to one page per feature (its epic). A client's material gets pages of its own, so a
 * customisation never mixes into a base-product page.
 */
export function pageKey(r: SectionRef): { id: string; title: string; kind: PagePlan['kind'] } {
  const k = basePageKey(r);
  if (!r.client) return k;
  return { id: `${slugify(r.module)}--${slugify(r.client)}--${k.id.split('--').slice(1).join('--')}`, title: `${k.title} (${r.client})`, kind: k.kind };
}
function basePageKey(r: SectionRef): { id: string; title: string; kind: PagePlan['kind'] } {
  const mod = slugify(r.module);
  if (r.work) return { id: `${mod}--feature-${slugify(r.work.feature.key)}`, title: `${r.work.feature.title} (${r.work.feature.key})`, kind: 'feature' };
  if (r.level === 1) return { id: `${mod}--${slugify(r.title)}`, title: r.title, kind: r.evidenceType === 'screenshot' ? 'screen' : r.evidenceType === 'sheet' ? 'sheet' : 'concept' };
  const generic = GENERIC.has(r.slug);
  const title = generic ? `${r.trail[r.trail.length - 2] ?? r.docTitle} — ${r.title}` : r.title;
  return { id: `${mod}--${slugify(title)}`, title, kind: r.evidenceType === 'sheet' ? 'sheet' : r.evidenceType === 'screenshot' ? 'screen' : 'concept' };
}

/** Work that is not delivered yet: its facts are kept, marked planned, never stated as how things are. */
const plannedCondition = (r: SectionRef) => (r.work && !r.work.done ? `planned in ${r.work.key} (${r.work.status}), not delivered yet` : undefined);

// ---------------------------------------------------------------- 1G claims

const claimsStep: StepDef = {
  id: '1G',
  stage: 1,
  title: 'Claims',
  about: 'Sub-agents read every section and list its claims, each with a quote. Code then checks every quote word for word against the source, and sources that disagree are flagged.',
  async run(job) {
    const admitted = new Set(job.ctx.store.readJson<{ admitted: string[] }>(job.w('views', 'analysis.json')).admitted);
    const refs = job.ctx.store.lines<SectionRef>(reg(job, 'sections')).filter((r) => admitted.has(r.normalizationId));
    const work = refs.filter((r) => r.chars >= 25);
    // G1 — claim plan (resumable per section).
    const doneRefs = new Set(job.ctx.store.lines<{ ref: string }>(reg(job, 'claim_plan_progress')).map((x) => x.ref));
    job.lanes(work.slice(0, 80).map((r) => ({ name: `${r.docTitle} › ${r.title}`.slice(0, 90), status: doneRefs.has(r.ref) ? 'done' : 'waiting' })));
    await mapLimit(work, job.ctx.cfg.llm.parallel, async (r, i) => {
      if (doneRefs.has(r.ref)) return;
      job.checkPause();
      if (i < 80) job.lane(i, { status: 'working' });
      const body = sectionBody(job, r);
      const raw = await job.brain.claims({ docTitle: r.docTitle, trail: r.trail, body, evidenceType: r.evidenceType });
      let n = 0;
      for (const c of raw.slice(0, 120)) {
        if (!c?.statement || !c?.quote) continue;
        // A redacted secret is evidence of redaction, not knowledge.
        if (/\[REDACTED|\[quarantined line\]/.test(`${c.statement} ${c.quote}`)) continue;
        const env = identity('claim', { section: r.hash, quote: String(c.quote), statement: String(c.statement) });
        const claim: Claim = { id: `c${env.id.slice(0, 10)}`, sectionRef: r.ref, module: r.module, ...(r.client ? { client: r.client } : {}), statement: redact(String(c.statement)).slice(0, 600), quote: String(c.quote).slice(0, 400), kind: (['fact', 'step', 'setting', 'rule', 'limit', 'issue'].includes(c.kind) ? c.kind : 'fact') as Claim['kind'], entities: (Array.isArray(c.entities) ? c.entities : []).filter((e) => e?.name).slice(0, 12).map((e) => ({ name: String(e.name).slice(0, 80), kind: String(e.kind ?? 'term').slice(0, 20) })) };
        job.ctx.store.append(reg(job, 'claim_plan'), claim);
        n++;
      }
      job.ctx.store.append(reg(job, 'claim_plan_progress'), { ref: r.ref, claims: n });
      if (i < 80) job.lane(i, { status: 'done', detail: `${n} claim(s)` });
    });
    // De-duplicate (a resumed lane may have appended twice).
    const claims = [...new Map(job.ctx.store.lines<Claim>(reg(job, 'claim_plan')).map((c) => [c.id, c])).values()];
    const refMap = new Map(refs.map((r) => [r.ref, r]));

    // G3 (support) is computed before G2 only to know which claims are usable; G2 then adjusts support.
    const bodies = new Map<string, string>();
    const support = new Map<string, Support>();
    for (const c of claims) {
      const r = refMap.get(c.sectionRef)!;
      if (!bodies.has(r.ref)) bodies.set(r.ref, sectionBody(job, r));
      const planned = plannedCondition(r);
      support.set(c.id, !quoteFound(c.quote, bodies.get(r.ref)!) ? { claimId: c.id, status: 'unsupported', reason: 'quote not found in the section — claim not usable' } : planned ? { claimId: c.id, status: 'conditional', reason: 'from implementation work that is not done', condition: planned } : { claimId: c.id, status: 'supported', reason: 'quote found verbatim in the section' });
    }

    // G2 — contradictions between sources, per page topic.
    const groups = new Map<string, Claim[]>();
    for (const c of claims) if (support.get(c.id)!.status === 'supported') groups.set(pageKey(refMap.get(c.sectionRef)!).id, [...(groups.get(pageKey(refMap.get(c.sectionRef)!).id) ?? []), c]);
    const decisions = job.ctx.store.readJson<Record<string, Contradiction['decision']>>(job.k('decisions.json'), {});
    const contradictions: Contradiction[] = [];
    const multi = [...groups].filter(([, cs]) => new Set(cs.map((c) => refMap.get(c.sectionRef)!.sourceId)).size > 1);
    for (const [topic, cs] of multi) {
      job.checkPause();
      const found = await job.brain.contradictions(topic, cs.slice(0, 80).map((c) => ({ id: c.id, statement: c.statement, quote: c.quote, source: refMap.get(c.sectionRef)!.sourceId })));
      for (const f of found) {
        const a = cs.find((c) => c.id === f.a);
        const b = cs.find((c) => c.id === f.b);
        // A client's customisation differing from the base product is not a contradiction: it is the customisation.
        if (!a || !b || a.id === b.id || refMap.get(a.sectionRef)!.sourceId === refMap.get(b.sectionRef)!.sourceId || (a.client ?? '') !== (b.client ?? '')) continue;
        const key = [a.id, b.id].sort().join('|');
        const d = decisions[key];
        contradictions.push({ id: `x-${shortId(hashValue(key)).slice(0, 10)}`, a: a.id, b: b.id, topic, explanation: String(f.explanation ?? '').slice(0, 400), status: d ? 'decided' : 'open', decision: d });
      }
    }
    for (const x of contradictions) {
      if (x.status === 'open') {
        for (const id of [x.a, x.b]) support.set(id, { claimId: id, status: 'conditional', reason: 'sources disagree', condition: 'sources disagree' });
        // (a planned claim that is also disputed is shown as disputed: both need a person's eye)
      } else if (x.decision!.keep === 'both') {
        for (const id of [x.a, x.b]) support.set(id, { claimId: id, status: 'conditional', reason: 'reviewer: both valid in different contexts', condition: x.decision!.note || 'depends on context' });
      } else {
        // Decisions are stored against the sorted pair of claim ids.
        const [first, second] = [x.a, x.b].sort();
        const lose = x.decision!.keep === 'a' ? second : first;
        support.set(lose, { claimId: lose, status: 'unsupported', reason: `reviewer chose the other source${x.decision!.note ? `: ${x.decision!.note}` : ''}` });
      }
    }
    job.ctx.store.writeLines(reg(job, 'claims'), claims);
    job.ctx.store.writeLines(reg(job, 'contradictions'), contradictions);
    job.ctx.store.writeLines(reg(job, 'claim_support'), [...support.values()]);
    const usable = [...support.values()].filter((s) => s.status !== 'unsupported').length;
    return { summary: `${claims.length} claim(s): ${usable} usable, ${claims.length - usable} rejected; ${contradictions.filter((x) => x.status === 'open').length} open contradiction(s)`, counts: { claims: claims.length, usable, rejected: claims.length - usable, contradictions: contradictions.length } };
  },
};

// ---------------------------------------------------------------- 1H pages

export interface PageRecord {
  id: string;
  module: string;
  title: string;
  kind: PagePlan['kind'];
  /** A client's customisation page; absent for the base product. */
  client?: string;
  activeRevision?: string;
  activeWave?: string;
  revisions: { id: string; wave: string; at: string; status: 'candidate' | 'published' | 'superseded' | 'rejected'; claims: number }[];
}

export function footnotes(cited: Set<string>, claims: Map<string, Claim>, refs: Map<string, SectionRef>, sourceLabel: (id: string) => string): string {
  return [...cited]
    .map((id) => {
      const c = claims.get(id)!;
      const r = refs.get(c.sectionRef)!;
      return `[^${id}]: "${c.quote.replace(/\s+/g, ' ').replace(/"/g, "'")}" — ${sourceLabel(r.sourceId)} › ${r.trail.join(' › ')}`;
    })
    .join('\n');
}

const pagesStep: StepDef = {
  id: '1H',
  stage: 1,
  title: 'Pages',
  about: 'Plans one page per topic, then sub-agents draft each page from usable claims only. Code removes any line without a valid citation; a page that loses too much is redrafted once with the reasons.',
  async run(job) {
    const admitted = new Set(job.ctx.store.readJson<{ admitted: string[] }>(job.w('views', 'analysis.json')).admitted);
    const refs = job.ctx.store.lines<SectionRef>(reg(job, 'sections')).filter((r) => admitted.has(r.normalizationId));
    const refMap = new Map(refs.map((r) => [r.ref, r]));
    const claims = new Map(job.ctx.store.lines<Claim>(reg(job, 'claims')).map((c) => [c.id, c]));
    const support = new Map(job.ctx.store.lines<Support>(reg(job, 'claim_support')).map((s) => [s.claimId, s]));
    const sources = new Map(listSources(job.ctx, job.kb.id).map((s) => [s.id, s.label]));
    const usableBySection = new Map<string, string[]>();
    for (const c of claims.values()) if (support.get(c.id)?.status !== 'unsupported') usableBySection.set(c.sectionRef, [...(usableBySection.get(c.sectionRef) ?? []), c.id]);

    // Page plan + coverage map.
    const plans = new Map<string, PagePlan>();
    const coverage: { ref: string; title: string; mappedTo: string; how: 'page' | 'structure' | 'gap' }[] = [];
    const gaps: Gap[] = [];
    const hasChildren = (r: SectionRef) => refs.some((x) => x.normalizationId === r.normalizationId && x.key.startsWith(`${r.key}.`));
    for (const r of refs) {
      const ids = usableBySection.get(r.ref) ?? [];
      if (ids.length) {
        const k = pageKey(r);
        const p = plans.get(k.id) ?? { pageId: k.id, module: r.module, title: k.title, kind: k.kind, ...(r.client ? { client: r.client } : {}), sectionRefs: [], claimIds: [] };
        p.sectionRefs.push(r.ref);
        p.claimIds.push(...ids);
        plans.set(k.id, p);
        coverage.push({ ref: r.ref, title: r.title, mappedTo: k.id, how: 'page' });
      } else if ((r.chars < 25 && (hasChildren(r) || r.level === 1)) || NAV.has(r.slug) || (r.evidenceType === 'work' && r.level === 1 && hasChildren(r))) coverage.push({ ref: r.ref, title: r.title, mappedTo: 'structure', how: 'structure' });
      else {
        const g: Gap = { id: `gap-${shortId(hashValue(r.ref)).slice(0, 10)}`, kind: r.chars < 25 ? 'thin_section' : 'no_claims', ref: r.ref, title: `${r.docTitle} › ${r.trail.join(' › ')}`, detail: r.chars < 25 ? 'The section has almost no text in the source.' : 'No claim from this section could be verified against its text.' };
        gaps.push(g);
        coverage.push({ ref: r.ref, title: r.title, mappedTo: g.id, how: 'gap' });
      }
    }
    // Parent page: the page of the nearest ancestor section that has one.
    for (const p of plans.values()) {
      const r = refMap.get(p.sectionRefs[0])!;
      for (let key = r.key.split('.').slice(0, -1); key.length; key = key.slice(0, -1)) {
        const anc = refs.find((x) => x.normalizationId === r.normalizationId && x.key === key.join('.'));
        const cov = anc && coverage.find((c) => c.ref === anc.ref && c.how === 'page');
        if (cov && cov.mappedTo !== p.pageId) {
          p.parentPageId = cov.mappedTo;
          break;
        }
      }
    }
    job.ctx.store.writeLines(reg(job, 'page_plan'), [...plans.values()]);
    job.ctx.store.writeLines(reg(job, 'coverage'), coverage);

    // Draft each page (resumable per page).
    const drafted = new Map(job.ctx.store.lines<{ pageId: string; revision: string | null }>(reg(job, 'drafts')).map((d) => [d.pageId, d]));
    const list = [...plans.values()];
    job.lanes(list.slice(0, 80).map((p) => ({ name: p.title, status: drafted.has(p.pageId) ? 'done' : 'waiting' })));
    await mapLimit(list, job.ctx.cfg.llm.parallel, async (p, i) => {
      if (drafted.has(p.pageId)) return;
      job.checkPause();
      if (i < 80) job.lane(i, { status: 'working' });
      const allowed = new Set(p.claimIds);
      const input = {
        title: p.title,
        module: p.module,
        claims: [...new Set(p.claimIds)].map((id) => {
          const c = claims.get(id)!;
          const s = support.get(id)!;
          return { id, statement: c.statement, kind: c.kind, conditional: s.status === 'conditional' && s.condition !== 'sources disagree' ? s.condition : undefined, disputed: s.condition === 'sources disagree' };
        }),
      };
      let feedback: string[] | undefined;
      let result: ReturnType<typeof enforceCitations> | undefined;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const md = await job.brain.draft({ ...input, feedback });
        const bad = overclaims(md);
        const cleaned = enforceCitations(md.split('\n').filter((l) => !overclaims(l).length).join('\n'), allowed);
        const lossy = cleaned.contentLines > 0 && cleaned.removed.length / cleaned.contentLines > 0.3;
        result = cleaned;
        if (!lossy && cleaned.cited.size > 0) break;
        feedback = [`${cleaned.removed.length} of ${cleaned.contentLines} lines had no valid citation`, ...(cleaned.unknown.length ? [`unknown claim ids used: ${[...new Set(cleaned.unknown)].slice(0, 5).join(', ')}`] : []), ...(bad.length ? [`over-claims: ${bad.join(', ')}`] : [])];
        if (i < 80) job.lane(i, { status: 'retried', detail: feedback[0] });
        if (attempt === 2) result = undefined;
      }
      if (!result || !result.cited.size) {
        job.ctx.store.append(reg(job, 'gaps'), { id: `gap-${shortId(hashValue(p.pageId)).slice(0, 10)}`, kind: 'draft_rejected', ref: p.pageId, title: p.title, detail: `The draft failed the citation check twice (${feedback?.join('; ')}).` } satisfies Gap);
        job.ctx.store.append(reg(job, 'drafts'), { pageId: p.pageId, revision: null });
        if (i < 80) job.lane(i, { status: 'failed', detail: 'rejected by the citation check' });
        return;
      }
      const disputed = input.claims.some((c) => c.disputed && result!.cited.has(c.id));
      const srcLabels = [...new Set(p.sectionRefs.map((r) => sources.get(refMap.get(r)!.sourceId) ?? 'source'))];
      const front = ['---', `id: ${p.pageId}`, `title: ${JSON.stringify(p.title)}`, `module: ${JSON.stringify(p.module)}`, `kind: ${p.kind}`, ...(p.client ? [`client: ${JSON.stringify(p.client)}`] : []), `wave: ${job.run.id}`, 'status: unreviewed', `evidence: ${job.kb.platform === 'other' ? 'documentation-only' : 'documentation'}`, `sources: ${JSON.stringify(srcLabels)}`, '---', ''].join('\n');
      const banner = `> **Draft — built from ${srcLabels.length} source(s) and checked by code; not yet reviewed by a person.**${disputed ? ' Some statements are disputed between sources (marked "sources disagree").' : ''}\n\n${p.client ? `> **Note:** applies to **${p.client}** only. This is that client's customisation, not standard product behaviour.\n\n` : ''}${p.kind === 'feature' ? `> **Note:** built from implementation work in Jira. Statements from work that is not done yet are marked planned.\n\n` : ''}`;
      const body = result.markdown.trim();
      const md = `${front}${body.startsWith('# ') ? body.replace(/\n/, `\n\n${banner}`) : `# ${p.title}\n\n${banner}${body}`}\n\n${footnotes(result.cited, claims, refMap, (id) => sources.get(id) ?? id)}\n`;
      const rev = shortId(hashBytes(md));
      const pagePath = job.k('pages', p.pageId);
      job.ctx.store.writeOnce(`${pagePath}/revisions/${rev}.md`, md);
      const rec = job.ctx.store.readJson<PageRecord>(`${pagePath}/page.json`, { id: p.pageId, module: p.module, title: p.title, kind: p.kind, revisions: [] });
      if (!rec.revisions.some((x) => x.id === rev)) rec.revisions.push({ id: rev, wave: job.run.id, at: new Date().toISOString(), status: 'candidate', claims: result.cited.size });
      Object.assign(rec, { title: p.title, module: p.module, kind: p.kind, client: p.client });
      job.ctx.store.writeJson(`${pagePath}/page.json`, rec);
      job.ctx.store.append(reg(job, 'drafts'), { pageId: p.pageId, revision: rev, removed: result.removed.length, cited: result.cited.size });
      if (i < 80) job.lane(i, { status: 'done', detail: `${result.cited.size} claim(s) cited${result.removed.length ? `, ${result.removed.length} line(s) removed` : ''}` });
    });
    for (const g of gaps) job.ctx.store.append(reg(job, 'gaps'), g);
    const d = job.ctx.store.lines<{ revision: string | null }>(reg(job, 'drafts'));
    return { summary: `${d.filter((x) => x.revision).length} page(s) drafted, ${d.filter((x) => !x.revision).length} rejected; ${gaps.length} section gap(s)`, counts: { pages: d.filter((x) => x.revision).length, rejected: d.filter((x) => !x.revision).length, gaps: gaps.length } };
  },
};

// ---------------------------------------------------------------- 1I gate + publish

const gateStep: StepDef = {
  id: '1I',
  stage: 1,
  title: 'Gate and publish',
  about: 'Code re-checks everything (manifest, capture, security, quotes, citations, wording, coverage). Only a passing gate publishes the pages; the stage marker is written last.',
  async run(job): Promise<{ summary: string; counts?: Record<string, number> }> {
    const S = job.ctx.store;
    const checks: Check[] = [];
    const add = (c: Check) => checks.push(c);
    // 1. Manifest unchanged.
    const man = S.readJson<any>(job.w('manifest.json'));
    add({ id: 'manifest', label: 'Wave manifest unchanged since lock', ok: selfHash(man) === man.hash && man.hash === job.run.manifestHash, severity: 'fail', detail: 'The manifest hash must match the one recorded at 1A.' });
    // 2. Capture completeness.
    const cands = S.lines<Candidate>(reg(job, 'candidates'));
    const tri = S.lines<Triage>(reg(job, 'triage'));
    const caps = new Set(S.lines<Capture>(reg(job, 'captures')).map((c) => c.candidateId));
    const gaps = S.lines<Gap>(reg(job, 'gaps'));
    const missing = tri.filter((t) => t.capture_eligibility === 'capture' && !caps.has(t.candidateId) && !gaps.some((g) => g.ref === t.candidateId));
    add({ id: 'triage', label: 'Every discovered document was triaged', ok: tri.length === cands.length, severity: 'fail', detail: `${tri.length} of ${cands.length}` });
    add({ id: 'capture', label: 'Every document to capture was captured or named as a gap', ok: !missing.length, severity: 'fail', detail: `${missing.length} missing`, items: missing.map((m) => m.candidateId) });
    // 3. Security.
    const quarantine = S.lines<any>(reg(job, 'quarantine'));
    add({ id: 'quarantine', label: 'Quarantine receipts hold no source text', ok: quarantine.every((q) => !('text' in q) && /^[0-9a-f]{64}$/.test(q.hash)), severity: 'fail', detail: `${quarantine.length} receipt(s)` });
    // 4. Claims and support.
    const claims = new Map(S.lines<Claim>(reg(job, 'claims')).map((c) => [c.id, c]));
    const support = new Map(S.lines<Support>(reg(job, 'claim_support')).map((s) => [s.claimId, s]));
    const refs = new Map(S.lines<SectionRef>(reg(job, 'sections')).map((r) => [r.ref, r]));
    const drafts = S.lines<{ pageId: string; revision: string | null }>(reg(job, 'drafts')).filter((d) => d.revision);
    const badQuotes: string[] = [];
    const badCites: string[] = [];
    const wording: string[] = [];
    const secretPages: string[] = [];
    const pageHashes: Record<string, string> = {};
    for (const d of drafts) {
      const md = S.readText(job.k('pages', d.pageId, 'revisions', `${d.revision}.md`));
      pageHashes[d.pageId] = hashBytes(md);
      const body = md.replace(/^---[\s\S]*?---\n/, '');
      const ids = [...new Set([...body.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((m) => m[1]))];
      const usable = new Set(ids.filter((id) => claims.has(id) && support.get(id)?.status !== 'unsupported'));
      const re = enforceCitations(body.replace(/\n\[\^[^\]]+\]:.*$/gm, ''), usable);
      if (re.removed.length || ids.some((id) => !usable.has(id))) badCites.push(`${d.pageId}: ${re.removed.length} uncited line(s), ${ids.filter((id) => !usable.has(id)).length} invalid marker(s)`);
      for (const id of usable) {
        const c = claims.get(id)!;
        const r = refs.get(c.sectionRef);
        if (!r || !quoteFound(c.quote, sectionBody(job, r))) badQuotes.push(`${d.pageId}: ${id}`);
      }
      const oc = overclaims(body.replace(/\n\[\^[^\]]+\]:.*$/gm, ''));
      if (oc.length) wording.push(`${d.pageId}: ${oc.join(', ')}`);
      if (redact(body) !== body) secretPages.push(d.pageId);
    }
    add({ id: 'secrets', label: 'No secrets in any page', ok: !secretPages.length, severity: 'fail', detail: `${secretPages.length} page(s)`, items: secretPages });
    add({ id: 'quotes', label: 'Every cited claim\'s quote is found word for word in its source', ok: !badQuotes.length, severity: 'fail', detail: `${badQuotes.length} problem(s)`, items: badQuotes.slice(0, 50) });
    add({ id: 'citations', label: 'Every line of every page cites a usable claim', ok: !badCites.length, severity: 'fail', detail: `${badCites.length} page(s) with problems`, items: badCites.slice(0, 50) });
    add({ id: 'wording', label: 'No over-claims ("production ready", "100%", "complete" …)', ok: !wording.length, severity: 'fail', detail: `${wording.length} page(s)`, items: wording });
    // 5. Coverage.
    const coverage = S.lines<{ ref: string; how: string; mappedTo: string; title: string }>(reg(job, 'coverage'));
    const admitted = new Set(S.readJson<{ admitted: string[] }>(job.w('views', 'analysis.json')).admitted);
    const admittedRefs = [...refs.values()].filter((r) => admitted.has(r.normalizationId));
    const covered = new Set(coverage.map((c) => c.ref));
    const unmapped = admittedRefs.filter((r) => !covered.has(r.ref));
    add({ id: 'coverage', label: 'Every section of every source is on a page, is structure, or is a named gap', ok: !unmapped.length, severity: 'fail', detail: `${admittedRefs.length - unmapped.length} of ${admittedRefs.length} sections mapped`, items: unmapped.map((r) => `${r.docTitle} › ${r.trail.join(' › ')}`).slice(0, 50) });
    const sectionGaps = gaps.filter((g) => ['no_claims', 'thin_section', 'draft_rejected'].includes(g.kind));
    add({ id: 'gaps', label: 'No section gaps', ok: !sectionGaps.length, severity: 'gap', detail: `${sectionGaps.length} named gap(s) — listed on the Gaps tab`, items: sectionGaps.map((g) => g.title).slice(0, 50) });
    const sourceGaps = gaps.filter((g) => ['unreachable', 'low_quality_source'].includes(g.kind));
    add({ id: 'sources', label: 'Every source was reachable and readable', ok: !sourceGaps.length, severity: 'gap', detail: `${sourceGaps.length} problem(s)`, items: sourceGaps.map((g) => `${g.title}: ${g.detail}`).slice(0, 50) });
    const open = S.lines<Contradiction>(reg(job, 'contradictions')).filter((x) => x.status === 'open');
    add({ id: 'contradictions', label: 'No open contradictions between sources', ok: !open.length, severity: 'gap', detail: `${open.length} open — decide them in the Review inbox; pages mark them meanwhile` });
    add({ id: 'pages', label: 'At least one page was produced', ok: drafts.length > 0, severity: 'fail', detail: `${drafts.length} page(s)` });

    // Evidence snapshot (self-hash excluded).
    const snapshot: Record<string, unknown> = {
      wave: job.run.id,
      manifestHash: man.hash,
      captures: S.lines<Capture>(reg(job, 'captures')).map((c) => [c.captureId, c.rawHash]),
      claimsHash: hashValue([...claims.values()]),
      supportHash: hashValue([...support.values()]),
      pages: pageHashes,
      validator: VALIDATOR,
    };
    snapshot.hash = hashValue(snapshot);
    S.writeJson(job.w('evidence_snapshot.json'), snapshot);
    const g = gate(1, checks, snapshot.hash as string);
    S.writeJson(job.w('gates', 'stage1.json'), g);
    job.run.gates['1'] = g.verdict;
    if (g.verdict !== 'PASS' && g.verdict !== 'PASS_WITH_GAPS') return { summary: `Gate ${g.verdict}: nothing published`, counts: { failed: checks.filter((c) => !c.ok && c.severity === 'fail').length } };

    // Publish: page pointers first, then receipt, exit, attestation, and the stage marker LAST.
    for (const d of drafts) {
      const p = S.readJson<PageRecord>(job.k('pages', d.pageId, 'page.json'));
      for (const r of p.revisions) {
        if (r.id === d.revision) r.status = 'published';
        else if (r.status === 'published') r.status = 'superseded';
      }
      p.activeRevision = d.revision!;
      p.activeWave = job.run.id;
      S.writeJson(job.k('pages', d.pageId, 'page.json'), p);
    }
    S.writeJson(job.w('publication', 'receipt.json'), { wave: job.run.id, pages: drafts.map((d) => ({ pageId: d.pageId, revision: d.revision })), at: new Date().toISOString() });
    const exit: Record<string, unknown> = { stage: 1, wave: job.run.id, verdict: g.verdict, snapshotHash: snapshot.hash, gateHash: hashValue(g), counts: { pages: drafts.length, claims: claims.size, gaps: gaps.length, openContradictions: open.length } };
    exit.hash = hashValue(exit);
    S.writeJson(job.w('exit', 'stage1.json'), exit);
    const att: Record<string, unknown> = { validator: VALIDATOR, exitHash: exit.hash, at: new Date().toISOString() };
    att.hash = hashValue(att);
    S.writeJson(job.w('exit', 'stage1_attestation.json'), att);
    if (selfHash(S.readJson(job.w('exit', 'stage1.json'))) !== exit.hash) throw new Error('Stage 1 exit failed re-verification.');
    S.writeJson(job.k('active', 'stage1.json'), { wave: job.run.id, verdict: g.verdict, exitHash: exit.hash, attestationHash: att.hash, at: att.at });
    return { summary: `Gate ${g.verdict}: ${drafts.length} page(s) published`, counts: { published: drafts.length } };
  },
};

export const STAGE1_STEPS: StepDef[] = [lock, discover, triage, capture, normalizeStep, admit, claimsStep, pagesStep, gateStep];
