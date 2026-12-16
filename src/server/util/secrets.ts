import * as fs from 'node:fs';

/**
 * Reads the secrets file: KEY=value lines, # comments, optional quotes. Values in the real environment win,
 * so a Windows service can also be given its secrets as environment variables.
 * Nothing read here is ever logged, sent to the browser or sent to the model.
 */
let cache: { file: string; at: number; vars: Record<string, string> } | undefined;

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export function secrets(file: string): Record<string, string> {
  if (!cache || cache.file !== file || Date.now() - cache.at > 60_000) {
    let vars: Record<string, string> = {};
    try {
      vars = parseEnv(fs.readFileSync(file, 'utf8'));
    } catch {
      // No file: environment only.
    }
    cache = { file, at: Date.now(), vars };
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  return { ...cache.vars, ...env };
}

export function secret(file: string, name: string): string | undefined {
  const v = secrets(file)[name];
  return v && v.trim() ? v.trim() : undefined;
}
