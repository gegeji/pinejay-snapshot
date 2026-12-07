import { recordUserFact } from './user-facts.js';
import { createHash } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { jval, snapshotById, writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import {
  canonicalIdSet,
  mergeClarificationContext,
  sameClarificationScope,
  type ClarificationScopeRow,
} from './clarification-scope.js';
import { normalizeRelatedTargets, referenceIds } from './occurrences.js';
import {
  isoPlusDays,
  ChronicleInvalidInputError,
  nowIso,
  nullableJsonText,
  nullableText,
  requireIsoTimestamp,
  requireOptionalIsoTimestamp,
  requirePositiveInteger,
  todayLocalDate,
} from './helpers.js';
import { columnRule, normalizeColumnValue } from './write-contract.js';

export function validateRelatedEventIds(value: string | null | undefined): void {
  if (referenceIds(value, 'related_event_ids').length > 0)
    throw new ChronicleInvalidInputError('related_event_ids is retired; use related_targets');
}

export interface AddPendingTopicInput {
  topic: string;
  context?: string | null;
  sourceFragmentId?: number | null;
  relatedEntityIds?: string | null;
  relatedEventIds?: string | null;
  relatedTargets?: string | null;
  priority?: string;
  conversationDate?: string | null;
}

export interface AddPendingTopicResult {
  id: number;
  message: string;
}

export function addPendingTopic(input: AddPendingTopicInput, actor: string): AddPendingTopicResult {
  if (!input.topic) throw new Error('topic required');
  validateRelatedEventIds(input.relatedEventIds);

  const db = getWritableDb();
  const ts = nowIso();
  const convDate =
    input.conversationDate && input.conversationDate.length > 0 ? input.conversationDate : todayLocalDate();
  const priority = normalizeColumnValue('pending_topics', 'priority', input.priority || 'normal');

  const txn = db.transaction((): AddPendingTopicResult => {
    const info = db
      .prepare(
        `INSERT INTO pending_topics (topic, context, source_fragment_id, related_entity_ids, related_targets, status, priority, created_at, conversation_date)
         VALUES ($topic, $context, $sourceFid, $entityIds, $targets, 'pending', $priority, $ts, $convDate)`,
      )
      .run({
        topic: input.topic,
        context: nullableText(input.context),
        sourceFid: input.sourceFragmentId ?? null,
        entityIds: nullableJsonText(input.relatedEntityIds),
        targets: JSON.stringify(normalizeRelatedTargets(input.relatedTargets, db)),
        priority: priority,
        ts: ts,
        convDate: convDate,
      });

    const id = Number(info.lastInsertRowid);
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'pending_topics',
      rowId: String(id),
      reason: 'add-pending-topic',
      oldValues: null,
      newValues: snapshotById(db, 'pending_topics', id),
    });
    return { id, message: `Pending topic added (id=${id}): ${input.topic}` };
  });

  return txn();
}

export interface ResolvePendingTopicInput {
  id: number;
  resolutionFragmentId?: number | null;
}

export interface ResolvePendingTopicResult {
  message: string;
}

export function resolvePendingTopic(input: ResolvePendingTopicInput, actor: string): ResolvePendingTopicResult {
  const id = requirePositiveInteger('id', input.id);
  const db = getWritableDb();
  const ts = nowIso();

  const txn = db.transaction((): ResolvePendingTopicResult => {
    const oldSnap = snapshotById(db, 'pending_topics', id);
    if (oldSnap === null) throw new Error(`pending_topic#${id} not found`);

    db.prepare(
      `UPDATE pending_topics
          SET status = 'resolved',
              resolved_at = $ts,
              resolution_fragment_id = $resolutionFid
        WHERE id = $id`,
    ).run({
      ts: ts,
      resolutionFid: input.resolutionFragmentId ?? null,
      id: id,
    });

    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'pending_topics',
      rowId: String(id),
      reason: 'resolve-pending-topic',
      oldValues: oldSnap,
      newValues: snapshotById(db, 'pending_topics', id),
    });
    return { message: `Pending topic #${id} resolved` };
  });

  return txn();
}

export type RiskLevel = 'high' | 'medium' | 'low';

export interface AddClarificationRequestInput {
  requestType: string;
  riskLevel: RiskLevel;
  question: string;
  context?: string | null;
  sourceFragmentIds: string;
  relatedEntityIds?: string | null;
  relatedEventIds?: string | null;
  relatedTargets?: string | null;
  nextAskAfter?: string | null;
  proposerSessionId?: string | null;
}

export interface AddClarificationRequestResult {
  id: number;
  inserted: boolean;
  message: string;
}

export function addClarificationRequest(
  input: AddClarificationRequestInput,
  actor: string,
): AddClarificationRequestResult {
  const requestType = normalizeColumnValue('clarification_requests', 'request_type', input.requestType) as string;
  const riskLevel = normalizeColumnValue('clarification_requests', 'risk_level', input.riskLevel) as RiskLevel;
  if (!input.question) throw new Error('question required');
  if (!input.sourceFragmentIds) throw new Error('source_fragment_ids required');
  if (canonicalIdSet(input.sourceFragmentIds) === null)
    throw new ChronicleInvalidInputError(
      `source_fragment_ids must be a JSON array of fragment ids, e.g. [12,15]; got ${JSON.stringify(input.sourceFragmentIds)}`,
    );
  validateRelatedEventIds(input.relatedEventIds);
  const nextAskAfter = requireOptionalIsoTimestamp('next_ask_after', input.nextAskAfter);

  const db = getWritableDb();
  const ts = nowIso();
  const relatedEntityIds = input.relatedEntityIds && input.relatedEntityIds.length > 0 ? input.relatedEntityIds : '[]';

  const txn = db.transaction((): AddClarificationRequestResult => {
    const candidate = {
      request_type: requestType,
      source_fragment_ids: input.sourceFragmentIds,
      related_entity_ids: relatedEntityIds,
      related_targets: input.relatedTargets ?? '[]',
    };
    const waiting = !input.proposerSessionId
      ? undefined
      : (
          db
            .prepare(
              `SELECT id, question, context, request_type, source_fragment_ids, related_entity_ids, related_targets
             FROM clarification_requests
            WHERE request_type = $requestType AND status IN ('open','asked')
            ORDER BY id`,
            )
            .all({ requestType }) as Array<
            ClarificationScopeRow & { id: number; question: string; context: string | null }
          >
        ).find((row) => sameClarificationScope(row, candidate));
    const mergedContext = waiting ? mergeClarificationContext(waiting.context, input.context) : null;
    if (waiting && mergedContext) {
      if (mergedContext.changed) {
        const before = snapshotById(db, 'clarification_requests', waiting.id);
        db.prepare('UPDATE clarification_requests SET context = ? WHERE id = ?').run(mergedContext.value, waiting.id);
        writeAudit(db, actor, {
          action: 'UPDATE',
          tableName: 'clarification_requests',
          rowId: String(waiting.id),
          reason: 'add-clarification-request: same question on the same fragments; context merged',
          oldValues: before,
          newValues: snapshotById(db, 'clarification_requests', waiting.id),
        });
      }
      return {
        id: waiting.id,
        inserted: false,
        message:
          `Clarification request already open (id=${waiting.id})` +
          (waiting.question === input.question
            ? ''
            : '; it covers the same fragments, so no new request was created. Ask anything more once it is answered'),
      };
    }

    const info = db
      .prepare(
        `INSERT OR IGNORE INTO clarification_requests
           (request_type, risk_level, question, context, source_fragment_ids,
            related_entity_ids, related_targets, status, created_at, next_ask_after,
            proposer_session_id)
         VALUES ($requestType, $riskLevel, $question, $context, $sourceFragmentIds,
                 $relatedEntityIds, $targets, 'open', $ts, $nextAskAfter, $proposerSessionId)`,
      )
      .run({
        requestType: requestType,
        riskLevel: riskLevel,
        question: input.question,
        context: nullableText(input.context),
        sourceFragmentIds: input.sourceFragmentIds,
        relatedEntityIds: relatedEntityIds,
        targets: JSON.stringify(normalizeRelatedTargets(input.relatedTargets, db)),
        ts: ts,
        nextAskAfter: nextAskAfter,
        proposerSessionId: input.proposerSessionId || null,
      });

    const inserted = info.changes > 0;

    const row = db
      .prepare(
        `SELECT id FROM clarification_requests
          WHERE request_type = $requestType
            AND question = $question
            AND source_fragment_ids = $sourceFragmentIds
            AND status IN ('open','asked')
          LIMIT 1`,
      )
      .get({
        requestType: requestType,
        question: input.question,
        sourceFragmentIds: input.sourceFragmentIds,
      }) as { id: number } | undefined;

    if (!row) {
      throw new Error('add-clarification-request: failed to locate row after INSERT OR IGNORE');
    }
    const id = row.id;

    if (inserted) {
      writeAudit(db, actor, {
        action: 'INSERT',
        tableName: 'clarification_requests',
        rowId: String(id),
        reason: 'add-clarification-request',
        oldValues: null,
        newValues: snapshotById(db, 'clarification_requests', id),
      });
      return {
        id,
        inserted: true,
        message: `Clarification request added (id=${id}, risk=${riskLevel}): ${input.question}`,
      };
    }

    return { id, inserted: false, message: `Clarification request already open (id=${id})` };
  });

  return txn.immediate();
}

export interface MarkClarificationAskedInput {
  id: number;
  nextAskAfter?: string | null;
}

export interface MarkClarificationAskedResult {
  message: string;
}

export function markClarificationAsked(
  input: MarkClarificationAskedInput,
  actor: string,
): MarkClarificationAskedResult {
  const id = requirePositiveInteger('id', input.id);
  const nextAskAfterInput = requireOptionalIsoTimestamp('next_ask_after', input.nextAskAfter);

  const db = getWritableDb();
  const ts = nowIso();
  const nextAskAfter = nextAskAfterInput ?? isoPlusDays(ts, 7);

  const txn = db.transaction((): MarkClarificationAskedResult => {
    return markClarificationAskedInTransaction(db, { id, nextAskAfter }, actor, ts);
  });

  return txn();
}

export function markClarificationAskedInTransaction(
  db: Database,
  input: MarkClarificationAskedInput,
  actor: string,
  markedAt: string,
): MarkClarificationAskedResult {
  const id = requirePositiveInteger('id', input.id);
  const nextAskAfterInput = requireOptionalIsoTimestamp('next_ask_after', input.nextAskAfter);
  const nextAskAfter = nextAskAfterInput ?? isoPlusDays(markedAt, 7);
  const oldSnap = snapshotById(db, 'clarification_requests', id);
  if (oldSnap === null) throw new Error(`clarification_request#${id} not found`);

  const current = db.prepare(`SELECT status FROM clarification_requests WHERE id = $id`).get({ id }) as
    { status: string } | undefined;
  const status = current?.status;
  if (status !== 'open' && status !== 'asked') {
    throw new Error(`clarification_request#${id} is ${status ?? 'missing'} and cannot be marked asked`);
  }

  db.prepare(
    `UPDATE clarification_requests
        SET status = 'asked',
            last_asked_at = $ts,
            next_ask_after = $nextAskAfter,
            asked_count = asked_count + 1
      WHERE id = $id`,
  ).run({ ts: markedAt, nextAskAfter, id });

  writeAudit(db, actor, {
    action: 'UPDATE',
    tableName: 'clarification_requests',
    rowId: String(id),
    reason: 'mark-clarification-asked',
    oldValues: oldSnap,
    newValues: snapshotById(db, 'clarification_requests', id),
  });
  return { message: `Clarification request #${id} marked asked` };
}

export interface ConfirmClarificationDeliveryInput {
  operationId: string;
  requestId: number;
  deliveredAt: string;
  markedAt?: string;
}

export type ClarificationDeliverySkipReason = 'request_closed' | 'question_changed' | 'asked_count_changed';

export type ConfirmClarificationDeliveryResult =
  | { status: 'marked' }
  | { status: 'already_marked' }
  | { status: 'missing' }
  | { status: 'skipped'; reason: ClarificationDeliverySkipReason };

export function confirmClarificationDelivery(
  input: ConfirmClarificationDeliveryInput,
  actor: string,
): ConfirmClarificationDeliveryResult {
  if (!input.operationId) throw new Error('operation_id required');
  const requestId = requirePositiveInteger('request_id', input.requestId);
  const deliveredAt = requireIsoTimestamp('delivered_at', input.deliveredAt);
  const markedAt = input.markedAt ? requireIsoTimestamp('marked_at', input.markedAt) : deliveredAt;
  const db = getWritableDb();
  return db.transaction((): ConfirmClarificationDeliveryResult => {
    const ledger = db
      .prepare(
        `SELECT question_hash, expected_asked_count, state
           FROM clarification_delivery_ledger
          WHERE operation_id = ? AND request_id = ?`,
      )
      .get(input.operationId, requestId) as
      { question_hash: string; expected_asked_count: number; state: string } | undefined;
    if (!ledger) return { status: 'missing' };
    if (ledger.state === 'marked') return { status: 'already_marked' };

    db.prepare(
      `UPDATE clarification_delivery_ledger
          SET state = 'delivered', delivered_at = COALESCE(delivered_at, ?)
        WHERE operation_id = ? AND request_id = ?`,
    ).run(deliveredAt, input.operationId, requestId);

    const row = db
      .prepare(`SELECT question, asked_count, status FROM clarification_requests WHERE id = ?`)
      .get(requestId) as { question: string; asked_count: number; status: string } | undefined;
    let skipReason: ClarificationDeliverySkipReason | undefined;
    if (!row || (row.status !== 'open' && row.status !== 'asked')) skipReason = 'request_closed';
    else if (createHash('sha256').update(row.question).digest('hex') !== ledger.question_hash)
      skipReason = 'question_changed';
    else if (row.asked_count !== ledger.expected_asked_count) skipReason = 'asked_count_changed';

    if (skipReason) {
      db.prepare(
        `UPDATE clarification_delivery_ledger
            SET state = 'skipped', last_error = ?
          WHERE operation_id = ? AND request_id = ?`,
      ).run(skipReason, input.operationId, requestId);
      return { status: 'skipped', reason: skipReason };
    }

    markClarificationAskedInTransaction(db, { id: requestId }, actor, markedAt);
    db.prepare(
      `UPDATE clarification_delivery_ledger
          SET state = 'marked', marked_at = ?, last_error = NULL
        WHERE operation_id = ? AND request_id = ?`,
    ).run(markedAt, input.operationId, requestId);
    return { status: 'marked' };
  })();
}

function assertPanelAnswerOwner(id: number, resolutionNote: string | null, callerSessionId: string | undefined): void {
  if (callerSessionId === undefined || resolutionNote === null) return;
  let answer: unknown;
  try {
    answer = JSON.parse(resolutionNote);
  } catch {
    return;
  }
  if (answer === null || typeof answer !== 'object' || (answer as { kind?: unknown }).kind !== 'panel-answer') return;
  const owner = (answer as { sessionId?: unknown }).sessionId;
  if (callerSessionId !== '' && owner === callerSessionId) return;
  throw new ChronicleInvalidInputError(
    `clarification_request#${id} holds the user's panel answer; only the task handling that answer may close it or change resolution_note`,
  );
}

function requestStatementIds(context: string | null): number[] {
  try {
    const ids = (JSON.parse(context ?? '{}') as { statement_ids?: unknown }).statement_ids;
    return Array.isArray(ids) ? ids.map(Number).filter((n) => Number.isSafeInteger(n)) : [];
  } catch {
    return [];
  }
}

export type ClarificationResolutionStatus = 'resolved' | 'user_unknown' | 'dismissed';

export interface ResolveClarificationRequestInput {
  id: number;
  status: ClarificationResolutionStatus;
  resolutionFragmentId?: number | null;
  note?: string | null;
  preferredStatementId?: number | null;
  callerSessionId?: string;
  userDecision?: boolean;
}

export interface ResolveClarificationRequestResult {
  message: string;
}

const CLARIFICATION_RESOLUTION_STATUSES: ReadonlySet<ClarificationResolutionStatus> =
  new Set<ClarificationResolutionStatus>(['resolved', 'user_unknown', 'dismissed']);

export function resolveClarificationRequest(
  input: ResolveClarificationRequestInput,
  actor: string,
): ResolveClarificationRequestResult {
  const id = requirePositiveInteger('id', input.id);
  if (!CLARIFICATION_RESOLUTION_STATUSES.has(input.status)) {
    throw new Error(`resolution status must be resolved, user_unknown, or dismissed; got: ${input.status}`);
  }
  const resolutionFid =
    input.resolutionFragmentId === undefined || input.resolutionFragmentId === null
      ? null
      : requirePositiveInteger('resolution_fid', input.resolutionFragmentId);

  const db = getWritableDb();
  const ts = nowIso();

  const txn = db.transaction((): ResolveClarificationRequestResult => {
    const oldSnap = snapshotById(db, 'clarification_requests', id);
    if (oldSnap === null) throw new Error(`clarification_request#${id} not found`);
    const current = db
      .prepare('SELECT status, resolution_note, context FROM clarification_requests WHERE id = ?')
      .get(id) as {
      status: string;
      resolution_note: string | null;
      context: string | null;
    };
    if (current.status !== 'open' && current.status !== 'asked') {
      throw new ChronicleInvalidInputError(
        `clarification_request#${id} is already ${current.status}; a closed request is not resolved again`,
      );
    }
    assertPanelAnswerOwner(id, current.resolution_note, input.callerSessionId);
    const preferred =
      input.preferredStatementId === undefined || input.preferredStatementId === null
        ? null
        : requirePositiveInteger('preferred_statement_id', input.preferredStatementId);
    if (preferred !== null && !requestStatementIds(current.context).includes(preferred)) {
      throw new ChronicleInvalidInputError(
        `preferred_statement_id must be one of the statements clarification_request#${id} is about`,
      );
    }

    db.prepare(
      `UPDATE clarification_requests
          SET status = $status,
              resolved_at = $ts,
              resolution_fragment_id = $resolutionFid,
              resolution_note = $note,
              preferred_statement_id = $preferred
        WHERE id = $id`,
    ).run({
      preferred,
      status: input.status,
      ts: ts,
      resolutionFid: resolutionFid,
      note: nullableText(input.note),
      id: id,
    });

    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'clarification_requests',
      rowId: String(id),
      reason: 'resolve-clarification-request',
      oldValues: oldSnap,
      newValues: snapshotById(db, 'clarification_requests', id),
    });
    if (input.userDecision === true) recordUserFact(db, id, 'closed');
    return { message: `Clarification request #${id} closed as ${input.status}` };
  });

  return txn();
}

export function reopenClarificationRequest(
  id: number,
  reason: string,
  actor: string,
  prior?: { status: 'open' | 'asked'; next_ask_after: string | null; resolution_note: string | null },
): void {
  const db = getWritableDb();
  db.transaction(() => {
    const old = snapshotById(db, 'clarification_requests', id);
    if (old === null) throw new Error(`clarification_request#${id} not found`);
    db.prepare(
      `UPDATE clarification_requests SET status = ?, resolved_at = NULL, resolution_note = ?, next_ask_after = ?
        WHERE id = ?`,
    ).run(prior?.status ?? 'open', prior?.resolution_note ?? null, prior?.next_ask_after ?? null, id);
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'clarification_requests',
      rowId: String(id),
      reason,
      oldValues: old,
      newValues: snapshotById(db, 'clarification_requests', id),
    });
  })();
}

export type ClarificationUpdatableField =
  | 'request_type'
  | 'risk_level'
  | 'question'
  | 'context'
  | 'source_fragment_ids'
  | 'related_entity_ids'
  | 'related_targets'
  | 'next_ask_after'
  | 'resolution_note';

const CLARIFICATION_UPDATABLE_FIELDS: ReadonlySet<ClarificationUpdatableField> = new Set<ClarificationUpdatableField>([
  'request_type',
  'risk_level',
  'question',
  'context',
  'source_fragment_ids',
  'related_entity_ids',
  'related_targets',
  'next_ask_after',
  'resolution_note',
]);

export interface UpdateClarificationRequestInput {
  id: number;
  field: string;
  value: string;
  reason?: string;
  callerSessionId?: string;
}

export interface UpdateClarificationRequestResult {
  message: string;
}

export function updateClarificationRequest(
  input: UpdateClarificationRequestInput,
  actor: string,
): UpdateClarificationRequestResult {
  const id = requirePositiveInteger('id', input.id);
  if (!CLARIFICATION_UPDATABLE_FIELDS.has(input.field as ClarificationUpdatableField)) {
    throw new Error(
      `field '${input.field}' not allowed for clarification_requests (allowed: request_type risk_level question context source_fragment_ids related_entity_ids related_targets next_ask_after resolution_note)`,
    );
  }
  const field = input.field as ClarificationUpdatableField;

  let valueIsNull = input.value === 'NULL';
  let newValue: string | null = valueIsNull ? null : input.value;
  if (columnRule('clarification_requests', field)) {
    newValue = normalizeColumnValue('clarification_requests', field, newValue);
    valueIsNull = newValue === null;
  }
  const reason = input.reason && input.reason.length > 0 ? input.reason : 'update-clarification-request';

  const db = getWritableDb();

  const txn = db.transaction((): UpdateClarificationRequestResult => {
    if (field === 'related_targets') newValue = JSON.stringify(normalizeRelatedTargets(newValue, db));
    const existing = db
      .prepare(`SELECT ${quoteIdent(field)} AS v, status FROM clarification_requests WHERE id = $id`)
      .get({ id }) as { v: string | null; status: string } | undefined;
    if (existing === undefined) throw new Error(`clarification_request#${id} not found`);
    if (field === 'resolution_note') {
      if (input.callerSessionId !== undefined && existing.status !== 'open' && existing.status !== 'asked') {
        throw new ChronicleInvalidInputError(
          `clarification_request#${id} is already ${existing.status}; its resolution_note is not rewritten`,
        );
      }
      assertPanelAnswerOwner(id, existing.v, input.callerSessionId);
    }

    const oldVal = existing.v;

    db.prepare(`UPDATE clarification_requests SET ${quoteIdent(field)} = $value WHERE id = $id`).run({
      value: newValue,
      id: id,
    });

    const oldDiff = JSON.stringify({ [field]: jval(oldVal) });
    const newDiff = JSON.stringify({ [field]: jval(newValue) });

    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'clarification_requests',
      rowId: String(id),
      reason,
      oldValues: oldDiff,
      newValues: newDiff,
    });
    return { message: `Updated clarification_requests#${id}: ${field} = ${input.value}` };
  });

  return txn();
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`invalid identifier: ${name}`);
  return name;
}

export interface AddSourceDocumentInput {
  title?: string | null;
  author?: string | null;
  publication?: string | null;
  originalDate?: string | null;
  documentType: string;
  rawContent: string;
  summary?: string | null;
  url?: string | null;
  relatedEntityIds?: string | null;
  relatedEventIds?: string | null;
  sourceFragmentId?: number | null;
  conversationDate?: string | null;
}

export interface AddSourceDocumentResult {
  id: number;
  message: string;
}

export function addSourceDocument(input: AddSourceDocumentInput, actor: string): AddSourceDocumentResult {
  validateRelatedEventIds(input.relatedEventIds);
  if (!input.documentType) throw new Error('document_type required');
  if (!input.rawContent) throw new Error('raw_content required');

  const db = getWritableDb();
  const ts = nowIso();
  const convDate =
    input.conversationDate && input.conversationDate.length > 0 ? input.conversationDate : todayLocalDate();

  const txn = db.transaction((): AddSourceDocumentResult => {
    const info = db
      .prepare(
        `INSERT INTO source_documents
           (title, author, publication, original_date, document_type, raw_content, summary, url,
            related_entity_ids, source_fragment_id, metadata, created_at, conversation_date)
         VALUES ($title, $author, $publication, $originalDate, $documentType, $rawContent, $summary, $url,
                 $entityIds, $sourceFid, NULL, $ts, $convDate)`,
      )
      .run({
        title: nullableText(input.title),
        author: nullableText(input.author),
        publication: nullableText(input.publication),
        originalDate: nullableText(input.originalDate),
        documentType: input.documentType,
        rawContent: input.rawContent,
        summary: nullableText(input.summary),
        url: nullableText(input.url),
        entityIds: nullableJsonText(input.relatedEntityIds),
        sourceFid: input.sourceFragmentId ?? null,
        ts: ts,
        convDate: convDate,
      });

    const id = Number(info.lastInsertRowid);
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'source_documents',
      rowId: String(id),
      reason: 'add-source-document',
      oldValues: null,
      newValues: snapshotById(db, 'source_documents', id),
    });
    return { id, message: `Source document added (id=${id}, type=${input.documentType})` };
  });

  return txn();
}

export type TopicsOp = (argv: string[], actor: string) => { message: string };

export const TOPICS_OPS: Record<string, TopicsOp> = {
  'add-pending-topic': (argv, actor) => {
    const sourceFidStr = argv[2] || '';
    const result = addPendingTopic(
      {
        topic: argv[0] ?? '',
        context: argv[1] || null,
        sourceFragmentId: sourceFidStr ? Number(sourceFidStr) : null,
        relatedEntityIds: argv[3] || null,
        relatedEventIds: argv[4] || null,
        priority: argv[5] || 'normal',
        conversationDate: argv[6] || null,
        relatedTargets: argv[7] || null,
      },
      actor,
    );
    return { message: result.message };
  },

  'resolve-pending-topic': (argv, actor) => {
    const idStr = argv[0] ?? '';
    if (!idStr) throw new Error('id required');
    const id = Number(idStr);
    const resolutionFidStr = argv[1] || '';
    const result = resolvePendingTopic(
      {
        id,
        resolutionFragmentId: resolutionFidStr ? Number(resolutionFidStr) : null,
      },
      actor,
    );
    return { message: result.message };
  },

  'add-clarification-request': (argv, actor) => {
    const result = addClarificationRequest(
      {
        requestType: argv[0] ?? '',
        riskLevel: (argv[1] ?? '') as RiskLevel,
        question: argv[2] ?? '',
        context: argv[3] || null,
        sourceFragmentIds: argv[4] ?? '',
        relatedEntityIds: argv[5] || null,
        relatedEventIds: argv[6] || null,
        nextAskAfter: argv[7] || null,
        relatedTargets: argv[8] || null,
        proposerSessionId: argv[9] || null,
      },
      actor,
    );
    return { message: result.message };
  },

  'mark-clarification-asked': (argv, actor) => {
    const idStr = argv[0] ?? '';
    if (!idStr) throw new Error('id required');
    const result = markClarificationAsked(
      {
        id: Number(idStr),
        nextAskAfter: argv[1] || null,
      },
      actor,
    );
    return { message: result.message };
  },

  'resolve-clarification-request': (argv, actor) => {
    const idStr = argv[0] ?? '';
    if (!idStr) throw new Error('id required');
    const resolutionFidStr = argv[2] || '';
    const result = resolveClarificationRequest(
      {
        id: Number(idStr),
        status: (argv[1] ?? '') as ClarificationResolutionStatus,
        resolutionFragmentId: resolutionFidStr ? Number(resolutionFidStr) : null,
        note: argv[3] || null,
        callerSessionId: argv[4] ?? '',
        preferredStatementId: argv[5] ? Number(argv[5]) : null,
      },
      actor,
    );
    return { message: result.message };
  },

  'update-clarification-request': (argv, actor) => {
    const idStr = argv[0] ?? '';
    if (!idStr) throw new Error('id required');
    const result = updateClarificationRequest(
      {
        id: Number(idStr),
        field: argv[1] ?? '',
        value: argv[2] ?? '',
        reason: argv[3] || undefined,
        callerSessionId: '',
      },
      actor,
    );
    return { message: result.message };
  },

  'add-source-document': (argv, actor) => {
    const sourceFidStr = argv[10] || '';
    const result = addSourceDocument(
      {
        title: argv[0] || null,
        author: argv[1] || null,
        publication: argv[2] || null,
        originalDate: argv[3] || null,
        documentType: argv[4] ?? '',
        rawContent: argv[5] ?? '',
        summary: argv[6] || null,
        url: argv[7] || null,
        relatedEntityIds: argv[8] || null,
        relatedEventIds: argv[9] || null,
        sourceFragmentId: sourceFidStr ? Number(sourceFidStr) : null,
        conversationDate: argv[11] || null,
      },
      actor,
    );
    return { message: result.message };
  },
};

export type { Database };
