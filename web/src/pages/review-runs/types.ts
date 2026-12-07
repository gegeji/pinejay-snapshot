export type ReviewRunStatus = 'pushed' | 'silent' | 'incomplete' | 'prepare_failed' | 'running';
export type ReviewKind =
  'antipattern' | 'open_loop' | 'repeated_work' | 'contradiction' | 'drift' | 'attention' | 'observation' | 'lookback';
export type ReviewAttribution = 'infrastructure' | 'instruction' | 'agent_behavior';
export type ReviewItemStatus = 'reported' | 'useful' | 'wrong' | 'fixed' | 'dismissed' | 'rejected' | 'undelivered';
export type CandidateOutcome = 'submitted' | 'insufficient_evidence' | 'already_in_ledger' | 'silent';

export interface ReviewRunSummary {
  runId: string;
  startedAt: string;
  status: ReviewRunStatus;
  legacy: boolean;
  sessionThreads: number | null;
  threadsRead: number | null;
  reads: number | null;
  candidates: number | null;
  submitted: number;
  pushed: number;
  answered: number;
  rejected: number;
  conclusion: string | null;
  incompleteReason: string | null;
}

export interface ReviewRunsResponse {
  days: number;
  summary: { runs: number; pushed: number; answered: number; incomplete: number };
  runs: ReviewRunSummary[];
}

export interface ReviewRunInput {
  weekday: string;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  counts: {
    chronicle_statements: number;
    chronicle_occurrences: number;
    feed_briefings: number;
    session_threads: number;
    review_items: number;
  };
  gammaSources: number;
  sections: Array<{ name: string; lines: number; state: 'ok' | 'omission' | 'error' }>;
  threads: Array<{
    threadId: string;
    source: string;
    title: string;
    messages: number;
    firstAt: string;
    lastAt: string;
  }>;
  digestMissing: string | null;
}

export interface ReviewCandidate {
  category: ReviewKind;
  attribution: ReviewAttribution | null;
  patternKey: string;
  title: string;
  threads: string[];
  outcome: CandidateOutcome;
  reason: string | null;
}

export interface ReviewEvidenceView {
  threadId: string | null;
  index: number | null;
  at: string | null;
  quote: string;
  source: string | null;
  title: string | null;
}

export interface ReviewItemView {
  id: string;
  kind: ReviewKind;
  attribution: ReviewAttribution | null;
  patternKey: string;
  title: string;
  body: string;
  suggestion: string | null;
  status: ReviewItemStatus;
  reason: string | null;
  regression: boolean;
  createdAt: string;
  decidedAt: string | null;
  evidence: ReviewEvidenceView[];
  threshold: { threads: number; dates: number } | null;
}

export interface ReviewReadView {
  at: string;
  tool: 'review_bundle_section' | 'review_thread_messages';
  params: Record<string, unknown>;
  target: string | null;
  threadId: string | null;
  rows: number;
  truncated: boolean;
  error: string | null;
}

export interface ReviewRunDetail {
  run: ReviewRunSummary & {
    dueAt: string | null;
    submittedAt: string | null;
    settledAt: string | null;
    input: ReviewRunInput | null;
    bundleSha256: string | null;
    digestSha256: string | null;
    judgment: { candidates: ReviewCandidate[] } | null;
    endedAt: string;
  };
  items: ReviewItemView[];
  reads: ReviewReadView[];
}
