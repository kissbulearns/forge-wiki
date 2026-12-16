import type { Ctx } from '../context';
import { salesforceCredentials } from '../ingest/connections';
import { NetError, safeFetch, type Allow } from '../ingest/net';
import type { Reach } from '../ingest/atlassian';
import type { SysObject, SysSnapshot } from './types';

/**
 * Salesforce org, read-only. Reads structure only (describes, record types, picklists, trigger and flow
 * names), never records. The only non-GET request is the OAuth client-credentials token exchange.
 *
 *   GET /services/data/v60.0/sobjects/<name>/describe
 *   GET /services/data/v60.0/tooling/query?q=SELECT Name, TableEnumOrId FROM ApexTrigger
 *   GET /services/data/v60.0/tooling/query?q=SELECT ApiName, TriggerObjectOrEventLabel FROM FlowDefinitionView ...
 */

const API = '/services/data/v60.0';
const allowFor = (base: string): Allow => ({ hosts: [new URL(base).hostname] });

async function accessToken(ctx: Ctx, connId: string): Promise<{ base: string; token: string | null; reach?: Reach }> {
  const cred = salesforceCredentials(ctx, connId);
  const base = cred.conn.instanceUrl!;
  if (cred.accessToken) return { base, token: cred.accessToken };
  if (!cred.clientSecret || !cred.conn.clientId) return { base, token: null, reach: 'authentication_required' };
  try {
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: cred.conn.clientId, client_secret: cred.clientSecret }).toString();
    const r = await safeFetch(`${base}/services/oauth2/token`, allowFor(base), { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, insecureHosts: ctx.cfg.sources.insecureTlsHosts });
    if (r.status !== 200) return { base, token: null, reach: r.status === 400 || r.status === 401 ? 'authentication_required' : 'service_unavailable' };
    return { base, token: String(JSON.parse(r.body.toString('utf8')).access_token ?? '') || null };
  } catch (e) {
    if (e instanceof NetError) return { base, token: null, reach: e.kind === 'redirected_outside_allowlist' ? 'redirected_outside_allowlist' : 'unreachable' };
    throw e;
  }
}

async function getJson(ctx: Ctx, base: string, token: string, path: string): Promise<{ status: number; json: any; reach: Reach }> {
  try {
    const r = await safeFetch(`${base}${path}`, allowFor(base), { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, insecureHosts: ctx.cfg.sources.insecureTlsHosts });
    const json = /json/.test(r.contentType) ? JSON.parse(r.body.toString('utf8')) : null;
    const reach: Reach = r.status >= 200 && r.status < 300 ? (json ? 'reachable' : 'authentication_required') : r.status === 401 ? 'authentication_required' : r.status === 403 ? 'permission_denied' : r.status === 404 ? 'not_found' : 'service_unavailable';
    return { status: r.status, json, reach };
  } catch (e) {
    if (e instanceof NetError) return { status: 0, json: null, reach: e.kind === 'redirected_outside_allowlist' ? 'redirected_outside_allowlist' : 'unreachable' };
    throw e;
  }
}

export async function testSalesforce(ctx: Ctx, connId: string): Promise<{ salesforce: Reach }> {
  const t = await accessToken(ctx, connId);
  if (!t.token) return { salesforce: t.reach ?? 'authentication_required' };
  return { salesforce: (await getJson(ctx, t.base, t.token, `${API}/limits`)).reach };
}

/** Describe the named objects (and nothing else), plus trigger and flow names. */
export async function salesforceSnapshot(ctx: Ctx, connId: string, objects: string[], onObject?: (name: string, ok: boolean) => void): Promise<SysSnapshot> {
  const t = await accessToken(ctx, connId);
  if (!t.token) throw new Error(`Salesforce connection: ${t.reach ?? 'no token'}. Test the connection under Connections.`);
  // Check access before reading anything: an expired token must not look like an empty org.
  const probe = await getJson(ctx, t.base, t.token, `${API}/limits`);
  if (probe.reach !== 'reachable') throw new Error(`Salesforce connection: ${probe.reach}. Test the connection under Connections.`);
  const out: SysObject[] = [];
  const unreadable: string[] = [];
  for (const name of objects) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(name)) continue;
    const r = await getJson(ctx, t.base, t.token, `${API}/sobjects/${encodeURIComponent(name)}/describe`);
    if (r.reach !== 'reachable') {
      if (r.reach !== 'not_found') unreadable.push(`${name} (${r.reach})`);
      onObject?.(name, false);
      continue;
    }
    const d = r.json;
    out.push({
      name: String(d.name),
      label: d.label,
      fields: (d.fields ?? []).map((f: any) => ({ name: String(f.name), label: f.label, type: String(f.type), referenceTo: f.referenceTo?.length ? f.referenceTo.map(String) : undefined, picklist: f.picklistValues?.length ? f.picklistValues.filter((v: any) => v.active !== false).map((v: any) => String(v.value)) : undefined })),
      recordTypes: (d.recordTypeInfos ?? []).filter((x: any) => !x.master && x.name !== 'Master').map((x: any) => String(x.name)),
    });
    onObject?.(name, true);
  }
  const automation: SysSnapshot['automation'] = [];
  const q = async (soql: string) => (await getJson(ctx, t.base, t.token!, `${API}/tooling/query?q=${encodeURIComponent(soql)}`)).json?.records ?? [];
  for (const x of await q('SELECT Name, TableEnumOrId FROM ApexTrigger')) automation.push({ name: String(x.Name), kind: 'trigger', object: x.TableEnumOrId });
  for (const x of await q("SELECT ApiName, TriggerObjectOrEventLabel FROM FlowDefinitionView WHERE IsActive = true")) automation.push({ name: String(x.ApiName), kind: 'flow', object: x.TriggerObjectOrEventLabel ?? undefined });
  const host = new URL(t.base).hostname;
  return { adapter: 'salesforce', system: `Salesforce org (${/sandbox|--/.test(host) ? 'sandbox' : 'org'} ${host})`, takenAt: new Date().toISOString(), objects: out, automation, unreadable };
}
