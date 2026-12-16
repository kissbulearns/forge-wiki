import { slugify, squash } from '../ingest/sections';
import { hashValue } from '../util/hash';
import { mapLimit } from '../util/misc';
import { gate, VALIDATOR } from './gates';
import type { Job, StepDef } from './run';
import type { PageRecord } from './stage1';
import type { Check, Claim, Contradiction, Edge, Gap, GraphNode, Support } from './types';

/**
 * Stage 2 — Graph. Compiles the published pages into one typed graph that is the authority for links.
 *
 *   2A inventory → 2B edges (structure, claims, sub-agent links) → 2C resolve + hubs → 2D gate + activate
 *
 * Markdown links are a projection of the graph (module hubs, "Related" on each page), never the other way
 * round. The graph becomes active only after the gate passes; its marker is written last.
 */

const g = (job: Job, ...p: string[]) => job.k('graph', job.run.id, ...p);
const EDGE_TYPES = new Set(['parent', 'uses', 'configures', 'depends_on', 'see_also', 'contradicts', 'mentions']);

interface InvPage {
  id: string;
  title: string;
  module: string;
  kind: string;
  revision: string;
  wave: string;
  claims: string[];
  parent?: string;
}

function activePages(job: Job): InvPage[] {
  const S = job.ctx.store;
  return S.list(job.k('pages'))
    .map((id) => S.readJson<PageRecord>(job.k('pages', id, 'page.json')))
    .filter((p) => p.activeRevision)
    .map((p) => {
      const md = S.readText(job.k('pages', p.id, 'revisions', `${p.activeRevision}.md`));
      return { id: p.id, title: p.title, module: p.module, kind: p.kind, revision: p.activeRevision!, wave: p.activeWave!, claims: [...new Set([...md.matchAll(/\[\^([A-Za-z0-9_-]+)\]:/g)].map((m) => m[1]))] };
    });
}

const inventory: StepDef = {
  id: '2A',
  stage: 2,
  title: 'Inventory',
  about: 'Lists every published page of the knowledge base (this wave and earlier ones) that the graph will connect.',
  async run(job) {
    const pages = activePages(job);
    job.ctx.store.writeLines(g(job, 'inventory.jsonl'), pages);
    return { summary: `${pages.length} published page(s) in ${new Set(pages.map((p) => p.module)).size} module(s)`, counts: { pages: pages.length } };
  },
};

const edgesStep: StepDef = {
  id: '2B',
  stage: 2,
  title: 'Edges',
  about: 'Connects pages: structure from the source tables of contents, shared objects and fields from the claims, and typed links proposed by sub-agents (uses, configures, depends on, see also).',
  async run(job) {
    const S = job.ctx.store;
    const pages = S.lines<InvPage>(g(job, 'inventory.jsonl'));
    const ids = new Set(pages.map((p) => p.id));
    const edges: Edge[] = [];
    const unresolved: { from: string; target: string; type: string; reason: string }[] = [];
    // Claims of every wave that published a page (claims live in their wave's register).
    const claimsByWave = new Map<string, Map<string, Claim>>();
    const claimsOf = (wave: string) => {
      if (!claimsByWave.has(wave)) claimsByWave.set(wave, new Map(S.lines<Claim>(job.k('waves', wave, 'registers', 'claims.jsonl')).map((c) => [c.id, c])));
      return claimsByWave.get(wave)!;
    };
    // Structure: parent pages from the page plans of the waves that produced them.
    for (const wave of new Set(pages.map((p) => p.wave)))
      for (const pl of S.lines<{ pageId: string; parentPageId?: string }>(job.k('waves', wave, 'registers', 'page_plan.jsonl')))
        if (pl.parentPageId && ids.has(pl.pageId) && ids.has(pl.parentPageId)) edges.push({ from: pl.parentPageId, to: pl.pageId, type: 'parent', origin: 'structure' });
    const hasParent = new Set(edges.map((e) => e.to));
    for (const p of pages) if (!hasParent.has(p.id)) edges.push({ from: `module:${slugify(p.module)}`, to: p.id, type: 'parent', origin: 'structure' });

    // Entities from claims (aliases: same name ignoring case and spacing).
    const entities = new Map<string, { label: string; kind: string; pages: Set<string>; module: string }>();
    for (const p of pages)
      for (const cid of p.claims) {
        const c = claimsOf(p.wave).get(cid);
        for (const e of c?.entities ?? []) {
          const key = `entity:${squash(e.name).replace(/\s+/g, '_')}`;
          const ent = entities.get(key) ?? { label: e.name, kind: e.kind, pages: new Set(), module: p.module };
          ent.pages.add(p.id);
          entities.set(key, ent);
        }
      }
    for (const [key, ent] of entities) for (const pid of ent.pages) edges.push({ from: pid, to: key, type: 'mentions', origin: 'claims' });

    // Contradictions between pages.
    for (const wave of new Set(pages.map((p) => p.wave)))
      for (const x of S.lines<Contradiction>(job.k('waves', wave, 'registers', 'contradictions.jsonl')).filter((c) => c.status === 'open')) {
        const pa = pages.find((p) => p.claims.includes(x.a));
        const pb = pages.find((p) => p.claims.includes(x.b));
        if (pa && pb && pa.id !== pb.id) edges.push({ from: pa.id, to: pb.id, type: 'contradicts', reason: x.explanation, origin: 'claims' });
      }

    // Model links (sub-agents), catalog limited to the same product.
    const catalog = pages.map((p) => ({ id: p.id, title: `${p.title} (${p.module})` }));
    job.lanes(pages.slice(0, 80).map((p) => ({ name: p.title, status: 'waiting' })));
    await mapLimit(pages, job.ctx.cfg.llm.parallel, async (p, i) => {
      job.checkPause();
      if (i < 80) job.lane(i, { status: 'working' });
      const md = S.readText(job.k('pages', p.id, 'revisions', `${p.revision}.md`)).replace(/^---[\s\S]*?---\n/, '').replace(/\n\[\^[^\]]+\]:.*$/gm, '');
      const links = await job.brain.relations({ id: p.id, title: p.title, summary: md.slice(0, 3000) }, catalog.length > 300 ? catalog.filter((c) => pages.find((x) => x.id === c.id)!.module === p.module) : catalog);
      let ok = 0;
      for (const l of links.slice(0, 8)) {
        const type = EDGE_TYPES.has(l.type) && !['parent', 'mentions', 'contradicts'].includes(l.type) ? (l.type as Edge['type']) : 'see_also';
        if (l.target === p.id) continue;
        if (!ids.has(l.target)) {
          unresolved.push({ from: p.id, target: String(l.target).slice(0, 120), type, reason: String(l.reason ?? '').slice(0, 200) });
          continue;
        }
        if (edges.some((e) => e.from === p.id && e.to === l.target && e.type === type)) continue;
        edges.push({ from: p.id, to: l.target, type, reason: String(l.reason ?? '').slice(0, 200), origin: 'model' });
        ok++;
      }
      if (i < 80) job.lane(i, { status: 'done', detail: `${ok} link(s)` });
    });
    S.writeLines(g(job, 'edges.jsonl'), edges);
    S.writeLines(g(job, 'unresolved.jsonl'), unresolved);
    S.writeJson(g(job, 'entities.json'), [...entities].map(([id, e]) => ({ id, label: e.label, kind: e.kind, module: e.module, pages: [...e.pages] })));
    return { summary: `${edges.length} edge(s), ${entities.size} object(s)/term(s), ${unresolved.length} unresolved link(s)`, counts: { edges: edges.length, entities: entities.size, unresolved: unresolved.length } };
  },
};

const hubs: StepDef = {
  id: '2C',
  stage: 2,
  title: 'Graph and hubs',
  about: 'Builds the graph (modules, pages, objects, gaps) and one hub page per module listing every page under its parent: the front door for reading the wiki.',
  async run(job) {
    const S = job.ctx.store;
    const pages = S.lines<InvPage>(g(job, 'inventory.jsonl'));
    const edges = S.lines<Edge>(g(job, 'edges.jsonl'));
    const entities = S.readJson<{ id: string; label: string; kind: string; module: string; pages: string[] }[]>(g(job, 'entities.json'));
    const modules = [...new Set(pages.map((p) => p.module))].sort();
    const disputed = new Set<string>();
    for (const p of pages) {
      const sup = new Map(S.lines<Support>(job.k('waves', p.wave, 'registers', 'claim_support.jsonl')).map((s) => [s.claimId, s]));
      if (p.claims.some((c) => sup.get(c)?.condition === 'sources disagree')) disputed.add(p.id);
    }
    const nodes: GraphNode[] = [
      ...modules.map((m) => ({ id: `module:${slugify(m)}`, kind: 'module' as const, label: m, module: m, weight: pages.filter((p) => p.module === m).length, evidence: 'documented' as const })),
      ...pages.map((p) => ({ id: p.id, kind: 'page' as const, label: p.title, module: p.module, weight: p.claims.length, evidence: disputed.has(p.id) ? ('contradiction' as const) : ('documented' as const), pageKind: p.kind })),
      ...entities.filter((e) => e.pages.length > 1 || entities.length < 150).map((e) => ({ id: e.id, kind: 'entity' as const, label: e.label, module: e.module, entityKind: e.kind, weight: e.pages.length, evidence: 'documented' as const })),
    ];
    // Gaps of the latest wave become nodes on their module.
    const gapWave = job.run.stages.includes(1) ? job.run.id : (pages[0]?.wave ?? job.run.id);
    const gaps = S.lines<Gap>(job.k('waves', gapWave, 'registers', 'gaps.jsonl'));
    const secModule = new Map(S.lines<{ ref: string; normalizationId: string; module: string }>(job.k('waves', gapWave, 'registers', 'sections.jsonl')).flatMap((r) => [[r.ref, r.module] as const, [r.normalizationId, r.module] as const]));
    const gapEdges: Edge[] = [];
    for (const gp of gaps.filter((x) => ['no_claims', 'thin_section', 'draft_rejected', 'low_quality_source'].includes(x.kind)).slice(0, 120)) {
      const mod = secModule.get(gp.ref) ?? modules.find((m) => gp.ref.startsWith(`${slugify(m)}--`)) ?? modules[0];
      if (!mod) continue;
      nodes.push({ id: `gap:${gp.id}`, kind: 'gap', label: gp.title.split(' › ').slice(-1)[0], module: mod, weight: 1, evidence: 'gap' });
      gapEdges.push({ from: `module:${slugify(mod)}`, to: `gap:${gp.id}`, type: 'mentions', reason: gp.detail, origin: 'structure' });
    }
    const nodeIds = new Set(nodes.map((n) => n.id));
    const allEdges = [...edges, ...gapEdges].filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
    const graph = { wave: job.run.id, nodes, edges: allEdges, builtAt: new Date().toISOString() };
    S.writeJson(g(job, 'graph.json'), { ...graph, hash: hashValue(graph) });
    // Hubs: projection of the parent edges.
    for (const m of modules) {
      const mid = `module:${slugify(m)}`;
      const kids = (from: string): string[] => allEdges.filter((e) => e.type === 'parent' && e.from === from).map((e) => e.to);
      const lines = [`# ${m} — hub`, '', `> Open this hub first, then only the pages you need. ${pages.filter((p) => p.module === m).length} page(s).`, ''];
      const walk = (id: string, depth: number) => {
        for (const k of kids(id).sort((a, b) => (pages.find((p) => p.id === a)?.title ?? '').localeCompare(pages.find((p) => p.id === b)?.title ?? ''))) {
          const p = pages.find((x) => x.id === k);
          if (!p) continue;
          lines.push(`${'  '.repeat(depth)}- [${p.title}](page:${p.id})${p.kind !== 'concept' ? ` _(${p.kind})_` : ''}`);
          walk(k, depth + 1);
        }
      };
      walk(mid, 0);
      const mgaps = nodes.filter((n) => n.kind === 'gap' && n.module === m);
      if (mgaps.length) lines.push('', '## Known gaps', '', ...mgaps.map((n) => `- ${n.label}`));
      S.write(g(job, 'hubs', `${slugify(m)}.md`), lines.join('\n') + '\n');
    }
    return { summary: `${nodes.length} node(s), ${allEdges.length} edge(s), ${modules.length} hub(s)`, counts: { nodes: nodes.length, edges: allEdges.length, hubs: modules.length } };
  },
};

const gate2: StepDef = {
  id: '2D',
  stage: 2,
  title: 'Gate and activate',
  about: 'Code checks the graph: no dead links, every page reachable from its module hub, only valid link types, no links to unpublished pages. Only then does it become the active graph.',
  async run(job) {
    const S = job.ctx.store;
    const graph = S.readJson<{ nodes: GraphNode[]; edges: Edge[]; hash: string }>(g(job, 'graph.json'));
    const ids = new Set(graph.nodes.map((n) => n.id));
    const published = new Set(activePages(job).map((p) => p.id));
    const checks: Check[] = [];
    const dead = graph.edges.filter((e) => !ids.has(e.from) || !ids.has(e.to));
    checks.push({ id: 'dead', label: 'No dead links (every edge ends on a node)', ok: !dead.length, severity: 'fail', detail: `${dead.length} dead`, items: dead.map((e) => `${e.from} → ${e.to}`).slice(0, 50) });
    const badType = graph.edges.filter((e) => !EDGE_TYPES.has(e.type));
    checks.push({ id: 'types', label: 'Only known link types', ok: !badType.length, severity: 'fail', detail: `${badType.length} unknown` });
    const unpub = graph.nodes.filter((n) => n.kind === 'page' && !published.has(n.id));
    checks.push({ id: 'published', label: 'No link into an unpublished page', ok: !unpub.length, severity: 'fail', detail: `${unpub.length} page node(s) not published`, items: unpub.map((n) => n.id) });
    // Reachability from module hubs over parent edges.
    const reach = new Set<string>();
    let frontier = graph.nodes.filter((n) => n.kind === 'module').map((n) => n.id);
    while (frontier.length) {
      const next: string[] = [];
      for (const f of frontier) {
        if (reach.has(f)) continue;
        reach.add(f);
        for (const e of graph.edges) if (e.type === 'parent' && e.from === f) next.push(e.to);
      }
      frontier = next;
    }
    const orphans = graph.nodes.filter((n) => n.kind === 'page' && !reach.has(n.id));
    checks.push({ id: 'reachable', label: 'Every page is reachable from its module hub', ok: !orphans.length, severity: 'fail', detail: `${orphans.length} orphan(s)`, items: orphans.map((n) => n.label) });
    const hubLinks = S.list(g(job, 'hubs')).flatMap((f) => [...S.readText(g(job, 'hubs', f)).matchAll(/\(page:([^)]+)\)/g)].map((m) => m[1]));
    const badHub = hubLinks.filter((l) => !published.has(l));
    checks.push({ id: 'hubs', label: 'Every hub link resolves to a published page', ok: !badHub.length, severity: 'fail', detail: `${hubLinks.length} link(s), ${badHub.length} broken` });
    const unresolved = S.lines(g(job, 'unresolved.jsonl'));
    checks.push({ id: 'unresolved', label: 'Every proposed link resolved to a page', ok: !unresolved.length, severity: 'gap', detail: `${unresolved.length} proposed link(s) pointed at pages that do not exist and were dropped` });
    const integrity = hashValue({ wave: (graph as any).wave, nodes: graph.nodes, edges: graph.edges, builtAt: (graph as any).builtAt }) === graph.hash;
    checks.push({ id: 'hash', label: 'Graph unchanged since it was built', ok: integrity, severity: 'fail', detail: graph.hash.slice(0, 16) });
    const result = gate(2, checks, graph.hash);
    S.writeJson(g(job, 'gate.json'), result);
    S.writeJson(job.w('gates', 'stage2.json'), result);
    job.run.gates['2'] = result.verdict;
    if (result.verdict !== 'PASS' && result.verdict !== 'PASS_WITH_GAPS') return { summary: `Gate ${result.verdict}: graph not activated` };
    const exit: Record<string, unknown> = { stage: 2, wave: job.run.id, verdict: result.verdict, graphHash: graph.hash, gateHash: hashValue(result) };
    exit.hash = hashValue(exit);
    S.writeJson(job.w('exit', 'stage2.json'), exit);
    const att: Record<string, unknown> = { validator: VALIDATOR, exitHash: exit.hash, at: new Date().toISOString() };
    att.hash = hashValue(att);
    S.writeJson(job.w('exit', 'stage2_attestation.json'), att);
    S.writeJson(job.k('active', 'stage2.json'), { wave: job.run.id, verdict: result.verdict, graphHash: graph.hash, exitHash: exit.hash, attestationHash: att.hash, at: att.at });
    return { summary: `Gate ${result.verdict}: graph active (${graph.nodes.length} nodes)` };
  },
};

export const STAGE2_STEPS: StepDef[] = [inventory, edgesStep, hubs, gate2];
