import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * wiki.config.json: everything an operator may change without touching code. Secrets never live here; they
 * live in the secrets file (.env by default) that only the service account can read (Azure service principal),
 * or are sealed in the data folder (Confluence / Jira tokens typed in the UI).
 */
export interface Config {
  /** Where knowledge bases, uploads, keys and usage live. Relative to the config file. */
  dataDir: string;
  /** KEY=value secrets file. Relative to the config file. */
  secretsFile: string;
  server: {
    host: string;
    port: number;
    /** CIDR ranges allowed to reach the site. Empty: everyone who can route to it. */
    allowedNetworks: string[];
    sessionMinutes: number;
    trustProxy: boolean;
    https: boolean;
  };
  llm: {
    /** "azure": Azure OpenAI through the secrets file. "demo": deterministic stand-in, no model at all. */
    provider: 'azure' | 'demo';
    maxOutputTokens: number;
    /** Tokens one knowledge base may use per calendar month. A run pauses when it is reached. */
    monthlyTokensPerKb: number;
    /** Parallel sub-agents per step. */
    parallel: number;
  };
  sources: {
    /** Largest upload accepted, in MB. */
    maxUploadMb: number;
    /** Web crawl: most pages per source. */
    maxPages: number;
    /** Hosts the server may fetch from even if a source does not list them (normally empty). */
    extraAllowedHosts: string[];
    /** Accept self-signed TLS certificates on these hosts only (internal Confluence/Jira). Prefer fixing the CA. */
    insecureTlsHosts: string[];
  };
}

export const defaults: Config = {
  dataDir: 'data',
  secretsFile: '.env',
  server: { host: '0.0.0.0', port: 8090, allowedNetworks: [], sessionMinutes: 480, trustProxy: false, https: false },
  llm: { provider: 'demo', maxOutputTokens: 16000, monthlyTokensPerKb: 20_000_000, parallel: 4 },
  sources: { maxUploadMb: 25, maxPages: 400, extraAllowedHosts: [], insecureTlsHosts: [] },
};

export interface Loaded {
  cfg: Config;
  home: string;
  file: string;
}

function merge<T>(base: T, over: any): T {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return (over ?? base) as T;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
  for (const [k, v] of Object.entries(over)) {
    if (k.startsWith('_')) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && (base as any)?.[k] && typeof (base as any)[k] === 'object' ? merge((base as any)[k], v) : v;
  }
  return out;
}

export function loadConfig(file?: string): Loaded {
  const f = path.resolve(file ?? process.env.FORGEWIKI_CONFIG ?? 'wiki.config.json');
  let raw: any = {};
  if (fs.existsSync(f)) raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  return { cfg: merge(defaults, raw), home: path.dirname(f), file: f };
}

export const resolveIn = (home: string, p: string): string => (path.isAbsolute(p) ? p : path.join(home, p));
