import * as crypto from 'node:crypto';
import type { Ctx } from '../context';
import { isSealed, seal, unseal } from '../util/seal';

/**
 * Saved connections: on-premises Atlassian servers (Confluence and Jira Server / Data Center) and, for
 * grounding, Salesforce orgs (read-only).
 * The token is sealed the moment it arrives and is opened only here, when a fetch needs it. No API route
 * returns it (the public view shows only whether one is set).
 *
 * Auth:
 *   bearer  Personal Access Token as "Authorization: Bearer <PAT>" (Server/DC default)
 *   basic   user name + token or password as HTTP Basic (fallback for servers that need it)
 *   client_credentials   Salesforce only: connected-app client id + sealed secret, exchanged for a short-lived
 *           access token of the app's read-only run-as user
 */

export interface Connection {
  id: string;
  kind?: 'atlassian' | 'salesforce';
  name: string;
  /** Salesforce: My Domain URL of the org, e.g. https://example.my.salesforce.com */
  instanceUrl?: string;
  clientId?: string;
  /** Confluence base URL, e.g. https://wiki.example.local or https://jira.example.local/wiki */
  confluenceUrl?: string;
  /** Jira base URL, e.g. https://jira.example.local */
  jiraUrl?: string;
  auth: 'bearer' | 'basic' | 'client_credentials';
  username?: string;
  token?: string;
  createdAt: string;
  createdBy: string;
}
export type PublicConnection = Omit<Connection, 'token'> & { hasToken: boolean };

const FILE = 'connections.json';
const all = (ctx: Ctx): Connection[] => ctx.store.readJson<Connection[]>(FILE, []);

export const publicView = (c: Connection): PublicConnection => {
  const { token, ...rest } = c;
  return { ...rest, hasToken: !!token };
};
export const listConnections = (ctx: Ctx): PublicConnection[] => all(ctx).map(publicView);
export const getConnection = (ctx: Ctx, id: string): PublicConnection | undefined => {
  const c = all(ctx).find((x) => x.id === id);
  return c && publicView(c);
};

const cleanUrl = (u?: string): string | undefined => {
  if (!u?.trim()) return undefined;
  const url = new URL(u.trim());
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Use an http(s) URL.');
  return url.toString().replace(/\/+$/, '');
};

export function saveConnection(ctx: Ctx, input: Partial<Connection> & { name: string }, user: string): PublicConnection {
  const list = all(ctx);
  const existing = input.id ? list.find((x) => x.id === input.id) : undefined;
  const c: Connection = existing ?? { id: crypto.randomBytes(6).toString('hex'), name: '', auth: 'bearer', createdAt: new Date().toISOString(), createdBy: user };
  c.name = String(input.name).slice(0, 80);
  c.kind = input.kind === 'salesforce' ? 'salesforce' : 'atlassian';
  if (c.kind === 'salesforce') {
    c.instanceUrl = cleanUrl(input.instanceUrl);
    if (!c.instanceUrl) throw new Error('Give the org URL (My Domain), e.g. https://example.my.salesforce.com');
    c.confluenceUrl = c.jiraUrl = c.username = undefined;
    c.auth = input.auth === 'client_credentials' ? 'client_credentials' : 'bearer';
    c.clientId = c.auth === 'client_credentials' ? String(input.clientId ?? '').slice(0, 200) : undefined;
  } else {
    c.confluenceUrl = cleanUrl(input.confluenceUrl);
    c.jiraUrl = cleanUrl(input.jiraUrl);
    if (!c.confluenceUrl && !c.jiraUrl) throw new Error('Give a Confluence URL, a Jira URL, or both.');
    c.auth = input.auth === 'basic' ? 'basic' : 'bearer';
    c.username = c.auth === 'basic' ? String(input.username ?? '').slice(0, 120) : undefined;
    c.instanceUrl = c.clientId = undefined;
  }
  if (input.token) c.token = isSealed(input.token) ? input.token : seal(ctx.keys, String(input.token));
  if (!existing) list.push(c);
  ctx.store.writeJson(FILE, list);
  return publicView(c);
}

export function deleteConnection(ctx: Ctx, id: string): void {
  ctx.store.writeJson(
    FILE,
    all(ctx).filter((x) => x.id !== id),
  );
}

/** Authorization header for a connection. Used only by the Atlassian client, never sent to the browser or model. */
export function authHeader(ctx: Ctx, id: string): { header: Record<string, string>; conn: PublicConnection } {
  const c = all(ctx).find((x) => x.id === id);
  if (!c) throw new Error('That connection no longer exists.');
  if (!c.token) return { header: {}, conn: publicView(c) };
  const tok = unseal(ctx.keys, c.token);
  const header = c.auth === 'basic' ? { Authorization: `Basic ${Buffer.from(`${c.username ?? ''}:${tok}`).toString('base64')}` } : { Authorization: `Bearer ${tok}` };
  return { header, conn: publicView(c) };
}

/**
 * Salesforce credentials for the grounding client only: either a bearer access token, or the connected app's
 * client id + secret for the client-credentials exchange. Never sent to the browser or the model.
 */
export function salesforceCredentials(ctx: Ctx, id: string): { conn: PublicConnection; accessToken?: string; clientSecret?: string } {
  const c = all(ctx).find((x) => x.id === id);
  if (!c || c.kind !== 'salesforce') throw new Error('That Salesforce connection no longer exists.');
  if (!c.token) return { conn: publicView(c) };
  const secret = unseal(ctx.keys, c.token);
  return c.auth === 'client_credentials' ? { conn: publicView(c), clientSecret: secret } : { conn: publicView(c), accessToken: secret };
}
