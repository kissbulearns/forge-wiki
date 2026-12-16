import { squash } from '../ingest/sections';
import type { Check, Gate, Verdict } from './types';

/**
 * Code checks used by the stage gates. The model never decides a verdict: these functions do.
 */

/** Over-claims that a page may not make (unless a later stage proves them). */
export const OVERCLAIMS = [/\bproduction[- ]ready\b/i, /\b100\s?%/, /\bfully (complete|covered|tested|verified)\b/i, /\bguaranteed?\b/i, /\b(360|three-sixty)[- ]?(degree|°)? complete\b/i, /\bcomplete (coverage|documentation)\b/i];

export function overclaims(text: string): string[] {
  return OVERCLAIMS.flatMap((re) => (re.test(text) ? [re.exec(text)![0]] : []));
}

/** True when `quote` occurs in `source` after whitespace / quote-mark normalisation. */
export function quoteFound(quote: string, source: string): boolean {
  const q = squash(quote);
  return q.length >= 8 && squash(source).includes(q);
}

const MARK = /\[\^([A-Za-z0-9_-]+)\]/g;

/**
 * Every content line of a drafted page must cite at least one allowed claim. Lines that do not are removed
 * (and reported); unknown markers are removed from the line. Headings, blank lines, table separators and the
 * banner are exempt.
 */
export function enforceCitations(markdown: string, allowed: Set<string>): { markdown: string; removed: string[]; unknown: string[]; cited: Set<string>; contentLines: number } {
  const removed: string[] = [];
  const unknown: string[] = [];
  const cited = new Set<string>();
  let contentLines = 0;
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.replace(/\r/g, '').split('\n')) {
    const t = line.trim();
    if (t.startsWith('```')) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence || !t || /^#{1,6}\s/.test(t) || /^\|?\s*:?-{3,}/.test(t) || /^>\s*\*\*(Draft|Note)/.test(t) || /^\[\^[^\]]+\]:/.test(t)) {
      out.push(line);
      continue;
    }
    // Table header rows are exempt when the next line is a separator; handled by keeping them if they have no text claims.
    if (/^\|/.test(t) && !/\[\^/.test(t) && /^\|(\s*[^|]{1,40}\s*\|)+$/.test(t) && !/\d{3,}/.test(t)) {
      out.push(line);
      continue;
    }
    contentLines++;
    let ok = false;
    const fixed = line.replace(MARK, (m, id) => {
      if (allowed.has(id)) {
        ok = true;
        cited.add(id);
        return m;
      }
      unknown.push(id);
      return '';
    });
    if (ok) out.push(fixed);
    else removed.push(t.slice(0, 200));
  }
  return { markdown: out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n', removed, unknown, cited, contentLines };
}

export function verdictOf(checks: Check[]): Verdict {
  if (checks.some((c) => !c.ok && c.severity === 'fail')) return 'FAIL';
  if (checks.some((c) => !c.ok && c.severity === 'gap')) return 'PASS_WITH_GAPS';
  return 'PASS';
}

export function gate(stage: number, checks: Check[], snapshotHash?: string): Gate {
  return { stage, verdict: verdictOf(checks), checks, at: new Date().toISOString(), snapshotHash };
}

export const VALIDATOR = { name: 'forgewiki-gate', version: '0.1.0' };
