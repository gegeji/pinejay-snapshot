import { getWritableDb } from './connection.js';
import { ChronicleInvalidInputError } from './helpers.js';
import { applyInitSchema, applyMigrations } from './schema.js';
import { refreshRowFingerprintsAfterWrite } from './row-fingerprints.js';
import { refreshStatementFingerprintsAfterWrite } from './statement-fingerprints.js';
import { resolveWriteArgv, WRITE_OP_FIELDS } from './write-contract.js';
import { NEGATIONS_OPS, NEGATIONS_QUERY_OPS } from './negations.js';
import { NARRATIVE_OPS } from './writes-narrative.js';
import { HANDOFF_OPS } from './writes-handoff.js';
import { STRUCTURE_OPS } from './writes-structure.js';
import { TOPICS_OPS } from './writes-topics.js';
import { FRAGMENT_CLAIM_OPS } from './fragment-claims.js';
import { COMPILER_OPS } from './writes-compiler.js';
import { TRACES_OPS, TRACES_QUERY_OPS } from './traces.js';
import { UPDATES_DELETES_OPS } from './updates-deletes.js';
import { MERGES_OPS } from './merges.js';
import { OCCURRENCE_OPS, OCCURRENCE_QUERY_OPS } from './occurrences.js';
import { CHECK_ISSUE_OPS } from './check-issues.js';
import { CHECK_BOARD_QUERY_OPS } from './check-board.js';
import { CHECK_ANSWER_QUERY_OPS } from './check-answer-view.js';
import { CLARIFICATION_LIST_QUERY_OPS } from './clarification-list.js';
import { CHECK_ANSWER_OPS } from './check-answers.js';
import { CHECK_VIEW_OPS } from './check-views.js';
import { DRAFT_QUERY_OPS } from './draft-versions.js';
import { DRAFT_OPS } from './writes-drafts.js';
import { ENTITY_SUMMARY_OPS, ENTITY_SUMMARY_QUERY_OPS } from './entity-summaries.js';
import { GRAPH_QUERY_OPS } from './graph.js';
import { STATEMENT_OPS, STATEMENT_QUERY_OPS } from './statements.js';
import { VIEW_QUERY_OPS, type ViewResult } from './views.js';
import { PANEL_READ_OPS } from './panel-reads.js';
import { QUERIES_OPS, type MultiSectionResult } from './queries.js';
import type { ChronicleApplyResult, ChronicleQueryResult, QueryTable } from './types.js';

type WriteOp = (argv: string[], actor: string) => { message: string };

const WRITE_OPS: Record<string, WriteOp> = {
  init: () => {
    const db = getWritableDb();
    applyInitSchema(db);
    return { message: `Database initialized` };
  },
  migrate: () => {
    const db = getWritableDb();
    const result = applyMigrations(db);
    const applied = result.applied.length > 0 ? result.applied.join(', ') : 'none';
    return { message: `Migrations applied: ${applied}` };
  },
  ...NARRATIVE_OPS,
  ...HANDOFF_OPS,
  ...STRUCTURE_OPS,
  ...TOPICS_OPS,
  ...COMPILER_OPS,
  ...FRAGMENT_CLAIM_OPS,
  ...TRACES_OPS,
  ...UPDATES_DELETES_OPS,
  ...MERGES_OPS,
  ...NEGATIONS_OPS,
  ...STATEMENT_OPS,
  ...OCCURRENCE_OPS,
  ...CHECK_ISSUE_OPS,
  ...CHECK_ANSWER_OPS,
  ...CHECK_VIEW_OPS,
  ...ENTITY_SUMMARY_OPS,
  ...DRAFT_OPS,
};

type ReadOp = (argv: string[]) => QueryTable | MultiSectionResult | ViewResult;

const READ_OPS: Record<string, ReadOp> = {
  ...TRACES_QUERY_OPS,
  ...QUERIES_OPS,
  ...NEGATIONS_QUERY_OPS,
  ...STATEMENT_QUERY_OPS,
  ...OCCURRENCE_QUERY_OPS,
  ...VIEW_QUERY_OPS,
  ...PANEL_READ_OPS,
  ...GRAPH_QUERY_OPS,
  ...CHECK_ANSWER_QUERY_OPS,
  ...CHECK_BOARD_QUERY_OPS,
  ...CLARIFICATION_LIST_QUERY_OPS,
  ...ENTITY_SUMMARY_QUERY_OPS,
  ...DRAFT_QUERY_OPS,
};

export const WRITE_OP_NAMES: ReadonlySet<string> = new Set(Object.keys(WRITE_OPS));
export const READ_OP_NAMES: ReadonlySet<string> = new Set(Object.keys(READ_OPS));

export interface ApplyWriteInput {
  op: string;
  argv: string[];
  fields?: Record<string, unknown>;
  actor: string;
}

export function applyWriteOp(input: ApplyWriteInput): ChronicleApplyResult {
  const handler = WRITE_OPS[input.op];
  if (!handler) {
    return {
      ok: false,
      error: `unknown chronicle write op: ${input.op}`,
      code: 'UNKNOWN_OP',
    };
  }
  const start = Date.now();
  try {
    const argv = resolveWriteArgv(input.op, input.argv, input.fields);
    const result = handler(argv, input.actor);
    refreshStatementFingerprintsAfterWrite(getWritableDb());
    refreshRowFingerprintsAfterWrite(getWritableDb());
    return {
      ok: true,
      stdout: result.message,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: classifyError(err),
      stderr: err instanceof Error && err.stack ? err.stack : undefined,
      ...(isSqliteLockError(err) ? { failureClass: 'upstream-transient' as const } : {}),
    };
  }
}

export interface ApplyReadInput {
  op: string;
  argv: string[];
}

export function unknownReadOp(op: string): string {
  return Object.hasOwn(WRITE_OP_FIELDS, op)
    ? `${op} is a chronicle_write op, not a read: call chronicle_write(op="${op}", fields={...})`
    : `unknown chronicle read op: ${op}`;
}

export function applyReadOp(input: ApplyReadInput): ChronicleQueryResult {
  const handler = READ_OPS[input.op];
  if (!handler) {
    return {
      ok: false,
      error: unknownReadOp(input.op),
      code: 'UNKNOWN_OP',
    };
  }
  const start = Date.now();
  try {
    const payload = handler(input.argv);
    return { ok: true, payload, durationMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: classifyError(err),
    };
  }
}

export function isSqliteLockError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) return true;
  return /database (table )?is locked/i.test(err.message);
}

function classifyError(err: unknown): 'CHRONICLE_NOT_FOUND' | 'CHRONICLE_INVALID_INPUT' | 'CHRONICLE_INTERNAL_ERROR' {
  if (!(err instanceof Error)) return 'CHRONICLE_INTERNAL_ERROR';
  if (err instanceof ChronicleInvalidInputError) return err.code;
  const m = err.message.toLowerCase();
  if (m.includes('not found')) return 'CHRONICLE_NOT_FOUND';
  if (m.includes('required') || m.includes('must be') || m.includes('not allowed') || m.includes('invalid')) {
    return 'CHRONICLE_INVALID_INPUT';
  }
  return 'CHRONICLE_INTERNAL_ERROR';
}
