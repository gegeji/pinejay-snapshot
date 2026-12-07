import type { HermesFeedbackKind } from '../../shared/contracts/shared/hermes-feedback.js';

export interface HermesInputCounts {
  chronicle_statements: number;
  chronicle_occurrences: number;
  feed_briefings: number;
  session_threads: number;
  review_items: number;
}

export interface HermesFeedbackRow {
  ts: string;
  operation_id: string | null;
  source_agent_group_id: string;
  kind: HermesFeedbackKind;
  observation_id: string | null;
  text: string;
}
