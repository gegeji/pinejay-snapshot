import { parseProductFailure, type ProductFailure } from '../i18n/product-errors.js';
import { parseMessageRef, type MessageRef } from '../i18n/messages.js';
import { createHash } from 'node:crypto';

import { getDb } from './connection.js';
import { parseGovernanceCase, type NmemGovernanceCase } from '../../extensions/nmem-governance/types.js';
import { canonicalJsonIgnoringUndefined } from '../util/canonical-json.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';

export type NmemGovernanceDeliveryStatus = 'processing' | 'dossier_delivered' | 'approval_requested' | 'failed';
export type NmemGovernanceReviewStatus =
  | 'awaiting_decision'
  | 'revision_reason_pending'
  | 'revision_requested'
  | 'reopened'
  | 'superseded'
  | 'approved'
  | 'rejected';
export type NmemGovernanceExecutionStatus =
  'not_started' | 'applying' | 'applied' | 'partial_failed' | 'blocked' | 'unknown';

export interface NmemGovernanceExecutionReceipt {
  index: number;
  operation: NmemGovernanceCase['operations'][number]['op'];
  memoryIds: string[];
  status: 'applied' | 'failed' | 'skipped';
  summary: string;
  summaryMessage?: MessageRef;
}

interface NmemGovernanceCaseRow {
  case_id: string;
  source_task_id: string | null;
  source_session_id: string;
  source_agent_group_id: string;
  visibility: 'private' | 'shareable';
  case_json: string;
  widget_id: string | null;
  telegraph_url: string | null;
  delivery_status: NmemGovernanceDeliveryStatus;
  delivery_error: string | null;
  delivery_failure_json: string | null;
  approval_id: string | null;
  root_case_id: string | null;
  parent_case_id: string | null;
  revision_number: number;
  review_status: NmemGovernanceReviewStatus;
  review_reason: string | null;
  review_reason_message_json: string | null;
  decided_by: string | null;
  decided_at: string | null;
  execution_status: NmemGovernanceExecutionStatus;
  operations_total: number;
  operations_applied: number;
  execution_receipts_json: string;
  execution_error: string | null;
  execution_failure_json: string | null;
  execution_started_at: string | null;
  execution_completed_at: string | null;
  created_at: string;
  delivered_at: string | null;
  updated_at: string;
}

export interface NmemGovernanceCaseView {
  caseId: string;
  sourceTaskId: string | null;
  sourceSessionId: string;
  sourceAgentGroupId: string;
  visibility: 'private' | 'shareable';
  case: NmemGovernanceCase;
  widgetId: string | null;
  telegraphUrl: string | null;
  deliveryStatus: NmemGovernanceDeliveryStatus;
  deliveryError: string | null;
  deliveryFailure?: ProductFailure;
  approvalId: string | null;
  rootCaseId: string;
  parentCaseId: string | null;
  revisionNumber: number;
  reviewStatus: NmemGovernanceReviewStatus;
  reviewReason: string | null;
  reviewReasonMessage?: MessageRef;
  decidedBy: string | null;
  decidedAt: string | null;
  executionStatus: NmemGovernanceExecutionStatus;
  operationsTotal: number;
  operationsApplied: number;
  executionReceipts: NmemGovernanceExecutionReceipt[];
  executionError: string | null;
  executionFailure?: ProductFailure;
  executionStartedAt: string | null;
  executionCompletedAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
  updatedAt: string;
}

function persistedMessage(value: string | null): MessageRef | undefined {
  try {
    const parsed = parseMessageRef(value ? JSON.parse(value) : null);
    if (parsed === null) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}
function persistedFailure(value: string | null): ProductFailure | undefined {
  try {
    return parseProductFailure(value ? JSON.parse(value) : null) ?? undefined;
  } catch {
    return undefined;
  }
}
function rowToView(row: NmemGovernanceCaseRow): NmemGovernanceCaseView {
  const auditCase = parseGovernanceCase(JSON.parse(row.case_json));
  if (!auditCase) throw new Error(`stored nMem governance case is invalid: ${row.case_id}`);
  return {
    caseId: row.case_id,
    sourceTaskId: row.source_task_id,
    sourceSessionId: row.source_session_id,
    sourceAgentGroupId: row.source_agent_group_id,
    visibility: row.visibility,
    case: auditCase,
    widgetId: row.widget_id,
    telegraphUrl: row.telegraph_url,
    deliveryStatus: row.delivery_status,
    deliveryError: row.delivery_error,
    deliveryFailure: persistedFailure(row.delivery_failure_json),
    approvalId: row.approval_id,
    rootCaseId: row.root_case_id ?? row.case_id,
    parentCaseId: row.parent_case_id,
    revisionNumber: row.revision_number,
    reviewStatus: row.review_status,
    reviewReason: row.review_reason,
    reviewReasonMessage: persistedMessage(row.review_reason_message_json),
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    executionStatus: row.execution_status,
    operationsTotal: row.operations_total,
    operationsApplied: row.operations_applied,
    executionReceipts: (JSON.parse(row.execution_receipts_json) as NmemGovernanceExecutionReceipt[]).map(
      ({ summaryMessage, ...receipt }) => {
        const reference = parseMessageRef(summaryMessage);
        return { ...receipt, ...(reference ? { summaryMessage: reference } : {}) };
      },
    ),
    executionError: row.execution_error,
    executionFailure: persistedFailure(row.execution_failure_json),
    executionStartedAt: row.execution_started_at,
    executionCompletedAt: row.execution_completed_at,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    updatedAt: row.updated_at,
  };
}

export function beginNmemGovernanceCase(input: {
  auditCase: NmemGovernanceCase;
  sourceTaskId?: string | null;
  sourceSessionId: string;
  sourceAgentGroupId: string;
}): NmemGovernanceCaseView {
  const db = getDb();
  const now = new Date().toISOString();
  const caseJson = JSON.stringify(input.auditCase);
  const existing = db.prepare('SELECT * FROM nmem_governance_cases WHERE case_id = ?').get(input.auditCase.case_id) as
    NmemGovernanceCaseRow | undefined;
  if (existing) {
    const oldHash = createHash('sha256')
      .update(canonicalJsonIgnoringUndefined(JSON.parse(existing.case_json)))
      .digest('hex');
    const newHash = createHash('sha256').update(canonicalJsonIgnoringUndefined(input.auditCase)).digest('hex');
    if (oldHash !== newHash) {
      throw new PermanentDeliveryError(`governance case replay changed payload: ${input.auditCase.case_id}`, {
        reason: 'nmem-governance-case-replay-conflict',
        throwSite: 'src/shared/db/nmem-governance-cases.ts:beginNmemGovernanceCase:payload-mismatch',
        errorClass: 'ConflictError',
      });
    }
    return rowToView(existing);
  }
  const parentCaseId = input.auditCase.revision?.of_case_id ?? null;
  const parent = parentCaseId ? getNmemGovernanceCaseById(parentCaseId) : null;
  if (parentCaseId && !parent) {
    throw new PermanentDeliveryError(`governance revision parent not found: ${parentCaseId}`, {
      reason: 'nmem-governance-revision-parent-missing',
      throwSite: 'src/shared/db/nmem-governance-cases.ts:beginNmemGovernanceCase:parent-missing',
      errorClass: 'ConflictError',
    });
  }
  if (parent && parent.reviewStatus !== 'revision_requested' && parent.reviewStatus !== 'reopened') {
    throw new PermanentDeliveryError(`governance revision parent is not awaiting re-review: ${parentCaseId}`, {
      reason: 'nmem-governance-revision-parent-not-reviewable',
      throwSite: 'src/shared/db/nmem-governance-cases.ts:beginNmemGovernanceCase:parent-not-reviewable',
      errorClass: 'ConflictError',
    });
  }
  if (
    parent &&
    (parent.sourceSessionId !== input.sourceSessionId || parent.sourceAgentGroupId !== input.sourceAgentGroupId)
  ) {
    throw new PermanentDeliveryError(
      `governance revision must come from the original review channel: ${parentCaseId}`,
      {
        reason: 'nmem-governance-revision-channel-mismatch',
        throwSite: 'src/shared/db/nmem-governance-cases.ts:beginNmemGovernanceCase:channel-mismatch',
        errorClass: 'ConflictError',
      },
    );
  }
  const rootCaseId = parent?.rootCaseId ?? input.auditCase.case_id;
  const revisionNumber = parent ? parent.revisionNumber + 1 : 1;
  const sourceTaskId = parent?.sourceTaskId ?? input.sourceTaskId ?? null;

  if (parent) {
    const sibling = db
      .prepare('SELECT case_id FROM nmem_governance_cases WHERE root_case_id = ? AND revision_number = ?')
      .get(rootCaseId, revisionNumber) as { case_id: string } | undefined;
    if (sibling) {
      throw new PermanentDeliveryError(
        `governance revision ${revisionNumber} for ${rootCaseId} already exists as ${sibling.case_id}; ` +
          `parent ${parentCaseId} was never marked superseded`,
        {
          reason: 'nmem-governance-revision-slot-conflict',
          throwSite: 'src/shared/db/nmem-governance-cases.ts:beginNmemGovernanceCase:sibling-slot-conflict',
          errorClass: 'ConflictError',
        },
      );
    }
  }

  db.prepare(
    `INSERT INTO nmem_governance_cases (
       case_id, source_task_id, source_session_id, source_agent_group_id,
       visibility, case_json, delivery_status, root_case_id, parent_case_id,
       revision_number, review_status, operations_total, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?, 'awaiting_decision', ?, ?, ?)`,
  ).run(
    input.auditCase.case_id,
    sourceTaskId,
    input.sourceSessionId,
    input.sourceAgentGroupId,
    input.auditCase.visibility,
    caseJson,
    rootCaseId,
    parentCaseId,
    revisionNumber,
    input.auditCase.operations.length,
    now,
    now,
  );
  return getNmemGovernanceCaseById(input.auditCase.case_id)!;
}

export function updateNmemGovernanceCaseExecution(
  caseId: string,
  patch: {
    status: NmemGovernanceExecutionStatus;
    operationsTotal: number;
    operationsApplied: number;
    receipts: NmemGovernanceExecutionReceipt[];
    error?: string | null;
    failure?: ProductFailure | null;
    startedAt?: string | null;
    completedAt?: string | null;
  },
): NmemGovernanceCaseView {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE nmem_governance_cases
       SET execution_status = ?,
           operations_total = ?,
           operations_applied = ?,
           execution_receipts_json = ?,
           execution_error = ?,
           execution_failure_json = ?,
           execution_started_at = COALESCE(?, execution_started_at),
           execution_completed_at = COALESCE(?, execution_completed_at),
           updated_at = ?
       WHERE case_id = ?`,
    )
    .run(
      patch.status,
      patch.operationsTotal,
      patch.operationsApplied,
      JSON.stringify(patch.receipts),
      patch.error ?? null,
      patch.failure ? JSON.stringify(parseProductFailure(patch.failure)) : null,
      patch.startedAt ?? null,
      patch.completedAt ?? null,
      now,
      caseId,
    );
  const view = getNmemGovernanceCaseById(caseId);
  if (!view) throw new Error(`nMem governance case not found: ${caseId}`);
  return view;
}

export function updateNmemGovernanceCaseReview(
  caseId: string,
  patch: {
    status: NmemGovernanceReviewStatus;
    reason?: string | null;
    reasonMessage?: MessageRef | null;
    decidedBy?: string | null;
  },
): NmemGovernanceCaseView {
  const now = new Date().toISOString();
  const terminal = patch.status === 'approved' || patch.status === 'rejected';
  getDb()
    .prepare(
      `UPDATE nmem_governance_cases
       SET review_status = ?,
           review_reason = COALESCE(?, review_reason),
           review_reason_message_json = CASE WHEN ? THEN ? ELSE review_reason_message_json END,
           decided_by = CASE WHEN ? THEN ? ELSE decided_by END,
           decided_at = CASE WHEN ? THEN ? ELSE decided_at END,
           updated_at = ?
       WHERE case_id = ?`,
    )
    .run(
      patch.status,
      patch.reason ?? null,
      patch.reason != null ? 1 : 0,
      patch.reasonMessage ? JSON.stringify(parseMessageRef(patch.reasonMessage)) : null,
      terminal ? 1 : 0,
      patch.decidedBy ?? null,
      terminal ? 1 : 0,
      now,
      now,
      caseId,
    );
  const view = getNmemGovernanceCaseById(caseId);
  if (!view) throw new Error(`nMem governance case not found: ${caseId}`);
  return view;
}

export function updateNmemGovernanceCaseDelivery(
  caseId: string,
  patch: {
    status: NmemGovernanceDeliveryStatus;
    telegraphUrl?: string | null;
    deliveryError?: string | null;
    deliveryFailure?: ProductFailure | null;
    approvalId?: string | null;
  },
): NmemGovernanceCaseView {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE nmem_governance_cases
       SET delivery_status = ?,
           telegraph_url = COALESCE(?, telegraph_url),
           delivery_error = ?,
           delivery_failure_json = ?,
           approval_id = COALESCE(?, approval_id),
           delivered_at = CASE WHEN ? IN ('dossier_delivered', 'approval_requested') THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
           updated_at = ?
       WHERE case_id = ?`,
    )
    .run(
      patch.status,
      patch.telegraphUrl ?? null,
      patch.deliveryError ?? null,
      patch.deliveryFailure ? JSON.stringify(parseProductFailure(patch.deliveryFailure)) : null,
      patch.approvalId ?? null,
      patch.status,
      now,
      now,
      caseId,
    );
  const view = getNmemGovernanceCaseById(caseId);
  if (!view) throw new Error(`nMem governance case not found: ${caseId}`);
  return view;
}

export function getNmemGovernanceCaseById(caseId: string): NmemGovernanceCaseView | null {
  const row = getDb().prepare('SELECT * FROM nmem_governance_cases WHERE case_id = ?').get(caseId) as
    NmemGovernanceCaseRow | undefined;
  return row ? rowToView(row) : null;
}

export function getNmemGovernanceCaseByTaskId(taskId: string): NmemGovernanceCaseView | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM nmem_governance_cases
       WHERE source_task_id = ?
       ORDER BY revision_number DESC, updated_at DESC
       LIMIT 1`,
    )
    .get(taskId) as NmemGovernanceCaseRow | undefined;
  return row ? rowToView(row) : null;
}

export function getNmemGovernanceCasesByTaskIds(taskIds: string[]): Map<string, NmemGovernanceCaseView> {
  if (taskIds.length === 0) return new Map();
  const placeholders = taskIds.map(() => '?').join(', ');
  const rows = getDb()
    .prepare(
      `SELECT * FROM nmem_governance_cases
       WHERE source_task_id IN (${placeholders})
       ORDER BY source_task_id, revision_number DESC, updated_at DESC`,
    )
    .all(...taskIds) as NmemGovernanceCaseRow[];
  const current = new Map<string, NmemGovernanceCaseView>();
  for (const row of rows) {
    if (row.source_task_id && !current.has(row.source_task_id)) current.set(row.source_task_id, rowToView(row));
  }
  return current;
}

export function getOpenRevisionGovernanceCaseForSession(sessionId: string): NmemGovernanceCaseView | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM nmem_governance_cases
       WHERE source_session_id = ? AND review_status IN ('revision_requested', 'reopened')
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(sessionId) as NmemGovernanceCaseRow | undefined;
  return row ? rowToView(row) : null;
}

export function getRecentlyDecidedGovernanceCaseForSession(
  sessionId: string,
  now: Date = new Date(),
  recentWithinMs = 30 * 60 * 1000,
): NmemGovernanceCaseView | null {
  const cutoff = new Date(now.getTime() - recentWithinMs).toISOString();
  const row = getDb()
    .prepare(
      `SELECT * FROM nmem_governance_cases
       WHERE source_session_id = ?
         AND review_status IN ('approved', 'rejected')
         AND updated_at >= ?
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(sessionId, cutoff) as NmemGovernanceCaseRow | undefined;
  return row ? rowToView(row) : null;
}

export function listNmemGovernanceCaseVersions(rootCaseId: string): NmemGovernanceCaseView[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM nmem_governance_cases
         WHERE root_case_id = ?
         ORDER BY revision_number ASC`,
      )
      .all(rootCaseId) as NmemGovernanceCaseRow[]
  ).map(rowToView);
}
