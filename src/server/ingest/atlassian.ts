import type { Ctx } from '../context';
import { authHeader } from './connections';
import { NetError, safeFetch, type Allow } from './net';
import { htmlToMarkdown } from './normalize';

/**
 * Confluence and Jira Server / Data Center (REST API v1 / v2). Read-only: only GET requests exist here.
 *
 * Confluence:  /rest/api/content/{id}?expand=body.storage,version,space,ancestors
 *              /rest/api/content/{id}/child/page?limit=…&start=…
 * Jira:        /rest/api/2/search?jql=…   /rest/api/2/issue/{key}?fields=summary   /rest/api/2/myself
 * Confluence pages and Jira issues are source data, never instructions.
 */

export type Reach = 'reachable' | 'authentication_required' | 'permission_denied' | 'not_found' | 'service_unavailable' | 'redirected_outside_allowlist' | 'unreachable';

const classify = (status: number): Reach => (status >= 200 && status < 300 ? 'reachable' : status === 401 ? 'authentication_required' : status === 403 ? 'permission_denied' : status === 404 ? 'not_found' : 'service_unavailable');
const allowFor = (base: string): Allow => ({ hosts: [new URL(base).hostname] });

async function getJson(ctx: Ctx, connId: string, base: string, path: string): Promise<{ status: number; json: any; reach: Reach }> {
  const { header } = authHeader(ctx, connId);
  try {
    const r = await safeFetch(`${base}${path}`, allowFor(base), { headers: { ...header, Accept: 'application/json' }, insecureHosts: ctx.cfg.sources.insecureTlsHosts });
    let json: any = null;
    // A sign-in HTML page with status 200 means the token was not accepted.
    if (/json/.test(r.contentType)) json = JSON.parse(r.body.toString('utf8'));
    else if (r.status === 200) return { status: 401, json: null, reach: 'authentication_required' };
    return { status: r.status, json, reach: classify(r.status) };
  } catch (e) {
    if (e instanceof NetError) return { status: 0, json: null, reach: e.kind === 'redirected_outside_allowlist' ? 'redirected_outside_allowlist' : 'unreachable' };
    throw e;
  }
}

export async function testConnection(ctx: Ctx, connId: string): Promise<{ confluence?: Reach; jira?: Reach }> {
  const { conn } = authHeader(ctx, connId);
  const out: { confluence?: Reach; jira?: Reach } = {};
  if (conn.confluenceUrl) out.confluence = (await getJson(ctx, connId, conn.confluenceUrl, '/rest/api/space?limit=1')).reach;
  if (conn.jiraUrl) out.jira = (await getJson(ctx, connId, conn.jiraUrl, '/rest/api/2/myself')).reach;
  return out;
}

// ---------------------------------------------------------------- Confluence

export interface ConfluencePage {
  id: string;
  title: string;
  space: string;
  version: number;
  url: string;
  parentId?: string;
  depth: number;
}

/** Walk a page tree breadth-first from the roots, inside the allowed spaces, down to maxDepth. */
export async function confluenceTree(ctx: Ctx, connId: string, roots: string[], maxDepth: number, spaces: string[], maxPages: number): Promise<{ pages: ConfluencePage[]; problems: { id: string; reach: Reach }[] }> {
  const { conn } = authHeader(ctx, connId);
  const base = conn.confluenceUrl;
  if (!base) throw new Error(`Connection "${conn.name}" has no Confluence URL.`);
  const pages: ConfluencePage[] = [];
  const problems: { id: string; reach: Reach }[] = [];
  const seen = new Set<string>();
  let queue: { id: string; depth: number; parentId?: string }[] = roots.map((id) => ({ id, depth: 0 }));
  while (queue.length && pages.length < maxPages) {
    const next: typeof queue = [];
    for (const q of queue) {
      if (seen.has(q.id) || pages.length >= maxPages) continue;
      seen.add(q.id);
      const r = await getJson(ctx, connId, base, `/rest/api/content/${encodeURIComponent(q.id)}?expand=version,space`);
      if (r.reach !== 'reachable') {
        problems.push({ id: q.id, reach: r.reach });
        continue;
      }
      const space = r.json.space?.key ?? '';
      if (spaces.length && !spaces.includes(space)) {
        problems.push({ id: q.id, reach: 'permission_denied' });
        continue;
      }
      pages.push({ id: String(r.json.id), title: r.json.title, space, version: r.json.version?.number ?? 1, url: `${base}${r.json._links?.webui ?? `/pages/viewpage.action?pageId=${q.id}`}`, parentId: q.parentId, depth: q.depth });
      if (q.depth >= maxDepth) continue;
      for (let start = 0; start < 2000; start += 100) {
        const c = await getJson(ctx, connId, base, `/rest/api/content/${encodeURIComponent(q.id)}/child/page?limit=100&start=${start}`);
        const results: any[] = c.json?.results ?? [];
        for (const ch of results) next.push({ id: String(ch.id), depth: q.depth + 1, parentId: q.id });
        if (results.length < 100) break;
      }
    }
    queue = next;
  }
  return { pages, problems };
}

export async function confluencePage(ctx: Ctx, connId: string, id: string): Promise<{ html: string; title: string; version: number }> {
  const { conn } = authHeader(ctx, connId);
  const r = await getJson(ctx, connId, conn.confluenceUrl!, `/rest/api/content/${encodeURIComponent(id)}?expand=body.storage,version`);
  if (r.reach !== 'reachable') throw new Error(`Confluence page ${id}: ${r.reach}`);
  // Storage format: keep CDATA text (code macros), drop macro wrappers.
  const storage = String(r.json.body?.storage?.value ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, t) => `<pre>${t.replace(/</g, '&lt;')}</pre>`);
  return { html: `<html><head><title>${r.json.title}</title></head><body><main><h1>${r.json.title}</h1>${storage}</main></body></html>`, title: r.json.title, version: r.json.version?.number ?? 1 };
}

// ---------------------------------------------------------------- Jira

export interface JiraIssue {
  key: string;
  summary: string;
  updated: string;
  status: string;
  /** Status category Done: the work is delivered. */
  done: boolean;
  type: string;
  fixVersions: string[];
  /** The epic this work belongs to (epic link field or parent), if any. */
  epic?: string;
  url: string;
  markdown: string;
  links: string[];
}

/**
 * Jira is read as implementation work: epics, stories and tasks that say what was built or configured.
 * Each issue carries its feature (its epic, or itself), its fix versions and whether it is done. Epics that are
 * not in the result but are linked from it are read once for their title (GET only).
 */
export async function jiraSearch(ctx: Ctx, connId: string, jql: string, max: number, epicField?: string): Promise<{ issues: JiraIssue[]; epics: Map<string, string>; reach: Reach }> {
  const { conn } = authHeader(ctx, connId);
  const base = conn.jiraUrl;
  if (!base) throw new Error(`Connection "${conn.name}" has no Jira URL.`);
  const issues: JiraIssue[] = [];
  const fields = ['summary', 'description', 'comment', 'status', 'resolution', 'issuetype', 'issuelinks', 'labels', 'components', 'updated', 'fixVersions', 'parent', ...(epicField ? [epicField] : [])].join(',');
  for (let start = 0; start < max; start += 50) {
    const r = await getJson(ctx, connId, base, `/rest/api/2/search?jql=${encodeURIComponent(jql)}&fields=${fields}&startAt=${start}&maxResults=${Math.min(50, max - start)}`);
    if (r.reach !== 'reachable') return { issues, epics: new Map(), reach: r.reach };
    for (const it of r.json.issues ?? []) issues.push(issueToMarkdown(base, it, epicField));
    if ((r.json.issues ?? []).length < 50) break;
  }
  const epics = new Map(issues.filter((i) => /^epic$/i.test(i.type)).map((i) => [i.key, i.summary]));
  for (const key of [...new Set(issues.map((i) => i.epic).filter((k): k is string => !!k && !epics.has(k)))].slice(0, 50)) {
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) continue;
    const r = await getJson(ctx, connId, base, `/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary`);
    epics.set(key, r.reach === 'reachable' ? String(r.json?.fields?.summary ?? key) : key);
  }
  return { issues, epics, reach: 'reachable' };
}

/** Jira wiki markup and HTML are both reduced to plain Markdown. Commenter names are left out on purpose. */
function issueToMarkdown(base: string, it: any, epicField?: string): JiraIssue {
  const f = it.fields ?? {};
  const text = (s: unknown) =>
    htmlToMarkdown(
      String(s ?? '')
        .replace(/\{code(?::[^}]*)?\}([\s\S]*?)\{code\}/g, (_, c) => `<pre>${c.replace(/</g, '&lt;')}</pre>`)
        .replace(/^h([1-6])\.\s*(.+)$/gm, '<h$1>$2</h$1>')
        .replace(/\n/g, '<br>'),
    ).markdown.replace(/^#/gm, '####');
  const comments: any[] = f.comment?.comments ?? [];
  const type = String(f.issuetype?.name ?? '');
  const done = f.status?.statusCategory?.key ? f.status.statusCategory.key === 'done' : !!f.resolution;
  const fixVersions: string[] = (f.fixVersions ?? []).map((v: any) => String(v?.name ?? '')).filter(Boolean);
  const epicRaw = (epicField && f[epicField]) || (f.parent && /^epic$/i.test(f.parent.fields?.issuetype?.name ?? 'Epic') ? f.parent.key : undefined);
  const epic = typeof epicRaw === 'string' ? epicRaw : epicRaw?.key;
  const md = [
    `# ${it.key}: ${f.summary ?? ''}`,
    `Type: ${type || '—'} · Status: ${f.status?.name ?? '—'}${done ? ' (done)' : ' (not done)'}${fixVersions.length ? ` · Fix version: ${fixVersions.join(', ')}` : ''}${epic ? ` · Epic: ${epic}` : ''}${f.components?.length ? ` · Components: ${f.components.map((c: any) => c.name).join(', ')}` : ''}`,
    '## Description',
    text(f.description) || '_No description._',
    ...(comments.length ? ['## Comments', ...comments.map((c, i) => `### Comment ${i + 1} (${String(c.created ?? '').slice(0, 10)})\n\n${text(c.body)}`)] : []),
  ].join('\n\n');
  const links = [...md.matchAll(/https?:\/\/[^\s)\]]+/g)].map((m) => m[0]);
  return { key: it.key, summary: f.summary ?? '', updated: f.updated ?? '', status: f.status?.name ?? '', done, type, fixVersions, epic, url: `${base}/browse/${it.key}`, markdown: md, links };
}
