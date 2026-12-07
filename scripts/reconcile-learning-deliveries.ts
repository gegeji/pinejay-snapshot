import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import {
  classifyLegacyLearningHistory,
  type LegacyDeliveryReceipt,
  type LegacyLearningRecord,
  type LegacyOutboundRow,
} from '../src/extensions/learning/reconcile.js';
import { sessionDir } from '../src/core/session/session-manager.js';

interface SessionRow {
  id: string;
  agent_group_id: string;
  logical_channel_id: string | null;
  created_at: string;
}

const apply = process.argv.includes('--apply');
const courseArg = process.argv.find((arg) => arg.startsWith('--course='))?.slice('--course='.length) ?? null;
const lessonMessageIds = new Set(
  process.argv.filter((arg) => arg.startsWith('--lesson-message=')).map((arg) => arg.slice('--lesson-message='.length)),
);
const nonLessonMessageIds = new Set(
  process.argv
    .filter((arg) => arg.startsWith('--non-lesson-message='))
    .map((arg) => arg.slice('--non-lesson-message='.length)),
);
const centralPath = path.join(DATA_DIR, 'v2.db');
const central = new Database(centralPath);
central.pragma('journal_mode = WAL');
central.pragma('foreign_keys = ON');

const sessions = central
  .prepare(
    `SELECT id, agent_group_id, logical_channel_id, created_at
       FROM sessions
      WHERE (? IS NULL OR logical_channel_id = ? OR agent_group_id = ?)
      ORDER BY created_at, id`,
  )
  .all(courseArg, courseArg, courseArg) as SessionRow[];

const all: Array<{ session: SessionRow; record: LegacyLearningRecord; visibleReceipt: LegacyDeliveryReceipt | null }> =
  [];
for (const session of sessions) {
  const dir = sessionDir(session.agent_group_id, session.id);
  const outboundPath = path.join(dir, 'outbound.db');
  const inboundPath = path.join(dir, 'inbound.db');
  if (!fs.existsSync(outboundPath) || !fs.existsSync(inboundPath)) continue;
  const outboundDb = new Database(outboundPath, { readonly: true, fileMustExist: true });
  const inboundDb = new Database(inboundPath, { readonly: true, fileMustExist: true });
  try {
    const outbound = outboundDb
      .prepare('SELECT id, seq, in_reply_to, timestamp, kind, content FROM messages_out ORDER BY seq')
      .all() as LegacyOutboundRow[];
    const receipts = inboundDb
      .prepare(
        `SELECT message_out_id, platform_message_id, status, delivered_at, last_error
           FROM delivered`,
      )
      .all() as LegacyDeliveryReceipt[];
    const receiptById = new Map(receipts.map((receipt) => [receipt.message_out_id, receipt]));
    for (const record of classifyLegacyLearningHistory(outbound, receipts)) {
      all.push({
        session,
        record,
        visibleReceipt: record.visible ? (receiptById.get(record.visible.id) ?? null) : null,
      });
    }
  } finally {
    outboundDb.close();
    inboundDb.close();
  }
}

const counts = Object.fromEntries(
  ['committed', 'visible_state_rejected', 'command_only', 'visible_without_command', 'duplicate', 'unsettled'].map(
    (classification) => [classification, all.filter((entry) => entry.record.classification === classification).length],
  ),
);

const annotatable = new Set(
  all
    .filter((entry) => entry.record.classification === 'visible_without_command')
    .flatMap((entry) => (entry.record.visible ? [entry.record.visible.id] : [])),
);
const unknownAnnotations = [...lessonMessageIds, ...nonLessonMessageIds].filter((id) => !annotatable.has(id));
if (unknownAnnotations.length > 0) {
  throw new Error(`annotation ids are not visible_without_command records: ${unknownAnnotations.join(', ')}`);
}
const conflicting = [...lessonMessageIds].filter((id) => nonLessonMessageIds.has(id));
if (conflicting.length > 0)
  throw new Error(`annotation ids have conflicting classifications: ${conflicting.join(', ')}`);
const unclassified = [...annotatable].filter((id) => !lessonMessageIds.has(id) && !nonLessonMessageIds.has(id));

let backupPath: string | null = null;
let inserted = 0;
let annotationsInserted = 0;
if (apply) {
  if (unclassified.length > 0) {
    throw new Error(`every visible_without_command record must be classified before apply: ${unclassified.join(', ')}`);
  }

  const backupDir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  backupPath = path.join(backupDir, `v2-before-learning-reconcile-${stamp}.db`);
  await central.backup(backupPath);
  runMigrations(central);

  const insert = central.prepare(
    `INSERT OR IGNORE INTO learning_delivery_ledger
       (operation_id, visible_message_out_id, state_command_message_out_id,
        course_key, learner_key, actor_user_id, session_id, in_reply_to,
        state_event, delivery_json, visible_status, state_status,
        platform_message_id, state_error, provenance, prepared_at,
        delivered_at, state_finalized_at, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'delivered', ?, ?, ?,
             'legacy_reconciliation', ?, ?, ?, ?)`,
  );
  const insertAnnotation = central.prepare(
    `INSERT OR IGNORE INTO learning_history_annotations
       (visible_message_out_id, course_key, session_id, in_reply_to,
        classification, reason, provenance, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'manual_reconciliation', ?)`,
  );
  central.transaction(() => {
    for (const entry of all) {
      const { record, session, visibleReceipt } = entry;
      if (
        (record.classification !== 'committed' && record.classification !== 'visible_state_rejected') ||
        !record.command ||
        !record.visible ||
        !record.event ||
        !record.update ||
        !record.receipt
      ) {
        continue;
      }
      const stateStatus = record.classification === 'committed' ? 'committed' : 'rejected';
      const result = insert.run(
        `legacy:${record.command.id}`,
        record.visible.id,
        record.command.id,
        session.logical_channel_id ?? session.agent_group_id,
        'owner',
        session.id,
        record.command.in_reply_to,
        record.event,
        JSON.stringify({ update: record.update, legacy_command_status: record.receipt.status }),
        stateStatus,
        visibleReceipt?.platform_message_id ?? null,
        stateStatus === 'rejected' ? record.receipt.last_error : null,
        record.command.timestamp,
        visibleReceipt?.delivered_at ?? record.visible.timestamp,
        record.receipt.delivered_at,
        record.command.timestamp,
      );
      inserted += result.changes;
    }
    for (const entry of all) {
      const visible = entry.record.visible;
      if (!visible || entry.record.classification !== 'visible_without_command') continue;
      const classification = lessonMessageIds.has(visible.id)
        ? 'lesson'
        : nonLessonMessageIds.has(visible.id)
          ? 'non_lesson'
          : null;
      if (!classification) continue;
      const result = insertAnnotation.run(
        visible.id,
        entry.session.logical_channel_id ?? entry.session.agent_group_id,
        entry.session.id,
        visible.in_reply_to,
        classification,
        classification === 'lesson'
          ? 'Operator reviewed the full visible reply as substantive historical course content.'
          : 'Operator reviewed the full visible reply as planning, preference, or status conversation.',
        new Date().toISOString(),
      );
      annotationsInserted += result.changes;
    }
  })();
}

const detail = all.map(({ session, record }) => ({
  sessionId: session.id,
  courseKey: session.logical_channel_id ?? session.agent_group_id,
  classification: record.classification,
  event: record.event,
  commandId: record.command?.id ?? null,
  visibleMessageId: record.visible?.id ?? null,
  sourceMessageId: record.command?.in_reply_to ?? record.visible?.in_reply_to ?? null,
  reason: record.reason,
  stateError: record.receipt?.last_error ?? null,
}));

process.stdout.write(
  `${JSON.stringify(
    {
      mode: apply ? 'apply' : 'dry-run',
      course: courseArg,
      counts,
      annotationPlan: {
        lesson: lessonMessageIds.size,
        nonLesson: nonLessonMessageIds.size,
        unclassified: unclassified.length,
      },
      inserted,
      annotationsInserted,
      backupPath,
      detail,
    },
    null,
    2,
  )}\n`,
);
central.close();
