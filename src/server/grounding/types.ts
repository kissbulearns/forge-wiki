/**
 * Grounding: checking what the documents say against the real system, read-only.
 *
 * Every adapter turns the system's structure (never its data) into one neutral snapshot. The checks in
 * stage 4 compare the structure map with that snapshot; no adapter ever writes to the target system.
 */

export type GroundingKind = 'none' | 'salesforce' | 'schema';
export type KbGrounding = { kind: 'none' } | { kind: 'salesforce'; connectionId: string } | { kind: 'schema'; fileName: string; sha256: string; uploadedAt: string };

export interface SysField {
  name: string;
  label?: string;
  type: string;
  referenceTo?: string[];
  picklist?: string[];
}
export interface SysObject {
  name: string;
  label?: string;
  fields: SysField[];
  recordTypes?: string[];
}
export interface SysSnapshot {
  adapter: 'salesforce' | 'schema';
  /** Plain description of the system, e.g. "Salesforce org (sandbox)" or "SQL schema file". */
  system: string;
  takenAt: string;
  objects: SysObject[];
  automation: { name: string; kind: string; object?: string }[];
  /** Names the adapter could not read (permission, not found). */
  unreadable: string[];
}

export type LiveStatus = 'evidenced' | 'missing' | 'mismatch' | 'not_checked' | 'not_applicable';
export interface LiveFact {
  id: string;
  subject: string;
  kind: 'object' | 'field' | 'lookup' | 'record_types' | 'picklist' | 'automation';
  module: string;
  status: LiveStatus;
  detail: string;
  claim?: string;
  /** For objects found in the system: its label there (lets answers that use the label find the fact). */
  label?: string;
  /** For fields: the label of the object it is on (both must appear for a label match). */
  objectLabel?: string;
}

/** Names compare without case, schema prefix, brackets, spaces or underscores. */
export const nameKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/^\[?dbo\]?\./, '')
    .replace(/[\[\]"`\s_]/g, '');
