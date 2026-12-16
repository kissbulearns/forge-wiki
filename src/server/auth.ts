import * as crypto from 'node:crypto';
import type { Ctx } from './context';
import { sha256 } from './util/misc';

/**
 * Users and sessions.
 *   viewer  read knowledge bases, pages, the graph; ask the wiki
 *   editor  also: add sources, start / pause / resume runs, decide review items
 *   admin   also: users, connections (Confluence / Jira), settings, promote versions
 * Users live in data/users.json (scrypt hashes). Sessions live in memory: a restart signs everyone out.
 */

export type Role = 'viewer' | 'editor' | 'admin';
const ROLES: Role[] = ['viewer', 'editor', 'admin'];
export const roleAtLeast = (have: Role, need: Role): boolean => ROLES.indexOf(have) >= ROLES.indexOf(need);

export interface User {
  username: string;
  displayName: string;
  role: Role;
  disabled?: boolean;
  mustChangePassword?: boolean;
}
interface StoredUser extends User {
  passwordHash: string;
  createdAt: string;
  lastLoginAt?: string;
}

const FILE = 'users.json';
const N = 16384;
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(password.normalize('NFKC'), salt, 64, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [alg, n, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const h = crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), 64, { N: Number(n), r: 8, p: 1 });
  const want = Buffer.from(hash, 'base64');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}
const DUMMY = hashPassword('not-a-real-password-for-timing');

export function passwordProblem(p: unknown): string | undefined {
  if (typeof p !== 'string' || p.length < 10) return 'A password needs at least 10 characters.';
  if (p.length > 200) return 'The password is too long.';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return 'Use letters and at least one digit.';
  return undefined;
}

const users = (ctx: Ctx): StoredUser[] => ctx.store.readJson<StoredUser[]>(FILE, []);
const saveUsers = (ctx: Ctx, list: StoredUser[]) => ctx.store.writeJson(FILE, list);
const pub = (u: StoredUser): User => ({ username: u.username, displayName: u.displayName, role: u.role, disabled: !!u.disabled, mustChangePassword: !!u.mustChangePassword });

export function listUsers(ctx: Ctx): (User & { lastLoginAt?: string })[] {
  return users(ctx).map((u) => ({ ...pub(u), lastLoginAt: u.lastLoginAt }));
}

export function createUser(ctx: Ctx, u: { username: string; displayName?: string; password: string; role?: Role; mustChange?: boolean }): User {
  if (!/^[A-Za-z0-9._-]{2,40}$/.test(u.username)) throw new Error('A user name is 2-40 letters, digits, dots, dashes or underscores.');
  const problem = passwordProblem(u.password);
  if (problem) throw new Error(problem);
  const list = users(ctx);
  if (list.some((x) => x.username.toLowerCase() === u.username.toLowerCase())) throw new Error(`A user named "${u.username}" already exists.`);
  const rec: StoredUser = { username: u.username, displayName: (u.displayName || u.username).slice(0, 80), role: u.role ?? 'editor', passwordHash: hashPassword(u.password), mustChangePassword: u.mustChange !== false, createdAt: new Date().toISOString() };
  list.push(rec);
  saveUsers(ctx, list);
  return pub(rec);
}

export function updateUser(ctx: Ctx, username: string, patch: { role?: Role; disabled?: boolean; password?: string; mustChange?: boolean }): void {
  const list = users(ctx);
  const u = list.find((x) => x.username.toLowerCase() === username.toLowerCase());
  if (!u) throw new Error('No such user.');
  if (patch.role) u.role = patch.role;
  if (patch.disabled !== undefined) u.disabled = patch.disabled;
  if (patch.password !== undefined) {
    const problem = passwordProblem(patch.password);
    if (problem) throw new Error(problem);
    u.passwordHash = hashPassword(patch.password);
    u.mustChangePassword = patch.mustChange ?? false;
    for (const [k, s] of sessions) if (s.username === u.username) sessions.delete(k);
  }
  saveUsers(ctx, list);
}

const sessions = new Map<string, { username: string; csrf: string; until: number }>();
const failures = new Map<string, { n: number; until: number }>();

export function login(ctx: Ctx, username: string, password: string, ip: string): { token?: string; csrf?: string; user?: User; error?: string } {
  const keys = [`u:${String(username).toLowerCase()}`, `a:${ip}`];
  const t = Date.now();
  for (const k of keys) {
    const f = failures.get(k);
    if (f && f.until > t) return { error: 'Too many failed attempts. Wait a few minutes and try again.' };
  }
  const row = users(ctx).find((x) => x.username.toLowerCase() === String(username).toLowerCase());
  const ok = checkPassword(String(password ?? ''), row?.passwordHash ?? DUMMY) && !!row && !row.disabled;
  if (!ok) {
    for (const k of keys) {
      const f = failures.get(k) ?? { n: 0, until: 0 };
      f.n++;
      if (f.n >= 5) f.until = t + Math.min(15 * 60_000, 30_000 * 2 ** (f.n - 5));
      failures.set(k, f);
    }
    return { error: 'The user name or password is not right.' };
  }
  for (const k of keys) failures.delete(k);
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  sessions.set(sha256(token), { username: row!.username, csrf, until: t + ctx.cfg.server.sessionMinutes * 60_000 });
  const list = users(ctx);
  const me = list.find((x) => x.username === row!.username)!;
  me.lastLoginAt = new Date().toISOString();
  saveUsers(ctx, list);
  return { token, csrf, user: pub(row!) };
}

export function sessionUser(ctx: Ctx, token: string | undefined): { user: User; csrf: string } | undefined {
  if (!token || token.length > 100) return undefined;
  const s = sessions.get(sha256(token));
  if (!s || s.until < Date.now()) return undefined;
  const u = users(ctx).find((x) => x.username === s.username);
  if (!u || u.disabled) return undefined;
  s.until = Date.now() + ctx.cfg.server.sessionMinutes * 60_000;
  return { user: pub(u), csrf: s.csrf };
}

export function logout(token: string | undefined): void {
  if (token) sessions.delete(sha256(token));
}
