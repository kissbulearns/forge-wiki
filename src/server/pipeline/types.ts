/** Records written by the pipeline. Every register is JSON Lines under the wave folder. */

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
export type Verdict = 'PASS' | 'PASS_WITH_GAPS' | 'FAIL' | 'BLOCKED' | 'SECURITY_BLOCK';

export interface Lane {
  name: string;
  status: 'waiting' | 'working' | 'done' | 'failed' | 'retried';
  detail?: string;
}
export interface StepState {
  status: StepStatus;
  startedAt?: string;
  endedAt?: string;
  summary?: string;
  counts?: Record<string, number>;
  lanes?: Lane[];
  error?: string;
}
export interface Run {
  id: string;
  kbId: string;
  createdAt: string;
  createdBy: string;
  status: 'queued' | 'running' | 'paused' | 'blocked' | 'failed' | 'done';
  stages: number[];
  steps: Record<string, StepState>;
  gates: Record<string, Verdict>;
  provider: 'azure' | 'demo';
  manifestHash?: string;
  sourceIds: string[];
  pauseRequested?: boolean;
  error?: string;
  endedAt?: string;
}

/** A Jira issue read as implementation work: what was built or configured, in which feature, and whether it is delivered. */
export interface WorkItem {
  key: string;
  type: string;
  status: string;
  /** Delivered (status category Done). Facts from work that is not done are marked planned. */
  done: boolean;
  /** The epic (or the issue itself when it has none): one wiki page per feature. */
  feature: { key: string; title: string };
  fixVersions: string[];
}
export interface Candidate {
  id: string;
  sourceId: string;
  kind: 'file' | 'web' | 'confluence' | 'jira';
  locator: string;
  title: string;
  module: string;
  authority: string;
  /** Confluence page version or Jira updated stamp: an edit shows up as a new revision. */
  revisionHint?: string;
  parent?: string;
  /** Scratch file with bytes fetched during discovery (non-authoritative). */
  scratch?: string;
  mime?: string;
  /** From the source: the client this material is about; absent for the base product. */
  client?: string;
  work?: WorkItem;
}
export interface Triage {
  candidateId: string;
  publisher_authority: string;
  evidence_type: 'guide' | 'sheet' | 'screenshot' | 'work' | 'notes';
  applicability_status: 'applicable' | 'out_of_scope';
  capture_eligibility: 'capture' | 'skip';
  reason?: string;
}
export interface Capture {
  candidateId: string;
  sourceId: string;
  captureId: string;
  captureHash: string;
  rawHash: string;
  sourceRevision: string;
  path: string;
  bytes: number;
  reused: boolean;
}
export interface SectionRef {
  /** `${normalizationId}#${section.key}` */
  ref: string;
  normalizationId: string;
  captureId: string;
  sourceId: string;
  candidateId: string;
  module: string;
  authority: string;
  evidenceType: string;
  docTitle: string;
  key: string;
  level: number;
  title: string;
  trail: string[];
  slug: string;
  chars: number;
  hash: string;
  client?: string;
  work?: WorkItem;
}
export interface Claim {
  id: string;
  sectionRef: string;
  module: string;
  statement: string;
  quote: string;
  kind: 'fact' | 'step' | 'setting' | 'rule' | 'limit' | 'issue';
  entities: { name: string; kind: string }[];
  /** Copied from the section: a client's customisation, not base-product behaviour. */
  client?: string;
}
export interface Support {
  claimId: string;
  status: 'supported' | 'conditional' | 'unsupported';
  reason: string;
  condition?: string;
}
export interface Contradiction {
  id: string;
  a: string;
  b: string;
  topic: string;
  explanation: string;
  status: 'open' | 'decided';
  decision?: { keep: 'a' | 'b' | 'both'; note: string; by: string; at: string };
}
export interface PagePlan {
  pageId: string;
  module: string;
  title: string;
  kind: 'concept' | 'issue' | 'sheet' | 'screen' | 'feature';
  client?: string;
  sectionRefs: string[];
  claimIds: string[];
  parentPageId?: string;
}
export interface Gap {
  id: string;
  kind: 'no_claims' | 'thin_section' | 'low_quality_source' | 'quarantined' | 'unreachable' | 'draft_rejected' | 'unresolved_link' | 'thin_page' | 'broad_page' | 'duplicate_title' | 'live_missing' | 'live_mismatch' | 'orphan_field' | 'few_negatives' | 'no_live_check' | 'trial_miss' | 'thin_family';
  ref: string;
  title: string;
  detail: string;
}
export interface Check {
  id: string;
  label: string;
  ok: boolean;
  severity: 'fail' | 'gap' | 'info';
  detail: string;
  items?: string[];
}
export interface Gate {
  stage: number;
  verdict: Verdict;
  checks: Check[];
  at: string;
  snapshotHash?: string;
}
export interface Edge {
  from: string;
  to: string;
  type: 'parent' | 'uses' | 'configures' | 'depends_on' | 'see_also' | 'contradicts' | 'mentions';
  reason?: string;
  origin: 'structure' | 'model' | 'claims';
}
export interface GraphNode {
  id: string;
  kind: 'module' | 'page' | 'entity' | 'gap';
  label: string;
  module: string;
  entityKind?: string;
  weight: number;
  evidence: 'documented' | 'contradiction' | 'gap' | 'grounded';
  pageKind?: string;
}
