import type { Ctx } from '../context';
import { hashValue } from '../util/hash';
import { sleep } from '../util/misc';
import { redact, redactDeep } from '../util/redact';

/**
 * Model gateway: the ONLY place that talks to a model. Azure OpenAI with a service principal (client
 * credentials) or an API key. Every call:
 *   - checks the knowledge base's monthly token budget first and refuses when it is used up;
 *   - redacts the prompt (tokens, passwords, session ids) before it leaves the server;
 *   - records usage per knowledge base, purpose and user (data/usage/YYYY-MM.jsonl);
 *   - may be cached by its inputs (data/cache/), so re-running an unchanged step costs nothing.
 *
 * Secrets file variables (same names as the other Forge tools):
 *   AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_CHAT_DEPLOYMENT_NAME, OPENAI_API_VERSION,
 *   AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET (service principal)   or   AZURE_OPENAI_API_KEY
 *   optional: AZURE_OPENAI_SCOPE, AZURE_AUTHORITY_HOST
 */

export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export interface Msg {
  role: 'system' | 'user' | 'assistant';
  content: string | Part[] | null;
}
export interface Usage {
  input: number;
  cached: number;
  output: number;
}
export interface CallMeta {
  kbId: string;
  purpose: string;
  user: string;
}
export class BudgetError extends Error {}

interface AzureCfg {
  endpoint: string;
  deployment: string;
  apiVersion: string;
  apiKey?: string;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  scope: string;
  authority: string;
}

function azureCfg(ctx: Ctx): AzureCfg {
  const s = (n: string) => ctx.secret(n);
  const c: AzureCfg = {
    endpoint: (s('AZURE_OPENAI_ENDPOINT') ?? '').replace(/\/+$/, ''),
    deployment: s('AZURE_OPENAI_CHAT_DEPLOYMENT_NAME') ?? s('AZURE_OPENAI_DEPLOYMENT') ?? '',
    apiVersion: s('OPENAI_API_VERSION') ?? s('AZURE_OPENAI_API_VERSION') ?? '2024-10-21',
    apiKey: s('AZURE_OPENAI_API_KEY'),
    tenantId: s('AZURE_TENANT_ID') ?? s('TENANT_ID'),
    clientId: s('AZURE_CLIENT_ID') ?? s('CLIENT_ID'),
    clientSecret: s('AZURE_CLIENT_SECRET') ?? s('CLIENT_SECRET'),
    scope: s('AZURE_OPENAI_SCOPE') ?? 'https://cognitiveservices.azure.com/.default',
    authority: (s('AZURE_AUTHORITY_HOST') ?? 'https://login.microsoftonline.com').replace(/\/+$/, ''),
  };
  const missing = [!c.endpoint && 'AZURE_OPENAI_ENDPOINT', !c.deployment && 'AZURE_OPENAI_CHAT_DEPLOYMENT_NAME', !c.apiKey && !(c.tenantId && c.clientId && c.clientSecret) && 'AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET'].filter(Boolean);
  if (missing.length) throw new Error(`Azure OpenAI is not configured. Missing in the secrets file: ${missing.join(', ')}.`);
  return c;
}

let token: { value: string; until: number } | undefined;
async function authHeaders(c: AzureCfg, force = false): Promise<Record<string, string>> {
  if (c.apiKey) return { 'api-key': c.apiKey };
  if (!force && token && Date.now() < token.until) return { Authorization: `Bearer ${token.value}` };
  const res = await fetch(`${c.authority}/${encodeURIComponent(c.tenantId!)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.clientId!, client_secret: c.clientSecret!, scope: c.scope }),
  }).catch((e) => {
    throw new Error(`Could not reach the Microsoft sign-in service (${(e as Error).message}).`);
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Service principal sign-in failed (${res.status}): ${String(j.error_description || j.error || '').split('\n')[0].slice(0, 300)}`);
  token = { value: j.access_token, until: Date.now() + Math.max(60, (j.expires_in ?? 3600) - 120) * 1000 };
  return { Authorization: `Bearer ${token.value}` };
}

async function azureChat(ctx: Ctx, messages: Msg[], opts: { json?: boolean; maxTokens: number }): Promise<{ text: string; usage: Usage; model: string }> {
  const c = azureCfg(ctx);
  const url = !c.apiVersion || c.apiVersion === 'v1' ? `${c.endpoint}/openai/v1/chat/completions` : `${c.endpoint}/openai/deployments/${encodeURIComponent(c.deployment)}/chat/completions?api-version=${encodeURIComponent(c.apiVersion)}`;
  const body: Record<string, unknown> = { model: c.deployment, messages, max_completion_tokens: opts.maxTokens };
  if (opts.json) body.response_format = { type: 'json_object' };
  let refreshed = false;
  let last = '';
  for (let attempt = 1; attempt <= 5; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders(c)) }, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
    } catch (e) {
      last = (e as Error).message;
      await sleep(1500 * 2 ** (attempt - 1));
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      const j = JSON.parse(text);
      return {
        text: j.choices?.[0]?.message?.content ?? '',
        usage: { input: j.usage?.prompt_tokens ?? 0, cached: j.usage?.prompt_tokens_details?.cached_tokens ?? 0, output: j.usage?.completion_tokens ?? 0 },
        model: j.model ?? c.deployment,
      };
    }
    let msg = text.slice(0, 300);
    try {
      msg = JSON.parse(text).error?.message ?? msg;
    } catch {
      // keep raw
    }
    if (res.status === 401 && !refreshed && !c.apiKey) {
      refreshed = true;
      await authHeaders(c, true);
      continue;
    }
    if ([408, 429, 500, 502, 503, 504].includes(res.status)) {
      last = `${res.status} ${msg}`;
      const ra = Number(res.headers.get('retry-after')) * 1000;
      await sleep(Math.min(ra || 1500 * 2 ** (attempt - 1), 60_000));
      continue;
    }
    if (res.status === 401) throw new Error(`Azure rejected the credentials (401). Check the client secret and that the service principal has the "Cognitive Services OpenAI User" role. ${msg}`);
    if (res.status === 404) throw new Error(`Deployment "${c.deployment}" was not found (404). Check AZURE_OPENAI_CHAT_DEPLOYMENT_NAME, the endpoint and OPENAI_API_VERSION.`);
    throw new Error(`Azure OpenAI error ${res.status}: ${msg}`);
  }
  throw new Error(`The model request failed after 5 attempts. Last error: ${last}`);
}

// ---------- budget and usage ----------

const month = () => new Date().toISOString().slice(0, 7);

export function usage(ctx: Ctx, kbId: string): { limit: number; used: number; left: number } {
  const rows = ctx.store.lines<{ kbId: string; input: number; cached: number; output: number }>(`usage/${month()}.jsonl`);
  const used = rows.filter((r) => r.kbId === kbId).reduce((n, r) => n + r.input - Math.floor(r.cached / 2) + r.output, 0);
  const limit = ctx.cfg.llm.monthlyTokensPerKb;
  return { limit, used, left: Math.max(0, limit - used) };
}

/** One chat call through the budget, redaction and usage recording. */
export async function chat(ctx: Ctx, meta: CallMeta, messages: Msg[], opts: { json?: boolean; maxTokens?: number } = {}): Promise<{ text: string; usage: Usage; model: string }> {
  if (ctx.cfg.llm.provider !== 'azure') throw new Error('No model is configured (llm.provider is not "azure").');
  const b = usage(ctx, meta.kbId);
  if (b.left <= 0) throw new BudgetError(`This knowledge base's model budget for the month is used up (${b.used.toLocaleString()} of ${b.limit.toLocaleString()} tokens).`);
  const clean = messages.map((m) => ({ ...m, content: typeof m.content === 'string' ? redact(m.content) : Array.isArray(m.content) ? m.content.map((p) => (p.type === 'text' ? { ...p, text: redact(p.text) } : p)) : m.content }));
  const r = await azureChat(ctx, clean, { json: opts.json, maxTokens: Math.min(opts.maxTokens ?? ctx.cfg.llm.maxOutputTokens, ctx.cfg.llm.maxOutputTokens) });
  ctx.store.append(`usage/${month()}.jsonl`, { at: new Date().toISOString(), kbId: meta.kbId, purpose: meta.purpose, user: meta.user, model: r.model, ...r.usage });
  return r;
}

/** One JSON answer, optionally cached by its inputs. */
export async function jsonCall<T>(ctx: Ctx, meta: CallMeta, system: string, user: string | Part[], opts: { cache?: boolean; maxTokens?: number } = {}): Promise<{ value: T; cached: boolean }> {
  const key = opts.cache !== false ? hashValue({ v: 1, system, user }) : undefined;
  if (key && ctx.store.exists(`cache/${key.slice(0, 2)}/${key}.json`)) return { value: ctx.store.readJson<{ value: T }>(`cache/${key.slice(0, 2)}/${key}.json`).value, cached: true };
  const r = await chat(ctx, meta, [{ role: 'system', content: system }, { role: 'user', content: user }], { json: true, maxTokens: opts.maxTokens });
  const value = parseJson<T>(r.text);
  if (key) ctx.store.writeJson(`cache/${key.slice(0, 2)}/${key}.json`, { value: redactDeep(value), model: r.model });
  return { value, cached: false };
}

export function parseJson<T>(text: string): T {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(t) as T;
  } catch {
    const s = t.indexOf('{');
    const e = t.lastIndexOf('}');
    if (s >= 0 && e > s) return JSON.parse(t.slice(s, e + 1)) as T;
    throw new Error('The model did not return valid JSON.');
  }
}
