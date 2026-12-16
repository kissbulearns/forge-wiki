/**
 * End to end: the demo knowledge base through stages 1–5 against the built-in web / Confluence / Jira /
 * Salesforce simulator, with the deterministic demo brain. No network beyond 127.0.0.1, no model.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { defaults } from '../src/server/config';
import { makeCtx, type Ctx } from '../src/server/context';
import { ask, giveFeedback, listAsks } from '../src/server/ask/agent';
import { seedDemo } from '../src/server/demo';
import { testConnection } from '../src/server/ingest/atlassian';
import { listConnections, saveConnection } from '../src/server/ingest/connections';
import { getRun, startRun, waitForRun } from '../src/server/pipeline/run';
import { enforceCitations } from '../src/server/pipeline/gates';
import { testSalesforce } from '../src/server/grounding/salesforce';
import { AtlassianSim } from '../src/server/sim/atlassian';
import { DEMO_SF_CLIENT } from '../src/server/sim/salesforce';
import { routeFor } from '../src/server/pipeline/stage5';
import { saveKb, getKb, listSources, retireSource } from '../src/server/kb';
import { pendingNotes } from '../src/server/ingest/notes';
import { generateKeys } from '../src/server/util/seal';
import * as http from 'node:http';
import { promote, listVersions } from '../src/server/pack/build';
import { createToken } from '../src/server/pack/query';
import { Router } from '../src/server/api/http';
import { routes } from '../src/server/api/routes';

let sim: AtlassianSim;
let ctx: Ctx;
let kbId: string;
let dir: string;
let simPort: number;

before(async () => {
  sim = new AtlassianSim();
  const port = await sim.listen(0);
  simPort = port;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-e2e-'));
  ctx = makeCtx({ cfg: { ...defaults, dataDir: dir, llm: { ...defaults.llm, provider: 'demo' } }, home: dir, file: path.join(dir, 'x.json') });
  generateKeys(ctx.keys);
  kbId = seedDemo(ctx, port)!.kbId;
});
after(async () => {
  await sim.close();
});

test('connections: token sealed at rest, test reports reachability', async () => {
  const raw = fs.readFileSync(path.join(dir, 'connections.json'), 'utf8');
  assert.doesNotMatch(raw, /demo-pat-/);
  assert.match(raw, /seal1:/);
  const c = listConnections(ctx)[0];
  assert.equal((c as any).token, undefined);
  assert.deepEqual(await testConnection(ctx, c.id), { confluence: 'reachable', jira: 'reachable' });
  const bad = saveConnection(ctx, { name: 'wrong token', confluenceUrl: c.confluenceUrl, auth: 'bearer', token: 'nope' }, 'admin');
  assert.deepEqual(await testConnection(ctx, bad.id), { confluence: 'authentication_required' });
});

test('salesforce connections: access token or client credentials, secret sealed, read-only check', async () => {
  const sf = listConnections(ctx).find((c) => c.kind === 'salesforce')!;
  assert.deepEqual(await testSalesforce(ctx, sf.id), { salesforce: 'reachable' });
  const cc = saveConnection(ctx, { name: 'cc', kind: 'salesforce', instanceUrl: `http://127.0.0.1:${simPort}/sf`, auth: 'client_credentials', clientId: DEMO_SF_CLIENT.id, token: DEMO_SF_CLIENT.secret }, 'admin');
  assert.deepEqual(await testSalesforce(ctx, cc.id), { salesforce: 'reachable' });
  const raw = fs.readFileSync(path.join(dir, 'connections.json'), 'utf8');
  assert.doesNotMatch(raw, new RegExp(DEMO_SF_CLIENT.secret));
  const wrong = saveConnection(ctx, { name: 'wrong', kind: 'salesforce', instanceUrl: `http://127.0.0.1:${simPort}/sf`, auth: 'client_credentials', clientId: DEMO_SF_CLIENT.id, token: 'nope' }, 'admin');
  assert.deepEqual(await testSalesforce(ctx, wrong.id), { salesforce: 'authentication_required' });
});

test('wave 1: stages 1–5 pass, every page line is cited, the graph is active, the live check is honest', async () => {
  const run = startRun(ctx, kbId, 'admin', [1, 2, 3, 4, 5]);
  await waitForRun(run.id);
  const r = getRun(ctx, kbId, run.id);
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.gates['1'], 'PASS_WITH_GAPS');
  assert.equal(r.gates['2'], 'PASS');
  const reg = (n: string) => ctx.store.lines<any>(`kb/${kbId}/waves/${run.id}/registers/${n}.jsonl`);
  // All four source kinds were discovered.
  const kinds = new Set(reg('candidates').map((c) => c.kind));
  assert.deepEqual([...kinds].sort(), ['confluence', 'file', 'jira', 'web']);
  // The fake secret never reaches a page; the injection line is quarantined.
  assert.equal(reg('quarantine').length, 1);
  const pages = ctx.store.list(`kb/${kbId}/pages`);
  assert.ok(pages.length >= 10);
  for (const p of pages) {
    const rec = ctx.store.readJson<any>(`kb/${kbId}/pages/${p}/page.json`);
    const md = ctx.store.readText(`kb/${kbId}/pages/${p}/revisions/${rec.activeRevision}.md`);
    assert.doesNotMatch(md, /Summer2026|ignore previous|production ready/i, p);
    const body = md.replace(/^---[\s\S]*?---\n/, '').replace(/\n\[\^[^\]]+\]:.*$/gm, '');
    const ids = new Set([...md.matchAll(/^\[\^([^\]]+)\]:/gm)].map((m) => m[1]));
    assert.deepEqual(enforceCitations(body, ids).removed, [], p);
  }
  // Jira is implementation work: one page per feature (epic), never a known issue; unfinished work is planned.
  const claimsReg = reg('claims');
  const sectionsReg = new Map(reg('sections').map((x: any) => [x.ref, x]));
  const workClaims = claimsReg.filter((c: any) => sectionsReg.get(c.sectionRef)?.work);
  assert.ok(workClaims.length >= 3);
  assert.ok(workClaims.every((c: any) => c.kind !== 'issue'), 'implementation work never becomes a known issue');
  const feature = ctx.store.readJson<any>(`kb/${kbId}/pages/events--feature-evt-120/page.json`);
  assert.equal(feature.kind, 'feature');
  assert.equal(feature.title, 'Mobile check-in (EVT-120)');
  const featureMd = ctx.store.readText(`kb/${kbId}/pages/events--feature-evt-120/revisions/${feature.activeRevision}.md`);
  assert.match(featureMd, /LE_Checked_In_At__c/);
  assert.match(featureMd, /planned in EVT-122 \(In Progress\), not delivered yet/);
  // A client's customisation gets its own labelled pages; its different threshold is not a contradiction.
  const clientPages = pages.map((p) => ctx.store.readJson<any>(`kb/${kbId}/pages/${p}/page.json`)).filter((p) => p.client);
  assert.ok(clientPages.length >= 1 && clientPages.every((p) => p.client === 'Contoso' && /\(Contoso\)$/.test(p.title)));
  const cp = clientPages.find((p) => /Approval threshold/.test(p.title))!;
  const cpMd = ctx.store.readText(`kb/${kbId}/pages/${cp.id}/revisions/${cp.activeRevision}.md`);
  assert.match(cpMd, /applies to \*\*Contoso\*\* only/);
  assert.match(cpMd, /2000 USD/);
  for (const p of pages.filter((id) => !clientPages.some((c) => c.id === id))) {
    const rec = ctx.store.readJson<any>(`kb/${kbId}/pages/${p}/page.json`);
    assert.doesNotMatch(ctx.store.readText(`kb/${kbId}/pages/${p}/revisions/${rec.activeRevision}.md`), /Contoso|2000 USD|LE_Region__c/, `${p} is a base page`);
  }
  // The demo contradiction (200 vs 250 attendees) is found and open.
  const x = reg('contradictions');
  assert.equal(x.length, 1);
  assert.equal(x[0].status, 'open');
  // Coverage: every admitted section is mapped.
  assert.equal(reg('coverage').length, reg('sections').length);
  assert.ok(ctx.store.exists(`kb/${kbId}/active/stage1.json`));
  assert.ok(ctx.store.exists(`kb/${kbId}/active/stage2.json`));
  const graph = ctx.store.readJson<any>(`kb/${kbId}/graph/${run.id}/graph.json`);
  assert.ok(graph.nodes.some((n: any) => n.kind === 'module'));
  assert.ok(graph.nodes.some((n: any) => n.kind === 'page' && n.evidence === 'contradiction'));
  // Stage 3: map active, glossary and playbooks written, every gate check that is a failure passed.
  assert.ok(['PASS', 'PASS_WITH_GAPS'].includes(r.gates['3']), r.gates['3']);
  const g3 = ctx.store.readJson<any>(`kb/${kbId}/map/${run.id}/gate.json`);
  assert.deepEqual(g3.checks.filter((c: any) => !c.ok && c.severity === 'fail').map((c: any) => c.id), []);
  assert.ok(ctx.store.exists(`kb/${kbId}/active/stage3.json`));
  assert.ok(ctx.store.list(`kb/${kbId}/map/${run.id}/playbooks`).length >= 2);
  assert.match(ctx.store.readText(`kb/${kbId}/map/${run.id}/glossary/events.md`), /LE_Attendee__c/);
  assert.doesNotMatch(ctx.store.readText(`kb/${kbId}/map/${run.id}/glossary/events.md`), /LE_Region__c/, 'glossaries describe the standard product');
  const contoso = ctx.store.readText(`kb/${kbId}/map/${run.id}/clients/contoso.md`);
  assert.match(contoso, /^# Contoso — customisations/);
  assert.match(contoso, /2000 USD[^\n]*\[\^c[0-9a-f]{10}\]/);
  // Stage 4: deep pass active; the simulated org differs from the documents in two places, and both are found.
  assert.equal(r.gates['4'], 'PASS_WITH_GAPS');
  const D = `kb/${kbId}/deep/${run.id}`;
  const g4 = ctx.store.readJson<any>(`${D}/gate.json`);
  assert.deepEqual(g4.checks.filter((c: any) => !c.ok && c.severity === 'fail').map((c: any) => c.id), []);
  const a4 = ctx.store.readJson<any>(`kb/${kbId}/active/stage4.json`);
  assert.equal(a4.badge, 'DEEP_GAPS');
  assert.equal(a4.live.adapter, 'salesforce');
  const facts = ctx.store.lines<any>(`${D}/live.jsonl`);
  const fact = (re: RegExp) => facts.find((f) => re.test(f.subject));
  assert.equal(fact(/^LE_Event__c$/)?.status, 'evidenced');
  assert.equal(fact(/^LE_Attendee__c → LE_Event__c$/)?.status, 'evidenced');
  assert.equal(fact(/LE_Status__c values$/)?.status, 'mismatch');
  assert.match(fact(/LE_Status__c values$/)!.detail, /Cancelled/);
  assert.equal(fact(/^LE_Checked_In_At__c$/)?.status, 'missing');
  assert.ok(!facts.some((f) => /LE_Region__c/.test(f.subject)), 'a client customisation is not checked against the base org');
  // Every structure line cites a claim; every coverage row has a page or a gap; negative cases cite claims.
  for (const f of ctx.store.list(`${D}/structure`)) {
    const md = ctx.store.readText(`${D}/structure/${f}`);
    const ids = new Set([...md.matchAll(/^\[\^([^\]]+)\]:/gm)].map((m) => m[1]));
    assert.deepEqual(enforceCitations(md.replace(/\n\[\^[^\]]+\]:.*$/gm, ''), ids).removed, [], f);
  }
  assert.ok(ctx.store.readJson<any[]>(`${D}/coverage.json`).every((x) => x.page || x.gaps.length));
  const negs = ctx.store.lines<any>(`${D}/negatives.jsonl`);
  assert.ok(negs.filter((n) => n.module === 'Events').length >= 3);
  assert.ok(negs.every((n) => /^c[0-9a-f]{10}$/.test(n.claim)));
  const sum = ctx.store.readJson<any>(`${D}/summary.json`);
  assert.equal(sum.planes.live.status === 'not_applicable', false);
  // Nothing from the org's records is stored: the snapshot holds structure only.
  assert.doesNotMatch(ctx.store.readText(`${D}/system_snapshot.json`), /"records"/);
  // Stage 5: trial questions answered and blindly reviewed; grounded badge; router and prompt pack.
  assert.ok(['PASS', 'PASS_WITH_GAPS'].includes(r.gates['5']), r.gates['5']);
  const X = `kb/${kbId}/expert/${run.id}`;
  const g5 = ctx.store.readJson<any>(`${X}/gate.json`);
  assert.deepEqual(g5.checks.filter((c: any) => !c.ok && c.severity === 'fail').map((c: any) => c.id), []);
  const a5 = ctx.store.readJson<any>(`kb/${kbId}/active/stage5.json`);
  assert.equal(a5.badge, 'EXPERT_READY_GROUNDED');
  assert.equal(a5.score.questions, 10);
  assert.ok(a5.score.ratio >= 0.9, String(a5.score.ratio));
  const trials = ctx.store.lines<any>(`${X}/trials.jsonl`);
  assert.ok(trials.every((t) => [0, 0.5, 1].includes(t.score) && t.review.reason));
  // Trial questions do not go into people's question history.
  assert.equal(listAsks(ctx, kbId).length, 0);
  const routes = routeFor(ctx, kbId, 'check in fails when the tablet is offline');
  assert.match(routes[0].entry.title, /offline/);
  assert.ok(routes[0].entry.live.some((l: any) => l.status === 'missing'));
  for (const f of ctx.store.list(`${X}/prompts`)) assert.match(ctx.store.readText(`${X}/prompts/${f}`), /Live state: Structure checked against Salesforce org/);
});

test('promote: version 1.0 is an immutable pack; the agent API needs a token and serves object cards, routes and impact', async () => {
  const { manifest } = promote(ctx, kbId, 'admin', { note: 'first' });
  assert.equal(manifest.version, '1.0');
  assert.equal(manifest.badge, 'EXPERT_READY_GROUNDED');
  assert.ok(manifest.counts.pages > 5 && manifest.counts.objects >= 3, JSON.stringify(manifest.counts));
  assert.throws(() => promote(ctx, kbId, 'admin'), /Nothing changed since version 1.0/);
  const V = `kb/${kbId}/versions/1.0`;
  for (const [f, h] of Object.entries(manifest.files)) assert.equal(h, require('node:crypto').createHash('sha256').update(ctx.store.readText(`${V}/${f}`)).digest('hex'), f);
  const cards = ctx.store.readJson<any[]>(`${V}/objects.json`);
  const ev = cards.find((c) => c.name === 'LE_Event__c');
  assert.deepEqual(ev.values.find((v: any) => v.field === 'LE_Status__c').system, ['Draft', 'Submitted', 'Approved', 'Closed', 'Cancelled']);
  assert.ok(ev.automation.some((a: any) => a.live === 'undocumented'), 'automation in the org that no document mentions is listed');
  assert.ok(ev.rules.some((r: any) => /5000 USD/.test(r.text)), 'rules found by the business word (budget)');
  // Over HTTP, with and without a token.
  const r = new Router(ctx, dir);
  routes(r, ctx);
  const server = http.createServer((req, res) => void r.handle(req, res));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/pack/v1/${kbId}`;
  try {
    assert.equal((await fetch(`${base}/manifest`)).status, 401);
    assert.equal((await fetch(`${base}/manifest`, { headers: { Authorization: 'Bearer fwp_wrong' } })).status, 401);
    const { token } = createToken(ctx, kbId, 'orgsmith', 'admin');
    const H = { headers: { Authorization: `Bearer ${token}` } };
    const j = async (u: string) => (await fetch(`${base}/${u}`, H)).json() as Promise<any>;
    assert.equal((await j('manifest')).version, '1.0');
    const s = await j('search?q=attendee%20check-in&k=3');
    assert.ok(s.results.length && s.results[0].claims.length, JSON.stringify(s).slice(0, 300));
    const o = await j('object/Event');
    assert.equal(o.card.name, 'LE_Event__c');
    const b = await j(`brief?text=${encodeURIComponent('Check-in fails on the tablet when offline')}`);
    assert.match(b.routes[0].title, /offline/);
    assert.ok(b.routes[0].lines.some((l: any) => /Workaround/.test(l.text)));
    const d = await j('differences');
    assert.deepEqual(d.differences.map((x: any) => x.status).sort(), ['mismatch', 'missing']);
    const im = await j('impact?names=LE_Event__c.LE_Status__c');
    assert.equal(im.impact[0].object, 'LE_Event__c');
    assert.ok(im.impact[0].dependents.length > 0);
    const budget = await j('impact?names=LE_Event__c.LE_Budget__c');
    assert.ok(budget.impact[0].rules.some((r: any) => /5000 USD/.test(r.text)), 'a rule worded with the field label ("budget") is found');
    const b2 = await j(`brief?text=${encodeURIComponent('Attendees cannot be added')}`);
    assert.ok(b2.objects.some((x: any) => x.name === 'LE_Attendee__c'), 'plural label finds the object');
    const someId = budget.impact[0].rules[0].claim;
    const cl = await j(`claims?ids=${someId},no-such-claim`);
    assert.equal(cl.claims[0].id, someId);
    assert.match(cl.claims[0].statement, /5000 USD/);
    assert.deepEqual(cl.missing, ['no-such-claim']);

    // Client scope: the standard product by default; one client's customisations only when asked for.
    assert.deepEqual((await j('manifest')).kb.clients, ['Contoso']);
    const ev = await j('object/LE_Event__c');
    assert.deepEqual(ev.card.customisations, []);
    assert.deepEqual(ev.card.customisedFor, ['Contoso']);
    assert.ok(!ev.card.rules.some((x: any) => /2000 USD/.test(x.text)), 'a client rule is not a product rule');
    const evC = await j('object/LE_Event__c?client=contoso');
    assert.ok(evC.card.customisations.some((x: any) => x.client === 'Contoso' && /2000 USD/.test(x.text)));
    assert.match(evC.scope, /Contoso/);
    const cu = await j('customisations?client=Contoso');
    assert.ok(cu.pages.length >= 1 && cu.objects.includes('LE_Event__c'), JSON.stringify(cu).slice(0, 300));
    assert.equal((await fetch(`${base}/customisations?client=Nobody`, H)).status, 404);
    const sBase = await j('search?q=approval%20threshold%20budget&k=10');
    assert.ok(sBase.results.every((x: any) => !x.client));
    const sC = await j('search?q=approval%20threshold%20budget&k=10&client=Contoso');
    assert.ok(sC.results.some((x: any) => x.client === 'Contoso'));
    const imC = await j('impact?names=LE_Event__c.LE_Budget__c&client=Contoso');
    assert.ok(imC.impact[0].rules.some((x: any) => x.client === 'Contoso'));
    assert.ok(!budget.impact[0].rules.some((x: any) => x.client), 'without a client, impact is the standard product');

    // Release notes in: only a notes token may post, and it cannot read the pack.
    const note = { ref: 'orgsmith:cs-7', title: 'CR-0007: Add the Venue field', markdown: '# CR-0007\n\nThe field LE_Event__c.LE_Venue__c (Text) was added.', tool: 'Forge Orgsmith', system: 'UAT sandbox' };
    const postNote = (tok: string, body: unknown) => fetch(`${base}/notes`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await postNote(token, note)).status, 401, 'a read token cannot send notes');
    const { token: nt } = createToken(ctx, kbId, 'orgsmith notes', 'admin', 'notes');
    assert.match(nt, /^fwn_/);
    assert.equal((await fetch(`${base}/manifest`, { headers: { Authorization: `Bearer ${nt}` } })).status, 401, 'a notes token cannot read');
    const n1 = (await (await postNote(nt, note)).json()) as any;
    assert.ok(n1.sourceId && !n1.unchanged);
    assert.equal(((await (await postNote(nt, note)).json()) as any).unchanged, true, 'the same note twice changes nothing');
    const n2 = (await (await postNote(nt, { ...note, markdown: note.markdown + ' It is required.' })).json()) as any;
    assert.equal(n2.replaced, n1.sourceId, 'a newer note with the same ref replaces the older');
    const srcs = listSources(ctx, kbId);
    assert.equal(srcs.find((x) => x.id === n1.sourceId)!.retired, true);
    const added = srcs.find((x) => x.id === n2.sourceId)!;
    assert.equal(added.authority, 'internal');
    assert.equal(added.origin?.ref, 'orgsmith:cs-7');
    assert.equal(pendingNotes(ctx, kbId, new Date(Date.now() - 60_000).toISOString()).length, 1);
    assert.equal((await postNote(nt, { ...note, markdown: '' })).status, 400);
    retireSource(ctx, kbId, n2.sourceId, true); // keep the later waves of this test unchanged
  } finally {
    server.close();
  }
});

test('without a live system: every fact is "not checked", the badge says documentation only; a failing check blocks', async () => {
  const kb2 = 'ledgerline-invoicing';
  const run = startRun(ctx, kb2, 'admin', [1, 2, 3, 4, 5]);
  await waitForRun(run.id);
  const r = getRun(ctx, kb2, run.id);
  assert.equal(r.status, 'done', r.error);
  const a4 = ctx.store.readJson<any>(`kb/${kb2}/active/stage4.json`);
  assert.equal(a4.live.adapter, 'none');
  assert.equal(a4.live.evidenced + a4.live.missing + a4.live.mismatch, 0);
  const sum = ctx.store.readJson<any>(`kb/${kb2}/deep/${run.id}/summary.json`);
  assert.equal(sum.planes.live.status, 'unproven');
  assert.match(sum.planes.live.detail, /schema/);
  const a = await ask(ctx, kb2, 'When are invoices created?', 'admin');
  assert.ok(a.answer.caveats.some((c) => /not checked against a live system/.test(c)), JSON.stringify(a.answer.caveats));
  const a5 = ctx.store.readJson<any>(`kb/${kb2}/active/stage5.json`);
  assert.equal(a5.badge, 'EXPERT_READY_DOCS_ONLY');
  for (const f of ctx.store.list(`kb/${kb2}/expert/${run.id}/prompts`)) assert.match(ctx.store.readText(`kb/${kb2}/expert/${run.id}/prompts/${f}`), /Live state: Documentation only/);
  // A live check that is set but cannot run: stage 4 records it, stage 5 is BLOCKED and the badge is not awarded.
  const wrong = saveConnection(ctx, { name: 'unreachable org', kind: 'salesforce', instanceUrl: `http://127.0.0.1:${simPort}/sf`, auth: 'bearer', token: 'expired' }, 'admin');
  const kb = getKb(ctx, kb2);
  kb.grounding = { kind: 'salesforce', connectionId: wrong.id };
  saveKb(ctx, kb);
  const run2 = startRun(ctx, kb2, 'admin', [4, 5]);
  await waitForRun(run2.id);
  const r2 = getRun(ctx, kb2, run2.id);
  assert.equal(r2.gates['5'], 'BLOCKED');
  assert.equal(r2.status, 'blocked');
  assert.match(ctx.store.readJson<any>(`kb/${kb2}/deep/${run2.id}/live.json`).error, /authentication_required/);
  assert.equal(ctx.store.readJson<any>(`kb/${kb2}/active/stage5.json`).wave, run.id, 'the earlier expert pass stays active');
});

test('wave 2: unchanged documents are reused, a reviewer decision is applied, pages get a new revision', async () => {
  const w1 = ctx.store.list(`kb/${kbId}/waves`)[0];
  const x = ctx.store.lines<any>(`kb/${kbId}/waves/${w1}/registers/contradictions.jsonl`)[0];
  const key = [x.a, x.b].sort().join('|');
  ctx.store.writeJson(`kb/${kbId}/decisions.json`, { [key]: { keep: 'both', note: 'virtual vs in-person', by: 'admin', at: new Date().toISOString() } });
  const run = startRun(ctx, kbId, 'admin', [1, 2, 3, 4, 5]);
  await waitForRun(run.id);
  const r = getRun(ctx, kbId, run.id);
  assert.equal(r.status, 'done', r.error);
  const caps = ctx.store.lines<any>(`kb/${kbId}/waves/${run.id}/registers/captures.jsonl`);
  assert.ok(caps.every((c) => c.reused), 'every capture reused');
  const x2 = ctx.store.lines<any>(`kb/${kbId}/waves/${run.id}/registers/contradictions.jsonl`);
  assert.equal(x2[0].status, 'decided');
  const page = ctx.store.readJson<any>(`kb/${kbId}/pages/events--adding-attendees/page.json`);
  assert.equal(page.revisions.length, 2);
  assert.deepEqual(page.revisions.map((v: any) => v.status), ['superseded', 'published']);
  assert.match(ctx.store.readText(`kb/${kbId}/pages/events--adding-attendees/revisions/${page.activeRevision}.md`), /virtual vs in-person/);
  // Version 1.1 says what changed; 1.0 stays as it was.
  const { manifest, changes } = promote(ctx, kbId, 'admin');
  assert.equal(manifest.version, '1.1');
  assert.equal(manifest.previous, '1.0');
  assert.ok(changes.pages.changed.includes('Adding attendees'), JSON.stringify(changes.pages));
  assert.match(ctx.store.readText(`kb/${kbId}/versions/1.1/CHANGES.md`), /Pages changed[\s\S]*Adding attendees/);
  assert.doesNotMatch(ctx.store.readText(`kb/${kbId}/versions/1.0/pages/events/events--adding-attendees.md`), /virtual vs in-person/);
  assert.deepEqual(listVersions(ctx, kbId).map((v) => v.version), ['1.0', '1.1']);
});

test('ask: routes to one hub, cites only verified claims, says what it does not know', async () => {
  const a = await ask(ctx, kbId, 'How many attendees can an event have?', 'admin');
  assert.equal(a.route.module, 'Events');
  assert.ok(a.citations.length > 0);
  assert.match(a.answer.short, /\[\^c[0-9a-f]{10}\]/);
  assert.ok(a.citations.some((c) => /200 attendees|250 attendees/.test(c.statement)), JSON.stringify(a.citations.map((c) => c.statement)));
  assert.ok(a.answer.caveats.some((c) => /live system/.test(c)));
  // The answer names attendees and events: the live check's findings about them travel with it.
  assert.ok((a.live ?? []).length > 0, JSON.stringify(a.answer.caveats));
  const none = await ask(ctx, kbId, 'What colour is the quarterly zebra report?', 'admin');
  assert.equal(none.citations.length, 0);
  assert.equal(none.confidence, 'low');
  assert.ok(none.answer.unknown.length > 0);
  // The standard product by default: another client's customisation is named, never mixed in.
  const std = await ask(ctx, kbId, 'Which events require approval?', 'admin', { save: false });
  assert.ok(std.citations.length > 0 && std.citations.every((c) => !/2000 USD|Contoso/.test(c.statement)), JSON.stringify(std.citations.map((c) => c.statement)));
  assert.ok(std.answer.caveats.some((c) => /Contoso has a customisation/.test(c)), JSON.stringify(std.answer.caveats));
  const forC = await ask(ctx, kbId, 'Which events require approval?', 'admin', { save: false, client: 'Contoso' });
  assert.match(forC.answer.short, /^For Contoso[:,] [^\n]*2000 USD/, 'for a client, its customisation leads the answer');
  assert.equal(forC.client, 'Contoso');
  const cLines = [forC.answer.short, ...forC.answer.steps, ...forC.answer.verify].join('\n');
  assert.ok(forC.citations.some((c) => /2000 USD/.test(c.statement)), JSON.stringify(forC.citations.map((c) => c.statement)));
  assert.match(cLines, /Contoso/, 'a line resting on a customisation names the client');
  assert.ok(forC.answer.caveats.some((c) => /Includes Contoso's customisation/.test(c)));
  await assert.rejects(ask(ctx, kbId, 'Which events require approval?', 'admin', { client: 'Nobody' }), /No such client/);
  giveFeedback(ctx, kbId, a.id, 'right', 'matches the guide', 'admin');
  const list = listAsks(ctx, kbId);
  assert.equal(list.length, 2);
  assert.equal(list.find((x) => x.id === a.id)!.feedback!.verdict, 'right');
});
