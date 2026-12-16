import { addReleaseNote, pendingNotes } from '../ingest/notes';
import { ask, giveFeedback, listAsks } from '../ask/agent';
import { createUser, listUsers, login, logout, roleAtLeast, sessionUser, updateUser, type Role } from '../auth';
import { changesMarkdown, listVersions, packFiles, promote, readPack, type Changes } from '../pack/build';
import * as pack from '../pack/query';
import { writeZip } from '../util/zip';
import type { Ctx } from '../context';
import { parseSchemaFile } from '../grounding/schema';
import { testSalesforce } from '../grounding/salesforce';
import type { KbGrounding } from '../grounding/types';
import { testConnection } from '../ingest/atlassian';
import { deleteConnection, getConnection, listConnections, saveConnection } from '../ingest/connections';
import { addSource, createKb, getKb, kbPath, listKbs, listSources, retireSource, saveKb } from '../kb';
import { usage } from '../llm/gateway';
import { routeFor } from '../pipeline/stage5';
import { getRun, listRuns, pauseRun, resume, runPath, startRun, STEPS } from '../pipeline/run';
import type { PageRecord } from '../pipeline/stage1';
import type { Claim, Contradiction, Gap, Gate, Support } from '../pipeline/types';
import { HttpError, sha256 } from '../util/misc';
import type { Router } from './http';

/**
 * JSON API. No route returns a secret: connections are returned through their public view (hasToken only).
 */
export function routes(r: Router, ctx: Ctx): void {
  const S = ctx.store;

  // ---------------------------------------------------------------- session
  r.add(
    'POST',
    '/api/login',
    (q) => {
      const out = login(ctx, q.body.username, q.body.password, q.ip);
      if (out.error) throw new HttpError(401, out.error);
      q.res.setHeader('Set-Cookie', r.cookie(out.token!, ctx.cfg.server.sessionMinutes));
      return { user: out.user, csrf: out.csrf };
    },
    { public: true },
  );
  r.add('POST', '/api/logout', (q) => {
    logout(q.token);
    q.res.setHeader('Set-Cookie', r.cookie(null, 0));
    return { ok: true };
  });
  r.add('GET', '/api/me', (q) => ({ user: q.user, csrf: q.csrf, provider: ctx.cfg.llm.provider }));
  r.add('POST', '/api/me/password', (q) => {
    if (!login(ctx, q.user.username, q.body.current, q.ip).user) throw new HttpError(400, 'The current password is not right.');
    updateUser(ctx, q.user.username, { password: q.body.password, mustChange: false });
    return { ok: true };
  });

  // ---------------------------------------------------------------- users (admin)
  r.add('GET', '/api/users', () => listUsers(ctx), { role: 'admin' });
  r.add('POST', '/api/users', (q) => {
    const pw = `Fw-${Math.random().toString(36).slice(2, 8)}${Math.floor(Math.random() * 90 + 10)}${Math.random().toString(36).slice(2, 6)}`;
    const u = createUser(ctx, { username: q.body.username, displayName: q.body.displayName, password: pw, role: q.body.role as Role });
    return { user: u, oneTimePassword: pw };
  }, { role: 'admin' });
  r.add('POST', '/api/users/:name', (q) => {
    if (q.params[0] === q.user.username && (q.body.disabled || (q.body.role && q.body.role !== 'admin'))) throw new HttpError(400, 'You cannot disable or demote yourself.');
    updateUser(ctx, q.params[0], { role: q.body.role, disabled: q.body.disabled });
    return { ok: true };
  }, { role: 'admin' });

  // ---------------------------------------------------------------- connections (admin)
  r.add('GET', '/api/connections', () => listConnections(ctx), { role: 'editor' });
  r.add('POST', '/api/connections', (q) => saveConnection(ctx, q.body, q.user.username), { role: 'admin' });
  r.add('POST', '/api/connections/:id/test', async (q) => {
    const c = getConnection(ctx, q.params[0]);
    if (!c) throw new HttpError(404, 'No such connection.');
    return c.kind === 'salesforce' ? testSalesforce(ctx, q.params[0]) : testConnection(ctx, q.params[0]);
  }, { role: 'editor' });
  r.add('DELETE', '/api/connections/:id', (q) => {
    deleteConnection(ctx, q.params[0]);
    return { ok: true };
  }, { role: 'admin' });

  // ---------------------------------------------------------------- knowledge bases
  const summary = (id: string) => {
    const kb = getKb(ctx, id);
    const runs = listRuns(ctx, id);
    const s1 = S.readJson<any>(kbPath(id, 'active', 'stage1.json'), null);
    const s2 = S.readJson<any>(kbPath(id, 'active', 'stage2.json'), null);
    const s3 = S.readJson<any>(kbPath(id, 'active', 'stage3.json'), null);
    const s4 = S.readJson<any>(kbPath(id, 'active', 'stage4.json'), null);
    const s5 = S.readJson<any>(kbPath(id, 'active', 'stage5.json'), null);
    const pages = S.list(kbPath(id, 'pages')).length;
    return { ...kb, pendingNotes: pendingNotes(ctx, id, runs[0]?.createdAt ?? null).length, sources: listSources(ctx, id).filter((s) => !s.retired).length, pages, lastRun: runs[0] ? { id: runs[0].id, status: runs[0].status, createdAt: runs[0].createdAt, gates: runs[0].gates } : null, stages: { 1: s1?.verdict ?? null, 2: s2?.verdict ?? null, 3: s3?.verdict ?? null, 4: s4?.verdict ?? null, 5: s5?.verdict ?? null }, live: s4?.live ?? null, expert: s5 ? { badge: s5.badge, score: s5.score } : null, usage: usage(ctx, id) };
  };
  r.add('GET', '/api/kbs', () => listKbs(ctx).map((k) => summary(k.id)));
  r.add('POST', '/api/kbs', (q) => createKb(ctx, q.body, q.user.username), { role: 'editor' });
  r.add('GET', '/api/kbs/:kb', (q) => ({ ...summary(q.params[0]), sourceList: listSources(ctx, q.params[0]), runs: listRuns(ctx, q.params[0]).slice(0, 30) }));
  r.add('POST', '/api/kbs/:kb/sources', (q) => {
    const kb = getKb(ctx, q.params[0]);
    const b = q.body ?? {};
    const file = b.kind === 'file' ? { name: String(b.fileName ?? 'upload'), mime: String(b.mime ?? ''), bytes: Buffer.from(String(b.contentBase64 ?? ''), 'base64') } : undefined;
    if ((b.kind === 'confluence' || b.kind === 'jira') && getConnection(ctx, b.connectionId)?.kind === 'salesforce') throw new HttpError(400, 'That is a Salesforce connection: choose a Confluence/Jira one.');
    if ((b.kind === 'confluence' || b.kind === 'jira') && !getConnection(ctx, b.connectionId)) throw new HttpError(400, 'Choose a saved connection (an administrator adds them under Connections).');
    return addSource(ctx, kb, b, q.user.username, file);
  }, { role: 'editor' });
  r.add('POST', '/api/kbs/:kb/sources/:id/retire', (q) => {
    retireSource(ctx, q.params[0], q.params[1], q.body.retired !== false);
    return { ok: true };
  }, { role: 'editor' });

  // ---------------------------------------------------------------- runs
  r.add('GET', '/api/steps', () => STEPS.map((s) => ({ id: s.id, stage: s.stage, title: s.title, about: s.about })));
  r.add('POST', '/api/kbs/:kb/runs', (q) => startRun(ctx, q.params[0], q.user.username, Array.isArray(q.body.stages) ? q.body.stages.map(Number) : [1, 2, 3, 4, 5]), { role: 'editor' });
  r.add('GET', '/api/kbs/:kb/runs/:run', (q) => {
    const run = getRun(ctx, q.params[0], q.params[1]);
    const events = S.lines<any>(runPath(q.params[0], q.params[1], 'events.jsonl')).slice(-60);
    const gates: Record<string, Gate | null> = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, S.readJson<Gate | null>(runPath(q.params[0], q.params[1], 'gates', `stage${n}.json`), null)]));
    return { run, events, gateDetails: gates, usage: usage(ctx, q.params[0]) };
  });
  r.add('POST', '/api/kbs/:kb/runs/:run/pause', (q) => pauseRun(ctx, q.params[0], q.params[1]), { role: 'editor' });
  r.add('POST', '/api/kbs/:kb/runs/:run/resume', (q) => resume(ctx, q.params[0], q.params[1], q.user.username), { role: 'editor' });
  r.add('GET', '/api/kbs/:kb/runs/:run/register/:name', (q) => {
    const name = q.params[2];
    if (!/^(candidates|triage|captures|sections|admissibility|claims|claim_support|contradictions|page_plan|coverage|gaps|quarantine|drafts)$/.test(name)) throw new HttpError(404, 'No such register.');
    const rows = S.lines<any>(runPath(q.params[0], q.params[1], 'registers', `${name}.jsonl`));
    return { total: rows.length, rows: rows.slice(0, 2000) };
  });

  // ---------------------------------------------------------------- pages
  r.add('GET', '/api/kbs/:kb/pages', (q) => {
    getKb(ctx, q.params[0]);
    return S.list(kbPath(q.params[0], 'pages')).map((id) => {
      const p = S.readJson<PageRecord>(kbPath(q.params[0], 'pages', id, 'page.json'));
      return { id: p.id, title: p.title, module: p.module, kind: p.kind, client: p.client ?? null, activeRevision: p.activeRevision ?? null, revisions: p.revisions.length, claims: p.revisions.find((x) => x.id === p.activeRevision)?.claims ?? 0 };
    });
  });
  r.add('GET', '/api/kbs/:kb/pages/:page', (q) => {
    const [kbId, pageId] = q.params;
    if (!/^[a-z0-9-]+$/.test(pageId) || !S.exists(kbPath(kbId, 'pages', pageId, 'page.json'))) throw new HttpError(404, 'No such page.');
    const p = S.readJson<PageRecord>(kbPath(kbId, 'pages', pageId, 'page.json'));
    const rev = q.url.searchParams.get('rev') ?? p.activeRevision ?? p.revisions[p.revisions.length - 1]?.id;
    if (!rev || !p.revisions.some((x) => x.id === rev)) throw new HttpError(404, 'No such revision.');
    const md = S.readText(kbPath(kbId, 'pages', pageId, 'revisions', `${rev}.md`));
    const wave = p.revisions.find((x) => x.id === rev)!.wave;
    const ids = new Set([...md.matchAll(/\[\^([A-Za-z0-9_-]+)\]:/g)].map((m) => m[1]));
    const claims = S.lines<Claim>(kbPath(kbId, 'waves', wave, 'registers', 'claims.jsonl')).filter((c) => ids.has(c.id));
    const support = new Map(S.lines<Support>(kbPath(kbId, 'waves', wave, 'registers', 'claim_support.jsonl')).map((s) => [s.claimId, s]));
    const sections = new Map(S.lines<any>(kbPath(kbId, 'waves', wave, 'registers', 'sections.jsonl')).map((s) => [s.ref, s]));
    const labels = new Map(listSources(ctx, kbId).map((s) => [s.id, s.label]));
    const graph = S.readJson<any>(kbPath(kbId, 'graph', 'active.json'), null) ?? activeGraph(kbId);
    const seen = new Set<string>();
    const related = graph ? graph.edges.filter((e: any) => (e.from === pageId || e.to === pageId) && e.type !== 'mentions').map((e: any) => ({ ...e, other: e.from === pageId ? e.to : e.from, dir: e.from === pageId ? 'out' : 'in', label: graph.nodes.find((n: any) => n.id === (e.from === pageId ? e.to : e.from))?.label })).filter((e: any) => !seen.has(`${e.other}|${e.type}`) && !!seen.add(`${e.other}|${e.type}`)) : [];
    return {
      page: p,
      revision: rev,
      markdown: md,
      claims: claims.map((c) => ({ ...c, support: support.get(c.id), section: sections.get(c.sectionRef) ? { docTitle: sections.get(c.sectionRef).docTitle, trail: sections.get(c.sectionRef).trail.slice(1), sourceId: sections.get(c.sectionRef).sourceId, sourceLabel: labels.get(sections.get(c.sectionRef).sourceId) ?? '' } : null })),
      related,
    };
  });

  // ---------------------------------------------------------------- graph
  function activeGraph(kbId: string): any {
    const a = S.readJson<any>(kbPath(kbId, 'active', 'stage2.json'), null);
    return a ? S.readJson<any>(kbPath(kbId, 'graph', a.wave, 'graph.json'), null) : null;
  }
  r.add('GET', '/api/kbs/:kb/graph', (q) => {
    getKb(ctx, q.params[0]);
    const g = activeGraph(q.params[0]);
    const history = listRuns(ctx, q.params[0])
      .filter((x) => S.exists(kbPath(q.params[0], 'graph', x.id, 'graph.json')))
      .map((x) => ({ wave: x.id, at: x.createdAt, active: g?.wave === x.id }))
      .reverse();
    const wave = q.url.searchParams.get('wave');
    const chosen = wave && /^w-[0-9a-z-]+$/.test(wave) ? S.readJson<any>(kbPath(q.params[0], 'graph', wave, 'graph.json'), null) : g;
    // Overlay the live check: objects and fields the live system confirmed are shown as grounded.
    const a4 = S.readJson<any>(kbPath(q.params[0], 'active', 'stage4.json'), null);
    if (chosen && a4 && chosen === g) {
      const ok = new Set(S.lines<any>(kbPath(q.params[0], 'deep', a4.wave, 'live.jsonl')).filter((f) => f.status === 'evidenced' && (f.kind === 'object' || f.kind === 'field')).map((f) => String(f.subject).split('.').pop()!.toLowerCase()));
      chosen.nodes = chosen.nodes.map((n: any) => (n.kind === 'entity' && ok.has(String(n.label).toLowerCase()) ? { ...n, evidence: 'grounded' } : n));
    }
    return { graph: chosen, history };
  });
  r.add('GET', '/api/kbs/:kb/hubs', (q) => {
    const a = S.readJson<any>(kbPath(q.params[0], 'active', 'stage2.json'), null);
    if (!a) return [];
    return S.list(kbPath(q.params[0], 'graph', a.wave, 'hubs')).map((f) => ({ module: f.replace(/\.md$/, ''), markdown: S.readText(kbPath(q.params[0], 'graph', a.wave, 'hubs', f)) }));
  });

  // ---------------------------------------------------------------- map (stage 3)
  r.add('GET', '/api/kbs/:kb/map', (q) => {
    const kbId = q.params[0];
    getKb(ctx, kbId);
    const a = S.readJson<any>(kbPath(kbId, 'active', 'stage3.json'), null);
    if (!a) return { active: null, playbooks: [], glossaries: [], clients: [] };
    const dir = (d: string) => S.list(kbPath(kbId, 'map', a.wave, d)).map((f) => ({ module: f.replace(/\.md$/, ''), markdown: S.readText(kbPath(kbId, 'map', a.wave, d, f)) }));
    return { active: a, playbooks: dir('playbooks'), glossaries: dir('glossary'), clients: dir('clients'), gaps: S.lines<Gap>(kbPath(kbId, 'map', a.wave, 'gaps.jsonl')) };
  });

  // ---------------------------------------------------------------- deep (stage 4) + live check
  r.add('GET', '/api/kbs/:kb/deep', (q) => {
    const kbId = q.params[0];
    getKb(ctx, kbId);
    const a = S.readJson<any>(kbPath(kbId, 'active', 'stage4.json'), null);
    if (!a) return { active: null };
    const f = (...p: string[]) => kbPath(kbId, 'deep', a.wave, ...p);
    return {
      active: a,
      scope: S.readJson<any>(f('scope.json'), null),
      summary: S.readJson<any>(f('summary.json'), null),
      live: S.readJson<any>(f('live.json'), null),
      facts: S.lines<any>(f('live.jsonl')),
      coverage: S.readJson<any[]>(f('coverage.json'), []),
      deps: S.readJson<any>(f('deps.json'), null),
      negatives: S.lines<any>(f('negatives.jsonl')),
      structure: S.list(f('structure')).map((x) => ({ module: x.replace(/\.md$/, ''), markdown: S.readText(f('structure', x)) })),
      gaps: S.lines<Gap>(f('gaps.jsonl')),
    };
  });
  r.add('POST', '/api/kbs/:kb/grounding', (q) => {
    const kb = getKb(ctx, q.params[0]);
    const b = q.body ?? {};
    let g: KbGrounding;
    if (b.kind === 'salesforce') {
      const c = getConnection(ctx, String(b.connectionId ?? ''));
      if (!c || c.kind !== 'salesforce') throw new HttpError(400, 'Choose a saved Salesforce connection (an administrator adds them under Connections).');
      g = { kind: 'salesforce', connectionId: c.id };
    } else if (b.kind === 'schema') {
      const name = String(b.fileName ?? '').replace(/[^A-Za-z0-9._ -]/g, '_').slice(-120);
      if (!/\.(sql|ddl|json|txt)$/i.test(name)) throw new HttpError(400, 'Upload a .sql/.ddl schema script or a .json object export.');
      const bytes = Buffer.from(String(b.contentBase64 ?? ''), 'base64');
      if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new HttpError(400, 'The schema file is empty or over 20 MB.');
      let snap;
      try {
        snap = parseSchemaFile(name, bytes);
      } catch (e) {
        throw new HttpError(400, `Could not read the schema: ${(e as Error).message}`);
      }
      for (const old of S.list(kbPath(kb.id, 'grounding', 'schema'))) S.remove(kbPath(kb.id, 'grounding', 'schema', old));
      S.write(kbPath(kb.id, 'grounding', 'schema', name), bytes);
      g = { kind: 'schema', fileName: name, sha256: sha256(bytes), uploadedAt: new Date().toISOString() };
      kb.grounding = g;
      saveKb(ctx, kb);
      return { grounding: g, objects: snap.objects.length, automation: snap.automation.length };
    } else g = { kind: 'none' };
    kb.grounding = g;
    saveKb(ctx, kb);
    return { grounding: g };
  }, { role: 'editor' });

  // ---------------------------------------------------------------- expert (stage 5)
  r.add('GET', '/api/kbs/:kb/expert', (q) => {
    const kbId = q.params[0];
    getKb(ctx, kbId);
    // Score history: every wave that reached the trial (active or not).
    const history = listRuns(ctx, kbId)
      .map((x) => ({ wave: x.id, at: x.createdAt, gate: x.gates['5'] ?? null, score: S.readJson<any>(kbPath(kbId, 'expert', x.id, 'score.json'), null) }))
      .filter((h) => h.score)
      .reverse();
    const a = S.readJson<any>(kbPath(kbId, 'active', 'stage5.json'), null);
    const wave = a?.wave ?? history[history.length - 1]?.wave;
    if (!wave) return { active: null, history };
    const f = (...p: string[]) => kbPath(kbId, 'expert', wave, ...p);
    return {
      active: a,
      wave,
      gate: S.readJson<any>(f('gate.json'), null),
      score: S.readJson<any>(f('score.json'), null),
      trials: S.lines<any>(f('trials.jsonl')),
      families: S.readJson<any[]>(f('families.json'), []),
      router: S.readJson<any[]>(f('router.json'), []),
      debug: S.list(f('debug')).map((x) => ({ module: x.replace(/\.md$/, ''), markdown: S.readText(f('debug', x)) })),
      prompts: S.list(f('prompts')).map((x) => ({ module: x.replace(/\.md$/, ''), markdown: S.readText(f('prompts', x)) })),
      history,
    };
  });
  r.add('POST', '/api/kbs/:kb/route', (q) => {
    getKb(ctx, q.params[0]);
    return routeFor(ctx, q.params[0], q.body?.text);
  });

  // ---------------------------------------------------------------- ask the wiki
  r.add('POST', '/api/kbs/:kb/ask', (q) => ask(ctx, q.params[0], q.body?.question, q.user.username, { client: q.body?.client }));
  r.add('GET', '/api/kbs/:kb/asks', (q) => listAsks(ctx, q.params[0]));
  r.add('POST', '/api/kbs/:kb/asks/:id/feedback', (q) => {
    getKb(ctx, q.params[0]);
    giveFeedback(ctx, q.params[0], q.params[1], q.body?.verdict, q.body?.note, q.user.username);
    return { ok: true };
  });

  // ---------------------------------------------------------------- review inbox
  const latestWave = (kbId: string) => S.readJson<any>(kbPath(kbId, 'active', 'stage1.json'), null)?.wave ?? listRuns(ctx, kbId)[0]?.id;
  r.add('GET', '/api/kbs/:kb/review', (q) => {
    const kbId = q.params[0];
    getKb(ctx, kbId);
    const wave = latestWave(kbId);
    if (!wave) return { wave: null, contradictions: [], quarantine: [], gaps: [] };
    const reg = (n: string) => S.lines<any>(kbPath(kbId, 'waves', wave, 'registers', `${n}.jsonl`));
    const claims = new Map(reg('claims').map((c: Claim) => [c.id, c]));
    const sections = new Map(reg('sections').map((s: any) => [s.ref, s]));
    const sources = new Map(listSources(ctx, kbId).map((s) => [s.id, s.label]));
    const side = (id: string) => {
      const c = claims.get(id) as Claim | undefined;
      const s = c && sections.get(c.sectionRef);
      return c ? { id, statement: c.statement, quote: c.quote, source: s ? `${sources.get(s.sourceId) ?? s.sourceId} › ${s.trail.join(' › ')}` : '' } : { id, statement: '(claim not found)', quote: '', source: '' };
    };
    return {
      wave,
      contradictions: reg('contradictions').map((x: Contradiction) => ({ ...x, a: side(x.a), b: side(x.b) })),
      quarantine: reg('quarantine').map((x: any) => ({ title: x.title, line: x.line, reason: x.reason, hash: x.hash })),
      gaps: [...(reg('gaps') as Gap[]), ...(() => {
        const a3 = S.readJson<any>(kbPath(kbId, 'active', 'stage3.json'), null);
        return a3 ? S.lines<Gap>(kbPath(kbId, 'map', a3.wave, 'page_gaps.jsonl')) : [];
      })(), ...(() => {
        const a4 = S.readJson<any>(kbPath(kbId, 'active', 'stage4.json'), null);
        return a4 ? S.lines<Gap>(kbPath(kbId, 'deep', a4.wave, 'gaps.jsonl')) : [];
      })(), ...(() => {
        const a5 = S.readJson<any>(kbPath(kbId, 'active', 'stage5.json'), null);
        return a5 ? S.lines<Gap>(kbPath(kbId, 'expert', a5.wave, 'gaps.jsonl')) : [];
      })()],
    };
  });
  r.add('POST', '/api/kbs/:kb/review/decide', (q) => {
    const kbId = q.params[0];
    getKb(ctx, kbId);
    const { a, b, keep, note } = q.body ?? {};
    if (!/^c[0-9a-f]{10}$/.test(a) || !/^c[0-9a-f]{10}$/.test(b) || !['a', 'b', 'both'].includes(keep)) throw new HttpError(400, 'Choose which statement to keep.');
    const key = [a, b].sort().join('|');
    // Stored against the sorted pair: translate "a"/"b" into the sorted order.
    const sortedKeep = keep === 'both' ? 'both' : (keep === 'a' ? a : b) === key.split('|')[0] ? 'a' : 'b';
    const d = S.readJson<Record<string, unknown>>(kbPath(kbId, 'decisions.json'), {});
    d[key] = { keep: sortedKeep, note: String(note ?? '').slice(0, 500), by: q.user.username, at: new Date().toISOString() };
    S.writeJson(kbPath(kbId, 'decisions.json'), d);
    return { ok: true, note: 'Saved. The next wave applies it: the rejected statement is dropped from the pages.' };
  }, { role: 'editor' });

  // ---------------------------------------------------------------- versions and the knowledge pack
  r.add('GET', '/api/kbs/:kb/versions', (q) => ({ versions: listVersions(ctx, getKb(ctx, q.params[0]).id).slice().reverse(), tokens: roleAtLeast(q.user.role, 'admin') ? pack.listTokens(ctx, q.params[0]) : [] }));
  r.add('POST', '/api/kbs/:kb/versions', (q) => {
    const { manifest, changes } = promote(ctx, getKb(ctx, q.params[0]).id, q.user.username, { note: q.body?.note, major: !!q.body?.major });
    return { version: manifest.version, changes };
  }, { role: 'admin' });
  r.add('GET', '/api/kbs/:kb/versions/:v', (q) => {
    const kb = getKb(ctx, q.params[0]);
    const { manifest, files } = readPack(ctx, kb.id, q.params[1]);
    const changes = JSON.parse(files.get('changes.json') ?? 'null') as Changes | null;
    return { manifest, changes, changesMarkdown: changes ? changesMarkdown(changes, kb.name) : '' };
  });
  r.add('GET', '/api/kbs/:kb/versions/:v/pack.zip', (q) => {
    const kb = getKb(ctx, q.params[0]);
    const zip = writeZip(new Map([...packFiles(ctx, kb.id, q.params[1])].map(([k, v]) => [`${kb.id}-${q.params[1]}/${k}`, v])));
    q.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${kb.id}-${q.params[1]}.zip"`, 'Content-Length': zip.length });
    q.res.end(zip);
  });
  r.add('POST', '/api/kbs/:kb/tokens', (q) => pack.createToken(ctx, getKb(ctx, q.params[0]).id, q.body?.name, q.user.username, q.body?.scope === 'notes' ? 'notes' : 'read'), { role: 'admin' });
  r.add('DELETE', '/api/kbs/:kb/tokens/:id', (q) => {
    pack.revokeToken(ctx, getKb(ctx, q.params[0]).id, q.params[1]);
    return { ok: true };
  }, { role: 'admin' });

  // Agent API: read-only, over the promoted version only. A pack token (Authorization: Bearer fwp_...) or a
  // signed-in session. ?version= reads an older version.
  const agent = (name: string, fn: (p: ReturnType<typeof pack.loadPack>, q: Parameters<Parameters<Router['add']>[2]>[0]) => unknown) =>
    r.add('GET', `/api/pack/v1/:kb/${name}`, (q) => {
      const kbId = q.params[0];
      const bearer = /^Bearer\s+(\S+)$/i.exec(String(q.req.headers.authorization ?? ''))?.[1];
      if (!pack.checkToken(ctx, kbId, bearer) && !sessionUser(ctx, q.token)) throw new HttpError(401, 'A pack token or a signed-in session is needed.');
      getKb(ctx, kbId);
      return fn(pack.loadPack(ctx, kbId, q.url.searchParams.get('version') ?? undefined), q);
    }, { public: true });
  const arg = (q: { url: URL }, n: string, max = 2000) => String(q.url.searchParams.get(n) ?? '').slice(0, max);
  agent('manifest', (p) => p.manifest);
  const cl = (p: Parameters<typeof pack.clientOf>[0], q: any) => pack.clientOf(p, arg(q, 'client', 60));
  agent('search', (p, q) => pack.search(p, arg(q, 'q'), Number(arg(q, 'k', 3)) || 6, cl(p, q)));
  agent('page/:id', (p, q) => pack.page(p, q.params[1]));
  agent('object/:name', (p, q) => pack.object(p, q.params[1], cl(p, q)));
  agent('route', (p, q) => pack.route(p, arg(q, 'text')));
  agent('differences', (p) => pack.differences(p));
  agent('impact', (p, q) => pack.impact(p, arg(q, 'names').split(','), cl(p, q)));
  agent('brief', (p, q) => pack.brief(p, arg(q, 'text', 4000), cl(p, q)));
  agent('customisations', (p, q) => {
    const c = cl(p, q);
    if (!c) throw new HttpError(400, 'Name the client: customisations?client=<name>. The manifest lists them (kb.clients).');
    return pack.customisations(p, c);
  });
  agent('claims', (p, q) => pack.claims(p, arg(q, 'ids', 20000).split(',')));
  // Release notes in: a notes token (fwn_) or a signed-in editor. Becomes a source for the next wave.
  r.add('POST', '/api/pack/v1/:kb/notes', (q) => {
    const kb = getKb(ctx, q.params[0]);
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(q.req.headers.authorization ?? ''))?.[1];
    const viaToken = pack.checkToken(ctx, kb.id, bearer, 'notes');
    const sess = viaToken ? null : sessionUser(ctx, q.token);
    // A session must also send its CSRF token (the route is public so that tokens work without one).
    if (!viaToken && !(sess && roleAtLeast(sess.user.role, 'editor') && q.req.headers['x-csrf'] === sess.csrf)) throw new HttpError(401, 'A release-notes token (fwn_…) or an editor session is needed.');
    const r0 = addReleaseNote(ctx, kb, q.body ?? {}, viaToken ? `token:${String(q.body?.tool ?? 'tool').slice(0, 40)}` : sess!.user.username);
    return { sourceId: r0.source.id, replaced: r0.replaced, unchanged: r0.unchanged, note: r0.unchanged ? 'Same content as before: nothing changed.' : 'Added. The next wave reads it.' };
  }, { public: true });
}
