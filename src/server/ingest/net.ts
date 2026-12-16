import * as http from 'node:http';
import * as https from 'node:https';

/**
 * The only way Forge Wiki fetches anything from the network for a source.
 *  - Every URL (including each redirect hop) must be on the source's allow-list, or the fetch is refused.
 *  - At most 5 redirects; an Authorization header is never forwarded to another origin.
 *  - TLS is verified, except on hosts an administrator listed in sources.insecureTlsHosts (internal servers
 *    with a private CA; better: install the CA with NODE_EXTRA_CA_CERTS).
 *  - Responses are capped in size. Nothing fetched is ever executed: it is data.
 */

export interface Allow {
  hosts: string[];
  /** Optional path prefixes per host; empty: the whole host. */
  pathPrefixes?: string[];
}
export interface FetchResult {
  status: number;
  url: string;
  contentType: string;
  body: Buffer;
}
export class NetError extends Error {
  constructor(
    readonly kind: 'redirected_outside_allowlist' | 'not_allowed' | 'unreachable' | 'too_large',
    message: string,
  ) {
    super(message);
  }
}

export function allowed(url: URL, allow: Allow): boolean {
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  const host = url.hostname.toLowerCase();
  if (!allow.hosts.map((h) => h.toLowerCase()).includes(host)) return false;
  if (!allow.pathPrefixes?.length) return true;
  return allow.pathPrefixes.some((p) => url.pathname.startsWith(p));
}

function once(url: URL, headers: Record<string, string>, insecure: boolean, maxBytes: number, method = 'GET', body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method, headers: { 'User-Agent': 'ForgeWiki/0.1', Accept: '*/*', ...headers }, timeout: 60_000, rejectUnauthorized: !insecure }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy();
          reject(new NetError('too_large', `The response from ${url.host} is larger than ${Math.round(maxBytes / 1e6)} MB.`));
        } else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (e) => reject(new NetError('unreachable', `Could not reach ${url.host}: ${e.message}`)));
    if (body) req.write(body);
    req.end();
  });
}

export async function safeFetch(rawUrl: string, allow: Allow, opts: { headers?: Record<string, string>; insecureHosts?: string[]; maxBytes?: number; method?: string; body?: string } = {}): Promise<FetchResult> {
  let url = new URL(rawUrl);
  if (!allowed(url, allow)) throw new NetError('not_allowed', `${url.host}${url.pathname} is not on this source's allow-list.`);
  const origin = url.origin;
  for (let hop = 0; hop <= 5; hop++) {
    const headers = { ...(opts.headers ?? {}) };
    if (url.origin !== origin) delete headers.Authorization;
    const r = await once(url, headers, (opts.insecureHosts ?? []).includes(url.hostname), opts.maxBytes ?? 30e6, hop === 0 ? opts.method : 'GET', hop === 0 ? opts.body : undefined);
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location) {
      const next = new URL(r.headers.location, url);
      if (!allowed(next, allow)) throw new NetError('redirected_outside_allowlist', `${url.host} redirected to ${next.host}, which is not on the allow-list (often a sign-in page).`);
      url = next;
      continue;
    }
    return { status: r.status, url: url.toString(), contentType: String(r.headers['content-type'] ?? ''), body: r.body };
  }
  throw new NetError('redirected_outside_allowlist', 'Too many redirects.');
}
