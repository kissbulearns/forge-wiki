import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { roleAtLeast, sessionUser, type Role, type User } from '../auth';
import type { Ctx } from '../context';
import { HttpError, log } from '../util/misc';
import { redact } from '../util/redact';

/**
 * Minimal HTTP framework for the control plane. Plain HTTP is supported for intranet/VPN use (no TLS on
 * the server); the protections that do not depend on TLS are always on:
 *  - optional network allow-list (server.allowedNetworks, CIDR);
 *  - session cookie HttpOnly + SameSite=Strict (+ Secure when server.https is true);
 *  - every state-changing request needs the per-session CSRF token header and a same-origin Origin/Referer;
 *  - strict Content-Security-Policy, no framing, no caching of API answers;
 *  - per-address rate limit; request body size limit.
 * Secrets (Azure, Confluence, Jira, grounding connections) are never sent to the browser: no route returns them.
 */

export interface Req {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
  body: any;
  user: User;
  csrf: string;
  ip: string;
  token?: string;
}

type Handler = (r: Req) => unknown | Promise<unknown>;
interface Route {
  method: string;
  re: RegExp;
  handler: Handler;
  public?: boolean;
  role?: Role;
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

export class Router {
  private routes: Route[] = [];
  private hits = new Map<string, { n: number; reset: number }>();
  private nets: { net: net.BlockList } | undefined;

  constructor(
    private readonly ctx: Ctx,
    private readonly webDir: string,
  ) {
    const list = ctx.cfg.server.allowedNetworks;
    if (list.length) {
      const bl = new net.BlockList();
      for (const cidr of list) {
        const [addr, bits] = cidr.split('/');
        const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
        bl.addSubnet(addr, Number(bits ?? (type === 'ipv4' ? 32 : 128)), type);
      }
      this.nets = { net: bl };
    }
  }

  add(method: string, pattern: string, handler: Handler, opts: { public?: boolean; role?: Role } = {}): void {
    const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, '([^/]+)')}$`);
    this.routes.push({ method, re, handler, ...opts });
  }

  private ip(req: http.IncomingMessage): string {
    let ip = req.socket.remoteAddress ?? '';
    if (this.ctx.cfg.server.trustProxy) ip = String(req.headers['x-forwarded-for'] ?? ip).split(',')[0].trim();
    return ip.replace(/^::ffff:/, '');
  }

  private allowed(ip: string): boolean {
    if (!this.nets) return true;
    if (ip === '127.0.0.1' || ip === '::1') return true;
    return this.nets.net.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
  }

  private headers(res: http.ServerResponse, api: boolean): void {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (api) res.setHeader('Cache-Control', 'no-store');
  }

  cookie(token: string | null, maxAgeMin: number): string {
    const parts = [`fwsid=${token ?? ''}`, 'HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${token ? maxAgeMin * 60 : 0}`];
    if (this.ctx.cfg.server.https) parts.push('Secure');
    return parts.join('; ');
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ip = this.ip(req);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const api = url.pathname.startsWith('/api/');
    this.headers(res, api);
    const json = (status: number, data: unknown) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data ?? null));
    };
    try {
      if (!this.allowed(ip)) throw new HttpError(403, 'Your network address is not allowed to use Forge Wiki.');
      const t = Date.now();
      const h = this.hits.get(ip);
      if (!h || h.reset < t) this.hits.set(ip, { n: 1, reset: t + 60_000 });
      else if (++h.n > 900) throw new HttpError(429, 'Too many requests. Slow down.');
      if (this.hits.size > 10_000) this.hits.clear();

      if (!api) return this.serveStatic(url.pathname, res);
      const route = this.routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!route) throw new HttpError(404, 'Not found.');
      const params = (route.re.exec(url.pathname) ?? []).slice(1).map((p) => decodeURIComponent(p));
      const token = /(?:^|;\s*)fwsid=([^;]+)/.exec(String(req.headers.cookie ?? ''))?.[1];
      let user: User | undefined;
      let csrf = '';
      if (!route.public) {
        const s = sessionUser(this.ctx, token);
        if (!s) throw new HttpError(401, 'Please sign in.');
        user = s.user;
        csrf = s.csrf;
        if (route.role && !roleAtLeast(user.role, route.role)) throw new HttpError(403, route.role === 'admin' ? 'Administrators only.' : 'Your role cannot do this.');
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // Same-origin check: the browser always sends Origin on cross-site POSTs.
        const origin = String(req.headers.origin ?? req.headers.referer ?? '');
        if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-site request refused.');
        if (!route.public && req.headers['x-csrf'] !== csrf) throw new HttpError(403, 'Missing or wrong CSRF token. Reload the page.');
        if (user?.mustChangePassword && !url.pathname.startsWith('/api/me/password') && url.pathname !== '/api/logout') throw new HttpError(403, 'Change your password first.');
      }
      const body = req.method === 'GET' ? undefined : await readBody(req, Math.round(this.ctx.cfg.sources.maxUploadMb * 1.4 + 1) * 1024 * 1024);
      const out = await route.handler({ req, res, url, params, body, user: user!, csrf, ip, token });
      if (!res.headersSent) json(200, out ?? { ok: true });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const msg = redact((e as Error).message || 'Error');
      if (status >= 500) log('error', `${req.method} ${url.pathname}: ${msg}`);
      if (api || status !== 404) json(status, { error: status >= 500 ? `Server error: ${msg}` : msg });
      else this.serveStatic('/', res);
    }
  }

  private serveStatic(p: string, res: http.ServerResponse): void {
    const clean = path.normalize(decodeURIComponent(p)).replace(/^([/\\])+/, '');
    let file = path.join(this.webDir, clean);
    if (!file.startsWith(this.webDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(this.webDir, 'index.html');
    const ext = path.extname(file);
    // no-cache: the browser revalidates on every load, so a new build is picked up at once (the files are small).
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'The request is too large.'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'The request body is not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}
