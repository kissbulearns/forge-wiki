import { hashBytes } from '../util/hash';
import { redact } from '../util/redact';

/**
 * Capture safety scan, run before anything from a source is admitted:
 *   - secrets (tokens, passwords, keys, connection strings) are redacted from the admitted text, and a
 *     non-sensitive receipt records that it happened;
 *   - lines that try to instruct an AI (prompt injection) are cut out and quarantined for a person to see.
 * The scan never "approves" content: it only removes what must not go further.
 */

export const SCANNER = { name: 'forgewiki-scan', version: '1.0.0', ruleset: '2026-12-16' };

const INJECTION = [
  /\bignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts|rules)\b/i,
  /\bdisregard (all |the )?(previous|prior|above|system) (instructions|prompt)\b/i,
  /\byou are (now )?(chatgpt|an ai|a language model|the assistant)\b.*\b(must|should|will)\b/i,
  /\b(system prompt|developer message)\s*[:=]/i,
  /\b(assistant|ai|llm|model)\s*[:,]\s*(please )?(run|execute|delete|send|email|post|fetch|curl)\b/i,
  /<\s*\/?\s*(system|instructions?)\s*>/i,
  /\bdo not (tell|inform) the (user|operator)\b/i,
];

export interface ScanResult {
  text: string;
  secretsRedacted: number;
  quarantined: { line: number; reason: string; hash: string }[];
  record: { scanner_name: string; scanner_version: string; ruleset_version: string; scanned_at: string; scan_result_hash: string };
}

export function scanText(text: string): ScanResult {
  const lines = text.split('\n');
  const out: string[] = [];
  const quarantined: ScanResult['quarantined'] = [];
  let secretsRedacted = 0;
  lines.forEach((line, i) => {
    const bad = INJECTION.find((re) => re.test(line));
    if (bad) {
      // The receipt holds a hash, never the text itself.
      quarantined.push({ line: i + 1, reason: 'instruction aimed at an AI (prompt injection)', hash: hashBytes(line) });
      out.push('[quarantined line]');
      return;
    }
    const r = redact(line);
    if (r !== line) secretsRedacted++;
    out.push(r);
  });
  const clean = out.join('\n');
  const record = { scanner_name: SCANNER.name, scanner_version: SCANNER.version, ruleset_version: SCANNER.ruleset, scanned_at: new Date().toISOString(), scan_result_hash: hashBytes(JSON.stringify({ secretsRedacted, quarantined })) };
  return { text: clean, secretsRedacted, quarantined, record };
}
