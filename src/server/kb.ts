import * as crypto from 'node:crypto';
import type { Ctx } from './context';
import type { KbGrounding } from './grounding/types';
import { slugify } from './ingest/sections';
import { HttpError } from './util/misc';

/**
 * Knowledge bases and their sources.
 *
 * A knowledge base covers one product (scope "product", with modules) or one module of a product (scope
 * "module"). Each time material is processed is a wave; waves are kept forever, so knowledge can be
 * versioned and compared.
 *
 * Folder layout under data/kb/<kbId>/:
 *   kb.json                    the knowledge base
 *   sources.json               every source ever added (files, web, Confluence, Jira)
 *   uploads/<sourceId>/<file>  uploaded files as received
 *   raw/captures/...           immutable captures (exact bytes + capture record)
 *   raw/normalized/...         Markdown + sections + report per capture
 *   waves/<waveId>/...         run state, registers, gates, exits of one wave
 *   pages/<pageId>/...         page record + every revision
 *   graph/...                  graph candidates per wave + the active graph
 *   map/<waveId>/...           stage 3: glossaries, playbooks, page gaps
 *   deep/<waveId>/...          stage 4: structure maps, live check, coverage, dependencies, negative cases
 *   grounding/schema/<file>    uploaded schema file for the live check (structure only)
 *   active/stage<N>.json       activation markers, written last by a passing stage
 */

export type Platform = 'salesforce' | 'dotnet' | 'java' | 'web' | 'other';
export interface Kb {
  id: string;
  name: string;
  product: string;
  scope: 'product' | 'module';
  /** For scope "module": the module. For scope "product": the modules known so far. */
  modules: string[];
  /** Clients that have their own customisation sources (see Source.client). */
  clients?: string[];
  platform: Platform;
  /** Optional live check in stage 4 (read-only). Absent means none configured. */
  grounding?: KbGrounding;
  description: string;
  createdAt: string;
  createdBy: string;
}

export type Authority = 'official' | 'internal' | 'tickets' | 'notes';
interface SourceBase {
  id: string;
  label: string;
  module: string;
  authority: Authority;
  addedAt: string;
  addedBy: string;
  /** Removed sources stay listed (waves refer to them) but are not used in new waves. */
  retired?: boolean;
  /**
   * What the source describes: absent means the base product; a name means that client's customisation
   * (for example a Confluence space with one client's configuration). Client facts never become "how the
   * product works": they get their own pages, labelled, and stay out of the base-product views.
   */
  client?: string;
  /** Sent by another tool (a release note from Forge Orgsmith). ref is the sender's id: a newer note with the same ref replaces the older. */
  origin?: { tool: string; ref: string; system?: string; at: string };
}
export type Source =
  | (SourceBase & { kind: 'file'; fileName: string; mime: string; size: number; sha256: string; /** Caption or context, e.g. for a screenshot. */ notes?: string })
  | (SourceBase & { kind: 'url'; url: string; maxDepth: number; pathPrefix?: string })
  | (SourceBase & { kind: 'confluence'; connectionId: string; rootIds: string[]; spaces: string[]; maxDepth: number })
  /** Jira holds implementation work (stories, tasks, epics), not incidents. epicField: the custom field id of the epic link, if the site uses one. */
  | (SourceBase & { kind: 'jira'; connectionId: string; jql: string; max: number; epicField?: string });

const kbPath = (id: string, ...rest: string[]) => ['kb', id, ...rest].join('/');
export { kbPath };

export function listKbs(ctx: Ctx): Kb[] {
  return ctx.store
    .list('kb')
    .filter((id) => ctx.store.exists('kb', id, 'kb.json'))
    .map((id) => ctx.store.readJson<Kb>(kbPath(id, 'kb.json')));
}

export function getKb(ctx: Ctx, id: string): Kb {
  if (!/^[a-z0-9-]{2,64}$/.test(id) || !ctx.store.exists('kb', id, 'kb.json')) throw new HttpError(404, 'No such knowledge base.');
  return ctx.store.readJson<Kb>(kbPath(id, 'kb.json'));
}

export function createKb(ctx: Ctx, input: Partial<Kb>, user: string): Kb {
  const name = String(input.name ?? '').trim();
  const product = String(input.product ?? '').trim();
  if (!name || !product) throw new HttpError(400, 'Give the knowledge base a name and a product.');
  const scope = input.scope === 'module' ? 'module' : 'product';
  const modules = (input.modules ?? []).map((m) => String(m).trim()).filter(Boolean);
  if (scope === 'module' && modules.length !== 1) throw new HttpError(400, 'A module knowledge base names exactly one module.');
  let id = slugify(name).slice(0, 48);
  while (ctx.store.exists('kb', id)) id = `${slugify(name).slice(0, 40)}-${crypto.randomBytes(2).toString('hex')}`;
  const kb: Kb = { id, name: name.slice(0, 100), product: product.slice(0, 100), scope, modules, platform: (['salesforce', 'dotnet', 'java', 'web', 'other'] as Platform[]).includes(input.platform as Platform) ? (input.platform as Platform) : 'other', description: String(input.description ?? '').slice(0, 2000), createdAt: new Date().toISOString(), createdBy: user };
  ctx.store.writeJson(kbPath(id, 'kb.json'), kb);
  ctx.store.writeJson(kbPath(id, 'sources.json'), []);
  return kb;
}

export function saveKb(ctx: Ctx, kb: Kb): void {
  ctx.store.writeJson(kbPath(kb.id, 'kb.json'), kb);
}

export function listSources(ctx: Ctx, kbId: string): Source[] {
  return ctx.store.readJson<Source[]>(kbPath(kbId, 'sources.json'), []);
}

export function addSource(ctx: Ctx, kb: Kb, input: any, user: string, file?: { name: string; bytes: Buffer; mime: string }): Source {
  const id = `s-${crypto.randomBytes(5).toString('hex')}`;
  const module = String(input.module ?? '').trim() || (kb.scope === 'module' ? kb.modules[0] : 'General');
  const client = String(input.client ?? '').trim().slice(0, 60) || undefined;
  if (client && !/^[\p{L}\p{N} .&'()-]+$/u.test(client)) throw new HttpError(400, 'A client name may use letters, digits, spaces and . & \' ( ) -');
  const base = { id, ...(client ? { client } : {}), label: String(input.label ?? '').slice(0, 120), module: module.slice(0, 60), authority: (['official', 'internal', 'tickets', 'notes'].includes(input.authority) ? input.authority : 'official') as Authority, addedAt: new Date().toISOString(), addedBy: user };
  let src: Source;
  switch (input.kind) {
    case 'file': {
      if (!file) throw new HttpError(400, 'No file was sent.');
      const safe = file.name.replace(/[^A-Za-z0-9._ -]/g, '_').slice(-120) || 'upload';
      if (file.bytes.length > ctx.cfg.sources.maxUploadMb * 1024 * 1024) throw new HttpError(413, `Files over ${ctx.cfg.sources.maxUploadMb} MB are not accepted.`);
      if (/\.(exe|dll|bat|cmd|ps1|sh|js|vbs|msi|zip|7z|rar|docm|xlsm)$/i.test(safe)) throw new HttpError(400, 'Executables, scripts, archives and macro-enabled Office files are not accepted.');
      ctx.store.write(kbPath(kb.id, 'uploads', id, safe), file.bytes);
      src = { ...base, kind: 'file', label: base.label || safe, fileName: safe, mime: file.mime, size: file.bytes.length, notes: String(input.notes ?? '').slice(0, 4000) || undefined, sha256: crypto.createHash('sha256').update(file.bytes).digest('hex') };
      break;
    }
    case 'url': {
      const u = new URL(String(input.url));
      if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, 'Use an http(s) URL.');
      src = { ...base, kind: 'url', label: base.label || u.hostname + u.pathname, url: u.toString(), maxDepth: Math.max(0, Math.min(4, Number(input.maxDepth ?? 1))), pathPrefix: String(input.pathPrefix ?? '').trim() || undefined };
      break;
    }
    case 'confluence': {
      const rootIds = String(input.rootIds ?? '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));
      if (!rootIds.length) throw new HttpError(400, 'Give at least one Confluence page id (the number in the page URL).');
      const spaces = String(input.spaces ?? '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      src = { ...base, kind: 'confluence', label: base.label || `Confluence ${spaces.join(',') || ''} ${rootIds.join(',')}`.trim(), connectionId: String(input.connectionId), rootIds, spaces, maxDepth: Math.max(0, Math.min(6, Number(input.maxDepth ?? 3))) };
      break;
    }
    case 'jira': {
      const jql = String(input.jql ?? '').trim();
      if (!jql) throw new HttpError(400, 'Give a JQL query, for example: project = ABC AND issuetype in (Epic, Story, Task) AND component = "Events"');
      const epicField = String(input.epicField ?? '').trim();
      if (epicField && !/^customfield_\d{1,8}$/.test(epicField)) throw new HttpError(400, 'The epic link field is a custom field id such as customfield_10008.');
      src = { ...base, kind: 'jira', label: base.label || `Jira: ${jql.slice(0, 60)}`, connectionId: String(input.connectionId), jql, max: Math.max(1, Math.min(500, Number(input.max ?? 100))), authority: 'tickets', ...(epicField ? { epicField } : {}) };
      break;
    }
    default:
      throw new HttpError(400, 'Unknown source kind.');
  }
  const list = listSources(ctx, kb.id);
  list.push(src);
  ctx.store.writeJson(kbPath(kb.id, 'sources.json'), list);
  let changed = false;
  if (kb.scope === 'product' && !kb.modules.includes(src.module)) {
    kb.modules.push(src.module);
    changed = true;
  }
  if (src.client && !(kb.clients ?? []).includes(src.client)) {
    kb.clients = [...(kb.clients ?? []), src.client].sort();
    changed = true;
  }
  if (changed) saveKb(ctx, kb);
  return src;
}

export function retireSource(ctx: Ctx, kbId: string, sourceId: string, retired: boolean): void {
  const list = listSources(ctx, kbId);
  const s = list.find((x) => x.id === sourceId);
  if (!s) throw new HttpError(404, 'No such source.');
  s.retired = retired;
  ctx.store.writeJson(kbPath(kbId, 'sources.json'), list);
}
