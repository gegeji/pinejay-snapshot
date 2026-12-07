import type Database from 'better-sqlite3';
import type { RuntimeEventDetail, RuntimeEventSeverity } from '../contracts/shared/runtime-event-kinds.js';

export interface RuleCandidate {
  detail: RuntimeEventDetail;
  severity: RuntimeEventSeverity;
  agentGroupId: string | null;
  sessionId: string | null;
  taskId: string | null;
  causationId: string | null;
  summary: string;
  dedupeKey: string;
  dedupeWindowMs: number;
}

export interface AggregatorRule {
  name: string;
  detect(db: Database.Database, now: Date): RuleCandidate[];
}
