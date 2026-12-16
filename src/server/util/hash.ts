import * as crypto from 'node:crypto';

/**
 * Hashing profile used for every identity and tamper-evidence value in Forge Wiki:
 *   - structured data: every string NFC-normalised, keys sorted (canonical JSON), then SHA-256;
 *   - raw captures: SHA-256 of the exact bytes, no normalisation.
 * Short ids are the first 32 hex characters of the full hash; the full hash is always kept next to them.
 */

function nfc(v: unknown): unknown {
  if (typeof v === 'string') return v.normalize('NFC');
  if (Array.isArray(v)) return v.map(nfc);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k.normalize('NFC')] = nfc(x);
    return o;
  }
  return v;
}

export function canonical(v: unknown): string {
  const n = nfc(v);
  const enc = (x: unknown): string => {
    if (Array.isArray(x)) return `[${x.map(enc).join(',')}]`;
    if (x && typeof x === 'object')
      return `{${Object.keys(x)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${enc((x as any)[k])}`)
        .join(',')}}`;
    if (typeof x === 'number' && !Number.isFinite(x)) return 'null';
    return JSON.stringify(x ?? null);
  };
  return enc(n);
}

export const hashBytes = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');
export const hashValue = (v: unknown): string => hashBytes(canonical(v));
export const shortId = (full: string): string => full.slice(0, 32);
/** Identity envelope: a short id plus the full hash it came from. */
export function identity(kind: string, fields: Record<string, unknown>): { id: string; hash: string } {
  const hash = hashValue({ kind, ...fields });
  return { id: shortId(hash), hash };
}
/** Hash of a record without its own hash field (for self-describing snapshots). */
export function selfHash(rec: Record<string, unknown>, field = 'hash'): string {
  const { [field]: _drop, ...rest } = rec;
  return hashValue(rest);
}
