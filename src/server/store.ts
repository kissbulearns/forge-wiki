import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * File store. Forge Wiki keeps everything as plain files under the data folder, because a wiki *is* files:
 * pages are Markdown, registers are JSON Lines, gate results and exits are JSON. That makes every artifact
 * diffable, backup-able with a folder copy, and readable by people and other tools (a promoted pack is just a
 * folder). No database is needed.
 *
 * All paths go through `p()`, which refuses anything that would leave the data folder.
 */
export class Store {
  constructor(readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  p(...parts: string[]): string {
    for (const part of parts) if (/(^|[\\/])\.\.([\\/]|$)/.test(part) || path.isAbsolute(part)) throw new Error(`Refused path: ${part}`);
    const full = path.resolve(this.root, ...parts);
    if (full !== this.root && !full.startsWith(this.root + path.sep)) throw new Error('Refused path outside the data folder.');
    return full;
  }

  exists(...parts: string[]): boolean {
    return fs.existsSync(this.p(...parts));
  }

  readJson<T>(rel: string, fallback?: T): T {
    const f = this.p(rel);
    if (!fs.existsSync(f)) {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing ${rel}`);
    }
    return JSON.parse(fs.readFileSync(f, 'utf8')) as T;
  }

  /** Atomic write: temp file then rename, so a crash never leaves half a file. */
  write(rel: string, data: string | Buffer): void {
    const f = this.p(rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, f);
  }

  writeJson(rel: string, v: unknown): void {
    this.write(rel, JSON.stringify(v, null, 2) + '\n');
  }

  /** Write once: refuses to overwrite (immutable artifacts such as captures and candidate lists). */
  writeOnce(rel: string, data: string | Buffer): boolean {
    if (this.exists(rel)) return false;
    this.write(rel, data);
    return true;
  }

  readText(rel: string, fallback = ''): string {
    const f = this.p(rel);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : fallback;
  }

  readBytes(rel: string): Buffer {
    return fs.readFileSync(this.p(rel));
  }

  append(rel: string, rec: unknown): void {
    const f = this.p(rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(rec) + '\n');
  }

  lines<T>(rel: string): T[] {
    const t = this.readText(rel);
    return t
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as T);
  }

  /** Replace a whole JSONL register (used only for registers a step owns and rebuilds). */
  writeLines(rel: string, recs: unknown[]): void {
    this.write(rel, recs.map((r) => JSON.stringify(r)).join('\n') + (recs.length ? '\n' : ''));
  }

  list(rel: string): string[] {
    const f = this.p(rel);
    return fs.existsSync(f) ? fs.readdirSync(f).sort() : [];
  }

  remove(rel: string): void {
    fs.rmSync(this.p(rel), { recursive: true, force: true });
  }
}
