import { randomBytes } from 'crypto';
import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import type { Session } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { getEffectiveLearningAdapter, isLearningCourseActive } from './course.js';
import { ensureLearningFrontier, learningCourseKey } from './store.js';
import type {
  LearningContinuationMode,
  LearningDomainAdapter,
  LearningHandoffActionKey,
  PreparedLearningHandoff,
} from './types.js';

interface HandoffFrontierRow {
  course_key: string;
  learner_key: string;
  version: number;
  episode_phase: 'ready' | 'awaiting_response' | 'feedback_due';
  episode_version: number;
  active_activity_id: string | null;
  continuation_mode: LearningContinuationMode;
  auto_remaining: number;
}

export interface LearningHandoffRow {
  id: string;
  course_key: string;
  learner_key: string;
  agent_group_id: string;
  session_id: string;
  message_out_id: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  frontier_version: number;
  episode_version: number;
  continuation_mode: LearningContinuationMode;
  auto_remaining: number;
  auto_triggered: 0 | 1;
  status: 'pending' | 'completed' | 'stale';
  selected_action_key: LearningHandoffActionKey | null;
  platform_message_id: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface LearningHandoffActionRow {
  token: string;
  handoff_id: string;
  action_key: LearningHandoffActionKey;
  label: string;
  selected_label: string;
  status: 'pending' | 'completed' | 'stale';
  callback_query_id: string | null;
  consumed_by: string | null;
  consumed_at: string | null;
}

export interface LearningHandoffActionContext {
  handoff: LearningHandoffRow;
  action: LearningHandoffActionRow;
}

export type ConsumeLearningHandoffResult =
  | { status: 'accepted'; context: LearningHandoffActionContext }
  | { status: 'duplicate' | 'stale'; context: LearningHandoffActionContext }
  | { status: 'unknown' };

const MANUAL_ACTIONS: Array<{
  key: LearningHandoffActionKey;
  label: string;
  selectedLabel: string;
}> = [
  { key: 'continue', label: '懂了，下一讲', selectedLabel: '继续下一讲' },
  { key: 'reexplain', label: '还没懂，换个讲法', selectedLabel: '换个讲法' },
  { key: 'example', label: '举个例子', selectedLabel: '举个例子' },
  { key: 'practice', label: '练一下', selectedLabel: '练一下' },
  { key: 'enable_auto', label: '连续讲解：关', selectedLabel: '连续讲解已开启' },
];

const AUTO_ACTIONS: typeof MANUAL_ACTIONS = [
  { key: 'pause_auto', label: '暂停连续讲解', selectedLabel: '连续讲解已暂停' },
  { key: 'reexplain', label: '还没懂，换个讲法', selectedLabel: '换个讲法' },
  { key: 'example', label: '举个例子', selectedLabel: '举个例子' },
  { key: 'practice', label: '练一下', selectedLabel: '练一下' },
];

function handoffToken(): string {
  return randomBytes(16).toString('base64url');
}

function callbackData(token: string): string {
  const data = `lhn:${token}`;
  if (Buffer.byteLength(data, 'utf8') > 64) throw new Error('learning handoff callback_data exceeds Telegram limit');
  return data;
}

function keyboardRows(actions: LearningHandoffActionRow[]): PreparedLearningHandoff['inlineKeyboard'] {
  const buttons = actions.map((action) => ({ text: action.label, callback_data: callbackData(action.token) }));
  return buttons.length === 5
    ? [buttons.slice(0, 2), buttons.slice(2, 4), buttons.slice(4)]
    : [buttons.slice(0, 2), buttons.slice(2, 4)];
}

function renderPreparedHandoff(handoff: LearningHandoffRow, db: Database.Database): PreparedLearningHandoff {
  const actions = db
    .prepare('SELECT * FROM learning_handoff_actions WHERE handoff_id = ? ORDER BY rowid')
    .all(handoff.id) as LearningHandoffActionRow[];
  return {
    handoffId: handoff.id,
    inlineKeyboard: keyboardRows(actions),
    continuationMode: handoff.continuation_mode,
    autoRemaining: handoff.auto_remaining,
    scheduleAuto:
      handoff.auto_triggered === 1 && handoff.continuation_mode === 'bounded_auto' && handoff.auto_remaining > 0,
  };
}

export interface PrepareLearningHandoffArgs {
  session: Session;
  adapter: LearningDomainAdapter;
  messageOutId: string;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  autoTriggered: boolean;
  postFeedback?: boolean;
  db?: Database.Database;
}

export function prepareLearningHandoffIfEligible(args: PrepareLearningHandoffArgs): PreparedLearningHandoff | null {
  const db = args.db ?? getDb();
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    if (args.autoTriggered) pauseLearningAuto(courseKey, learnerKey, db);
    return null;
  }
  const existing = db
    .prepare('SELECT status FROM learning_handoffs WHERE message_out_id = ?')
    .get(args.messageOutId) as Pick<LearningHandoffRow, 'status'> | undefined;
  if (existing?.status === 'stale') return null;
  if (existing) return prepareLearningHandoff(args);

  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  const frontier = db
    .prepare(
      'SELECT episode_phase, active_activity_id FROM learning_frontiers WHERE course_key = ? AND learner_key = ?',
    )
    .get(courseKey, learnerKey) as Pick<HandoffFrontierRow, 'episode_phase' | 'active_activity_id'>;
  const eligible = args.postFeedback
    ? frontier.episode_phase === 'feedback_due' && frontier.active_activity_id !== null
    : frontier.episode_phase === 'ready' && frontier.active_activity_id === null;
  if (eligible) return prepareLearningHandoff(args);
  if (args.autoTriggered) pauseLearningAuto(courseKey, learnerKey, db);
  return null;
}

export function prepareLearningHandoff(args: PrepareLearningHandoffArgs): PreparedLearningHandoff {
  const db = args.db ?? getDb();
  const existing = db.prepare('SELECT * FROM learning_handoffs WHERE message_out_id = ?').get(args.messageOutId) as
    LearningHandoffRow | undefined;
  if (existing?.status === 'stale') {
    throw new Error('learning handoff was invalidated by a course revision');
  }
  if (existing) return renderPreparedHandoff(existing, db);

  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    throw new Error('learning handoff requires an active course');
  }
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  const now = new Date().toISOString();
  let handoffId = '';

  db.transaction(() => {
    const frontier = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as HandoffFrontierRow;
    const postFeedback = args.postFeedback === true;
    if (
      (!postFeedback && (frontier.episode_phase !== 'ready' || frontier.active_activity_id)) ||
      (postFeedback && (frontier.episode_phase !== 'feedback_due' || !frontier.active_activity_id))
    ) {
      throw new Error('learning handoff does not match the effective episode state');
    }

    let mode = frontier.continuation_mode;
    let remaining = frontier.auto_remaining;
    if (args.autoTriggered) {
      if (mode !== 'bounded_auto' || remaining <= 0) {
        throw new Error('automatic learning handoff has no active continuation budget');
      }
      remaining -= 1;
      if (remaining === 0) mode = 'manual';
      db.prepare(
        `UPDATE learning_frontiers
            SET continuation_mode = ?, auto_remaining = ?, updated_at = ?
          WHERE course_key = ? AND learner_key = ?`,
      ).run(mode, remaining, now, courseKey, learnerKey);
    }

    db.prepare(
      `UPDATE learning_handoff_actions
          SET status = 'stale'
        WHERE status = 'pending'
          AND handoff_id IN (
            SELECT id FROM learning_handoffs
             WHERE course_key = ? AND learner_key = ? AND status = 'pending'
          )`,
    ).run(courseKey, learnerKey);
    db.prepare(
      `UPDATE learning_handoffs SET status = 'stale'
        WHERE course_key = ? AND learner_key = ? AND status = 'pending'`,
    ).run(courseKey, learnerKey);

    handoffId = newId('lh');
    db.prepare(
      `INSERT INTO learning_handoffs
         (id, course_key, learner_key, agent_group_id, session_id,
          message_out_id, platform_id, channel_type, thread_id,
          frontier_version, episode_version, continuation_mode, auto_remaining,
          auto_triggered, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      handoffId,
      courseKey,
      learnerKey,
      args.session.agent_group_id,
      args.session.id,
      args.messageOutId,
      args.platformId,
      args.channelType,
      args.threadId,
      frontier.version,
      frontier.episode_version + (postFeedback ? 1 : 0),
      mode,
      remaining,
      args.autoTriggered ? 1 : 0,
      now,
    );

    const insert = db.prepare(
      `INSERT INTO learning_handoff_actions
         (token, handoff_id, action_key, label, selected_label)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const action of mode === 'bounded_auto' ? AUTO_ACTIONS : MANUAL_ACTIONS) {
      insert.run(handoffToken(), handoffId, action.key, action.label, action.selectedLabel);
    }
  })();

  const row = db.prepare('SELECT * FROM learning_handoffs WHERE id = ?').get(handoffId) as LearningHandoffRow;
  return renderPreparedHandoff(row, db);
}

export function getLearningHandoffActionContext(
  token: string,
  db: Database.Database = getDb(),
): LearningHandoffActionContext | undefined {
  const row = db
    .prepare(
      `SELECT
         a.token, a.handoff_id, a.action_key, a.label, a.selected_label,
         a.status, a.callback_query_id, a.consumed_by, a.consumed_at,
         h.id AS h_id, h.course_key, h.learner_key, h.agent_group_id,
         h.session_id, h.message_out_id, h.platform_id, h.channel_type,
         h.thread_id, h.frontier_version, h.episode_version,
         h.continuation_mode, h.auto_remaining, h.auto_triggered,
         h.status AS h_status, h.selected_action_key, h.platform_message_id,
         h.created_at, h.completed_at
       FROM learning_handoff_actions a
       JOIN learning_handoffs h ON h.id = a.handoff_id
       WHERE a.token = ?`,
    )
    .get(token) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    action: {
      token: String(row.token),
      handoff_id: String(row.handoff_id),
      action_key: row.action_key as LearningHandoffActionKey,
      label: String(row.label),
      selected_label: String(row.selected_label),
      status: row.status as LearningHandoffActionRow['status'],
      callback_query_id: row.callback_query_id == null ? null : String(row.callback_query_id),
      consumed_by: row.consumed_by == null ? null : String(row.consumed_by),
      consumed_at: row.consumed_at == null ? null : String(row.consumed_at),
    },
    handoff: {
      id: String(row.h_id),
      course_key: String(row.course_key),
      learner_key: String(row.learner_key),
      agent_group_id: String(row.agent_group_id),
      session_id: String(row.session_id),
      message_out_id: String(row.message_out_id),
      platform_id: row.platform_id == null ? null : String(row.platform_id),
      channel_type: row.channel_type == null ? null : String(row.channel_type),
      thread_id: row.thread_id == null ? null : String(row.thread_id),
      frontier_version: Number(row.frontier_version),
      episode_version: Number(row.episode_version),
      continuation_mode: row.continuation_mode as LearningContinuationMode,
      auto_remaining: Number(row.auto_remaining),
      auto_triggered: Number(row.auto_triggered) as 0 | 1,
      status: row.h_status as LearningHandoffRow['status'],
      selected_action_key:
        row.selected_action_key == null ? null : (String(row.selected_action_key) as LearningHandoffActionKey),
      platform_message_id: row.platform_message_id == null ? null : String(row.platform_message_id),
      created_at: String(row.created_at),
      completed_at: row.completed_at == null ? null : String(row.completed_at),
    },
  };
}

export function consumeLearningHandoffAction(args: {
  token: string;
  callbackQueryId: string;
  actorUserId: string;
  db?: Database.Database;
}): ConsumeLearningHandoffResult {
  const db = args.db ?? getDb();
  return db.transaction((): ConsumeLearningHandoffResult => {
    const replay = db
      .prepare('SELECT token FROM learning_handoff_actions WHERE callback_query_id = ?')
      .get(args.callbackQueryId) as { token: string } | undefined;
    if (replay) {
      const context = getLearningHandoffActionContext(replay.token, db);
      return context ? { status: 'duplicate', context } : { status: 'unknown' };
    }
    const context = getLearningHandoffActionContext(args.token, db);
    if (!context) return { status: 'unknown' };
    if (context.action.status === 'completed') return { status: 'duplicate', context };

    const frontier = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(context.handoff.course_key, context.handoff.learner_key) as HandoffFrontierRow | undefined;
    if (
      !frontier ||
      context.handoff.status !== 'pending' ||
      context.action.status !== 'pending' ||
      frontier.version !== context.handoff.frontier_version ||
      frontier.episode_version !== context.handoff.episode_version ||
      frontier.episode_phase !== 'ready' ||
      frontier.active_activity_id !== null
    ) {
      db.prepare(
        "UPDATE learning_handoff_actions SET status = 'stale' WHERE handoff_id = ? AND status = 'pending'",
      ).run(context.handoff.id);
      db.prepare("UPDATE learning_handoffs SET status = 'stale' WHERE id = ? AND status = 'pending'").run(
        context.handoff.id,
      );
      return { status: 'stale', context };
    }

    const now = new Date().toISOString();
    const claimed = db
      .prepare(
        `UPDATE learning_handoff_actions
            SET status = 'completed', callback_query_id = ?, consumed_by = ?, consumed_at = ?
          WHERE token = ? AND status = 'pending'`,
      )
      .run(args.callbackQueryId, args.actorUserId, now, args.token);
    if (claimed.changes !== 1) return { status: 'duplicate', context };

    db.prepare(
      "UPDATE learning_handoff_actions SET status = 'stale' WHERE handoff_id = ? AND token <> ? AND status = 'pending'",
    ).run(context.handoff.id, args.token);
    db.prepare(
      `UPDATE learning_handoffs
          SET status = 'completed', selected_action_key = ?, completed_at = ?
        WHERE id = ? AND status = 'pending'`,
    ).run(context.action.action_key, now, context.handoff.id);

    const enabling = context.action.action_key === 'enable_auto';
    db.prepare(
      `UPDATE learning_frontiers
          SET continuation_mode = ?, auto_remaining = ?, updated_at = ?
        WHERE course_key = ? AND learner_key = ?`,
    ).run(
      enabling ? 'bounded_auto' : 'manual',
      enabling ? 3 : 0,
      now,
      context.handoff.course_key,
      context.handoff.learner_key,
    );
    return { status: 'accepted', context };
  })();
}

export function pauseLearningAuto(courseKey: string, learnerKey: string, db: Database.Database = getDb()): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `UPDATE learning_frontiers
          SET continuation_mode = 'manual', auto_remaining = 0, updated_at = ?
        WHERE course_key = ? AND learner_key = ?
          AND (continuation_mode <> 'manual' OR auto_remaining <> 0)`,
    ).run(now, courseKey, learnerKey);
    db.prepare(
      `UPDATE learning_handoff_actions
          SET status = 'stale'
        WHERE status = 'pending'
          AND handoff_id IN (
            SELECT id FROM learning_handoffs
             WHERE course_key = ? AND learner_key = ? AND status = 'pending'
          )`,
    ).run(courseKey, learnerKey);
    db.prepare(
      `UPDATE learning_handoffs SET status = 'stale'
        WHERE course_key = ? AND learner_key = ? AND status = 'pending'`,
    ).run(courseKey, learnerKey);
  })();
}

export function updateLearningHandoffPlatformMessage(
  messageOutId: string,
  platformMessageId: string,
  db: Database.Database = getDb(),
): void {
  db.prepare('UPDATE learning_handoffs SET platform_message_id = ? WHERE message_out_id = ?').run(
    platformMessageId,
    messageOutId,
  );
}
