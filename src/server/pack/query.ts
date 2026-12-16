import * as crypto from 'node:crypto';
import { bm25, tokens } from '../ask/agent';
import type { Ctx } from '../context';
import type { LiveFact } from '../grounding/types';
import { kbPath } from '../kb';
import { routeProblem, type RouteEntry } from '../pipeline/stage5';
import { HttpError, sha256 } from '../util/misc';
import { currentVersion, isRule, readPack, type Line, type ObjectCard, type PackClaim, type PackManifest } from './build';

/**
 * Read-only queries over a promoted pack: what agents (Forge Orgsmith, Forge Agent) call during a long
 * investigation of an incident or a change request. Every answer comes from the immutable version folder,
 * names the version, and carries the claim ids so the agent can cite them.
 *
 *   search(q)        page sections ranked by BM25 (Orgsmith's wiki search contract)
 *   page(id)         one cited page and its claims
 *   object(name)     the object card: documented vs live fields, values, automation, rules, issues, impact
 *   route(text)      known issues that match a problem description
 *   differences()    where the live system differs from the documents, plus what the system has undocumented
 *   impact(names)    for a planned change: what depends on these objects or fields, rules and negative cases
 *   brief(text)      one call that combines the above for a ticket's text (first step of an investigation)
 *   customisations(client)  one client's customisations, by page and object
 *
 * Client scope: by default every answer is the standard product. Pass client=<name> (search, object, impact,
 * brief) to add that client's customisations, each marked with the client. Other clients are never mixed in.
 */

interface Loaded {
  manifest: PackManifest;
  pages: { id: string; module: string; title: string; status: string; client?: string; md: string; sections: { title: string; text: string }[] }[];
  claims: Map<string, PackClaim>;
  objects: ObjectCard[];
  router: (RouteEntry & { lines: Line[]; checkLines: Line[] })[];
  negatives: { id: string; module: string; scenario: string; expected: string; claim: string; page: string }[];
  live: { label: string; adapter: string; system: string | null; takenAt: string | null; error: string | null; facts: LiveFact[] };
}

const cache = new Map<string, Loaded>();

export function loadPack(ctx: Ctx, kbId: string, version?: string): Loaded {
  const v = version || currentVersion(ctx, kbId);
  if (!v) throw new HttpError(404, 'This knowledge base has no promoted version yet.');
  const key = `${kbId}@${v}`;
  if (cache.has(key)) return cache.get(key)!;
  if (!ctx.store.exists(kbPath(kbId, 'versions', v, 'pack.json'))) throw new HttpError(404, `No version ${v}.`);
  const { files, manifest } = readPack(ctx, kbId, v);
  const json = <T>(n: string, fb: T): T => (files.has(n) ? (JSON.parse(files.get(n)!) as T) : fb);
  const pages = [...files]
    .filter(([k]) => k.startsWith('pages/'))
    .map(([, md]) => {
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(md)?.[1] ?? '';
      const get = (k: string) => (new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(fm)?.[1] ?? '').replace(/^"|"$/g, '');
      const body = md
        .replace(/^---[\s\S]*?---\n/, '')
        .replace(/\n\[\^[^\]]+\]:.*$/gm, '')
        .replace(/^> \*\*Draft[^\n]*$/m, '')
        .replace(/\n{3,}/g, '\n\n');
      const sections = body
        .split(/\n(?=#{1,3}\s)/)
        .map((part) => ({ title: /^#{1,3}\s+(.+)/.exec(part.trim())?.[1]?.trim() ?? get('title'), text: part.trim() }))
        .filter((x) => x.text.replace(/^#.*$/m, '').trim());
      return { id: get('id'), module: get('module'), title: get('title'), status: get('status'), ...(get('client') ? { client: get('client') } : {}), md, sections };
    });
  const claims = new Map(
    (files.get('claims.jsonl') ?? '')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as PackClaim)
      .map((c) => [c.id, c]),
  );
  const loaded: Loaded = { manifest, pages, claims, objects: json('objects.json', []), router: json('router.json', []), negatives: json('negatives.json', []), live: json('live.json', { label: '', adapter: 'none', system: null, takenAt: null, error: null, facts: [] }) };
  cache.set(key, loaded);
  if (cache.size > 40) cache.delete(cache.keys().next().value!);
  return loaded;
}

const about = (p: Loaded, client?: string) => ({ product: p.manifest.kb.product, version: p.manifest.version, badge: p.manifest.badge, live: p.manifest.live.label, scope: client ? `standard product plus ${client}'s customisations` : 'standard product' });

/** Checks a requested client against the pack; "" means the standard product. */
export function clientOf(p: Loaded, client: string | undefined): string | undefined {
  const c = String(client ?? '').trim();
  if (!c) return undefined;
  const hit = (p.manifest.kb.clients ?? []).find((x) => x.toLowerCase() === c.toLowerCase());
  if (!hit) throw new HttpError(404, `No client "${c.slice(0, 60)}" in version ${p.manifest.version}. Known: ${(p.manifest.kb.clients ?? []).join(', ') || 'none'}.`);
  return hit;
}
const inScope = (owner: string | undefined, client: string | undefined) => !owner || owner === client;

export function search(p: Loaded, q: string, k = 6, client?: string) {
  const secs = p.pages.filter((pg) => inScope(pg.client, client)).flatMap((pg) => pg.sections.map((s) => ({ pg, s })));
  const scores = bm25(secs.map(({ pg, s }) => [...tokens(pg.title), ...tokens(s.title), ...tokens(s.title), ...tokens(s.text)]), tokens(q));
  const results = secs
    .map((x, i) => ({ ...x, score: scores[i] }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(20, Math.max(1, k)))
    .map(({ pg, s, score }) => ({
      page: pg.id,
      title: s.title === pg.title ? pg.title : `${pg.title} › ${s.title}`,
      module: pg.module,
      ...(pg.client ? { client: pg.client } : {}),
      snippet: s.text.slice(0, 1500),
      claims: [...s.text.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((m) => m[1]).filter((id, i, a) => a.indexOf(id) === i),
      score: Math.round(score * 100) / 100,
      status: `${p.manifest.version} · ${pg.status}`,
      updatedAt: p.manifest.promotedAt,
    }));
  return { ...about(p, client), results };
}

export function page(p: Loaded, id: string) {
  const pg = p.pages.find((x) => x.id === id);
  if (!pg) throw new HttpError(404, `No page ${id} in version ${p.manifest.version}.`);
  const ids = [...new Set([...pg.md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:/gm)].map((m) => m[1]))];
  return { ...about(p), id: pg.id, title: pg.title, module: pg.module, status: pg.status, markdown: pg.md, claims: ids.map((i) => p.claims.get(i)).filter(Boolean) };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function object(p: Loaded, name: string, client?: string) {
  const n = norm(name);
  const card = p.objects.find((o) => norm(o.name) === n || (o.label && norm(o.label) === n)) ?? p.objects.find((o) => norm(o.name).replace(/c$/, '') === n || norm(o.name).includes(n));
  if (!card) return { ...about(p, client), found: false, name, known: p.objects.map((o) => `${o.name}${o.label ? ` (${o.label})` : ''}`) };
  return { ...about(p, client), found: true, card: scopedCard(card, client) };
}

/** The card for the standard product, plus the chosen client's customisations; other clients only by name. */
function scopedCard(card: ObjectCard, client?: string) {
  const all = card.customisations ?? [];
  return { ...card, customisations: all.filter((c) => c.client === client), customisedFor: [...new Set(all.map((c) => c.client))].sort() };
}

/** One client's customisations: page by page, with the objects each one names. */
export function customisations(p: Loaded, client: string) {
  const mine = [...p.claims.values()].filter((c) => c.client === client);
  const pages = [...new Set(mine.map((c) => c.page))].map((id) => {
    const pg = p.pages.find((x) => x.id === id);
    return { page: id, title: pg?.title ?? id, module: pg?.module ?? '', lines: mine.filter((c) => c.page === id).map((c) => ({ claim: c.id, text: c.statement, ...(c.condition ? { condition: c.condition } : {}) })) };
  });
  return { ...about(p, client), client, pages, objects: p.objects.filter((o) => (o.customisations ?? []).some((c) => c.client === client)).map((o) => o.name) };
}

/** The current statement behind claim ids, so a tool can tell whether facts it relied on still hold. */
export function claims(p: Loaded, ids: string[]) {
  const want = [...new Set(ids.map((i) => i.trim()).filter(Boolean))].slice(0, 500);
  const found = want.map((i) => p.claims.get(i)).filter((c): c is PackClaim => !!c);
  return { ...about(p), claims: found.map((c) => ({ id: c.id, statement: c.statement, page: c.page, kind: c.kind })), missing: want.filter((i) => !p.claims.has(i)) };
}

export function route(p: Loaded, text: string) {
  return { ...about(p), matches: routeProblem(p.router, text).map(({ entry, score }) => ({ score, ...p.router.find((r) => r.id === entry.id)! })) };
}

export function differences(p: Loaded) {
  return {
    ...about(p),
    check: { adapter: p.live.adapter, system: p.live.system, takenAt: p.live.takenAt, error: p.live.error },
    differences: p.live.facts.filter((f) => f.status === 'missing' || f.status === 'mismatch').map((f) => ({ subject: f.subject, status: f.status, detail: f.detail, claim: f.claim, statement: f.claim ? p.claims.get(f.claim)?.statement : undefined })),
    undocumented: p.objects.flatMap((o) => [...o.undocumentedFields.map((f) => ({ object: o.name, kind: 'field', name: f.name, label: f.label })), ...o.automation.filter((a) => a.live === 'undocumented').map((a) => ({ object: o.name, kind: a.kind ?? 'automation', name: a.name }))]),
    notChecked: p.live.facts.filter((f) => f.status === 'not_checked').map((f) => f.subject),
  };
}

/** For a planned change: everything the wiki knows that touches these objects or fields. */
export function impact(p: Loaded, names: string[], client?: string) {
  const out = names
    .map((raw) => raw.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((raw) => {
      const [objPart, fieldPart] = raw.includes('.') ? raw.split('.', 2) : [raw, ''];
      const byObj = p.objects.find((o) => norm(o.name) === norm(objPart) || (o.label && norm(o.label) === norm(objPart)));
      const owner = byObj ?? p.objects.find((o) => o.fields.some((f) => norm(f.name) === norm(raw)));
      const field = fieldPart || (owner && !byObj ? raw : '');
      const subject = field ? `${owner?.name ?? objPart}.${field}` : owner?.name ?? raw;
      const words = [field || owner?.name || raw, ...(field ? [] : owner?.label ? [owner.label] : [])].map(norm);
      // Business words too: a rule says "budget above 5000", not LE_Budget__c.
      const label = field ? owner?.fields.find((f) => norm(f.name) === norm(field))?.label : owner?.label;
      const byLabel = (st: string) => !!label && label.length > 3 && new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es)?\\b`, 'i').test(st);
      const mentions = (c: PackClaim) => c.entities.some((e) => words.includes(norm(e))) || words.some((w) => norm(c.statement).includes(w)) || (isRule(c) && byLabel(c.statement));
      const related = [...p.claims.values()].filter((c) => inScope(c.client, client) && mentions(c));
      const relatedIds = new Set(related.map((c) => c.id));
      return {
        subject,
        found: !!owner,
        object: owner?.name ?? null,
        field: field ? owner?.fields.find((f) => norm(f.name) === norm(field)) ?? { name: field, documented: [], live: 'unknown', detail: 'Not documented in the wiki.' } : null,
        rules: related.filter(isRule).map((c) => ({ claim: c.id, text: c.statement, ...(c.client ? { client: c.client } : {}) })),
        automation: owner?.automation ?? [],
        negatives: p.negatives.filter((n) => relatedIds.has(n.claim) || (owner && !field && owner.negatives.some((x) => x.claim === n.claim))).map((n) => ({ scenario: n.scenario, expected: n.expected, claim: n.claim })),
        issues: p.router.filter((r) => r.objects.some((o) => words.includes(norm(o))) || r.claims.some((c) => relatedIds.has(c))).map((r) => ({ route: r.id, title: r.title })),
        dependents: owner?.impact ?? [],
        live: field ? owner?.fields.find((f) => norm(f.name) === norm(field))?.live ?? 'not documented' : owner?.live ?? 'not documented',
      };
    });
  return { ...about(p, client), impact: out };
}

/** First call of an investigation: what the wiki already knows about this ticket. */
export function brief(p: Loaded, text: string, client?: string) {
  const t = String(text ?? '').slice(0, 4000);
  const named = new Set((t.match(/\b[A-Za-z][A-Za-z0-9_]*__(c|mdt|e)\b/g) ?? []).map((x) => x));
  // Loose stems, so "attendees" finds the label "Attendee".
  const stem = (w: string) => w.replace(/ies$/, 'y').replace(/e?s$/, '').replace(/e+$/, '');
  const words = new Set(tokens(t).map(stem));
  const objects = p.objects
    .filter((o) => named.has(o.name) || o.fields.some((f) => named.has(f.name)) || (o.label && tokens(o.label).every((w) => words.has(stem(w)))))
    .map((o) => ({ name: o.name, label: o.label, module: o.module, live: o.live, fields: o.fields.map((f) => `${f.name} (${f.live})`), automation: o.automation.map((a) => `${a.name}${a.kind ? ` [${a.kind}]` : ''} (${a.live})`), rules: o.rules.slice(0, 6), issues: o.issues.map((i) => i.title), negatives: o.negatives.length }));
  const diff = differences(p);
  const touch = new Set(objects.map((o) => o.name));
  const cards = p.objects.filter((o) => touch.has(o.name));
  return {
    ...about(p, client),
    customisations: client ? cards.flatMap((o) => (o.customisations ?? []).filter((c) => c.client === client).map((c) => ({ object: o.name, ...c }))) : [],
    customisedFor: [...new Set(cards.flatMap((o) => (o.customisations ?? []).map((c) => c.client)))].sort(),
    routes: route(p, t).matches.slice(0, 2),
    objects,
    pages: search(p, t, 4, client).results.map((r) => ({ page: r.page, title: r.title, module: r.module, ...(r.client ? { client: r.client } : {}), claims: r.claims, snippet: r.snippet.slice(0, 600) })),
    differences: diff.differences.filter((d) => !touch.size || [...touch].some((o) => d.subject.startsWith(o)) || p.objects.some((o) => touch.has(o.name) && o.fields.some((f) => d.subject === f.name))),
  };
}

// ---------------------------------------------------------------- read tokens

interface PackToken {
  id: string;
  name: string;
  hash: string;
  createdAt: string;
  createdBy: string;
  lastUsedAt?: string;
  /** read: the pack API (fwp_). notes: may only post release notes (fwn_). Missing means read. */
  scope?: TokenScope;
}
export type TokenScope = 'read' | 'notes';
const PREFIX: Record<TokenScope, string> = { read: 'fwp_', notes: 'fwn_' };
const tokFile = (kbId: string) => kbPath(kbId, 'pack-tokens.json');

export function listTokens(ctx: Ctx, kbId: string) {
  return ctx.store.readJson<PackToken[]>(tokFile(kbId), []).map(({ hash: _h, ...t }) => t);
}
export function createToken(ctx: Ctx, kbId: string, name: string, user: string, scope: TokenScope = 'read'): { id: string; token: string } {
  if (!PREFIX[scope]) throw new HttpError(400, 'scope must be read or notes.');
  const list = ctx.store.readJson<PackToken[]>(tokFile(kbId), []);
  if (list.length >= 50) throw new HttpError(400, 'Too many tokens: remove some first.');
  const token = `${PREFIX[scope]}${crypto.randomBytes(24).toString('base64url')}`;
  const id = crypto.randomBytes(6).toString('hex');
  list.push({ id, name: String(name || 'agent').slice(0, 60), hash: sha256(token), createdAt: new Date().toISOString(), createdBy: user, scope });
  ctx.store.writeJson(tokFile(kbId), list);
  return { id, token };
}
export function revokeToken(ctx: Ctx, kbId: string, id: string): void {
  ctx.store.writeJson(tokFile(kbId), ctx.store.readJson<PackToken[]>(tokFile(kbId), []).filter((t) => t.id !== id));
}
/** True when the bearer token belongs to this knowledge base and has this scope. Records when it was last used (at most once a minute). */
export function checkToken(ctx: Ctx, kbId: string, bearer: string | undefined, scope: TokenScope = 'read'): boolean {
  if (!bearer || !bearer.startsWith(PREFIX[scope]) || bearer.length > 100) return false;
  const h = sha256(bearer);
  const list = ctx.store.readJson<PackToken[]>(tokFile(kbId), []);
  const t = list.find((x) => (x.scope ?? 'read') === scope && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
  if (!t) return false;
  if (!t.lastUsedAt || Date.now() - Date.parse(t.lastUsedAt) > 60_000) {
    t.lastUsedAt = new Date().toISOString();
    ctx.store.writeJson(tokFile(kbId), list);
  }
  return true;
}
