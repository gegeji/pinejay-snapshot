import {
  LEARNING_ACTIVITY_REASONS,
  LEARNING_CONTINUATION_POLICIES,
  LEARNING_DELIVERY_KINDS,
  LEARNING_RESPONSE_KINDS,
} from '../../shared/contracts/shared/learning-vocabulary.js';
import { isInternalPromptSummary } from './summary-shape.js';
import { randomBytes } from 'crypto';
import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import type { Session } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { isLearningMove } from './adapter.js';
import { getEffectiveLearningAdapter, isLearningCourseActive } from './course.js';
import { LearningPreconditionError } from './errors.js';
import type {
  LearningActivityManifest,
  LearningDomainAdapter,
  LearningEvidenceInput,
  LearningEvidenceFrontierPatch,
  LearningFrontier,
  LearningFrontierPatch,
  LearningStateUpdateInput,
  PreparedLearningActivity,
} from './types.js';

interface FrontierRow {
  course_key: string;
  learner_key: string;
  adapter_id: string;
  adapter_version: string;
  version: number;
  anchor_goal: string;
  active_question: string;
  active_concepts_json: string;
  prerequisite_gaps_json: string;
  open_inquiries_json: string;
  evidence_summary_json: string;
  review_due_json: string;
  next_move_candidates_json: string;
  episode_phase: LearningFrontier['episode_phase'];
  episode_version: number;
  active_activity_id: string | null;
  main_path_position: string;
  focus_outcomes_json: string;
  detour_stack_json: string;
  last_delivery_json: string;
  consecutive_activity_count: number;
  continuation_mode: LearningFrontier['continuation_mode'];
  auto_remaining: number;
  created_at: string;
  updated_at: string;
}

export interface LearningActivityRow {
  id: string;
  course_key: string;
  learner_key: string;
  agent_group_id: string;
  session_id: string;
  message_out_id: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  move: string;
  target_concepts_json: string;
  manifest_json: string;
  frontier_version: number;
  goal_ids_json: string;
  activity_reason: LearningActivityManifest['activity_reason'];
  continuation_policy: LearningActivityManifest['continuation_policy'];
  status: 'pending' | 'completed' | 'stale';
  selected_action_key: string | null;
  selected_response_json: string | null;
  platform_message_id: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface LearningActionRow {
  token: string;
  activity_id: string;
  action_key: string;
  label: string;
  selected_label: string;
  value_json: string;
  evidence_key: string | null;
  status: 'pending' | 'completed' | 'stale';
  callback_query_id: string | null;
  consumed_by: string | null;
  consumed_at: string | null;
}

export interface LearningActionContext {
  action: LearningActionRow;
  activity: LearningActivityRow;
}

export type ConsumeLearningActionResult =
  | { status: 'accepted'; context: LearningActionContext; frontierVersion: number }
  | { status: 'duplicate' | 'stale'; context: LearningActionContext }
  | { status: 'unknown' };

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function jsonSize(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === 'string' ? encoded.length : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

type LearningStateTransitionEvent =
  | 'activity_sent'
  | 'button_response'
  | 'text_response'
  | 'feedback_delivered'
  | 'teaching_delivered'
  | 'enter_detour'
  | 'return_to_main'
  | 'advance_main_path'
  | 'stale_activity_released';

function insertLearningStateTransition(
  db: Database.Database,
  args: {
    courseKey: string;
    learnerKey: string;
    episodeVersion: number;
    fromPhase: LearningFrontier['episode_phase'];
    toPhase: LearningFrontier['episode_phase'];
    event: LearningStateTransitionEvent;
    activityId?: string | null;
    metadata?: unknown;
    now: string;
  },
): void {
  db.prepare(
    `INSERT INTO learning_state_transitions
       (id, course_key, learner_key, episode_version, from_phase, to_phase,
        event, activity_id, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId('lst'),
    args.courseKey,
    args.learnerKey,
    args.episodeVersion,
    args.fromPhase,
    args.toPhase,
    args.event,
    args.activityId ?? null,
    JSON.stringify(args.metadata ?? {}),
    args.now,
  );
}

function toFrontier(row: FrontierRow): LearningFrontier {
  return {
    course_key: row.course_key,
    learner_key: row.learner_key,
    adapter_id: row.adapter_id,
    adapter_version: row.adapter_version,
    version: row.version,
    anchor_goal: row.anchor_goal,
    active_question: row.active_question,
    active_concepts: parseJson(row.active_concepts_json),
    prerequisite_gaps: parseJson(row.prerequisite_gaps_json),
    open_inquiries: parseJson(row.open_inquiries_json),
    evidence_summary: parseJson(row.evidence_summary_json),
    review_due: parseJson(row.review_due_json),
    next_move_candidates: parseJson(row.next_move_candidates_json),
    episode_phase: row.episode_phase,
    episode_version: row.episode_version,
    active_activity_id: row.active_activity_id,
    main_path_position: row.main_path_position,
    focus_outcomes: parseJson(row.focus_outcomes_json),
    detour_stack: parseJson(row.detour_stack_json),
    last_delivery: parseJson(row.last_delivery_json),
    consecutive_activity_count: row.consecutive_activity_count,
    continuation_mode: row.continuation_mode,
    auto_remaining: row.auto_remaining,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function learningCourseKey(session: Session): string {
  return session.logical_channel_id || `agent:${session.agent_group_id}`;
}

export function ensureLearningFrontier(
  courseKey: string,
  learnerKey: string,
  adapter: LearningDomainAdapter,
  db: Database.Database = getDb(),
): LearningFrontier {
  const existing = db
    .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
    .get(courseKey, learnerKey) as FrontierRow | undefined;
  if (existing) {
    const initial = adapter.initial_frontier ?? {};
    if (!existing.main_path_position && initial.main_path_position) {
      db.prepare(
        `UPDATE learning_frontiers
            SET main_path_position = ?, focus_outcomes_json = ?, adapter_version = ?, updated_at = ?
          WHERE course_key = ? AND learner_key = ? AND main_path_position = ''`,
      ).run(
        initial.main_path_position,
        JSON.stringify(initial.focus_outcomes ?? []),
        adapter.adapter_version,
        new Date().toISOString(),
        courseKey,
        learnerKey,
      );
      return toFrontier(
        db
          .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
          .get(courseKey, learnerKey) as FrontierRow,
      );
    }
    return toFrontier(existing);
  }

  const now = new Date().toISOString();
  const initial = adapter.initial_frontier ?? {};
  db.prepare(
    `INSERT INTO learning_frontiers
       (course_key, learner_key, adapter_id, adapter_version, version,
        anchor_goal, active_question, active_concepts_json,
        prerequisite_gaps_json, open_inquiries_json, evidence_summary_json,
        review_due_json, next_move_candidates_json, main_path_position,
        focus_outcomes_json, detour_stack_json, last_delivery_json,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    courseKey,
    learnerKey,
    adapter.id,
    adapter.adapter_version,
    initial.anchor_goal ?? adapter.anchor_goal,
    initial.active_question ?? '',
    JSON.stringify(initial.active_concepts ?? []),
    JSON.stringify(initial.prerequisite_gaps ?? []),
    JSON.stringify(initial.open_inquiries ?? []),
    JSON.stringify(initial.evidence_summary ?? []),
    JSON.stringify(initial.review_due ?? []),
    JSON.stringify(initial.next_move_candidates ?? []),
    initial.main_path_position ?? '',
    JSON.stringify(initial.focus_outcomes ?? []),
    JSON.stringify(initial.detour_stack ?? []),
    JSON.stringify(initial.last_delivery ?? null),
    now,
    now,
  );
  return toFrontier(
    db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as FrontierRow,
  );
}

function invalidManifest(message: string): LearningPreconditionError {
  return new LearningPreconditionError(message, {
    reason: 'learning-manifest-invalid',
    throwSite: 'src/extensions/learning/store.ts:validateManifest',
  });
}

function validateManifest(raw: unknown): LearningActivityManifest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw invalidManifest('learning manifest must be an object');
  const manifest = raw as Partial<LearningActivityManifest>;
  if (manifest.schema !== 'nanoclaw.learning-ui.v1') throw invalidManifest('unsupported learning manifest schema');
  if (typeof manifest.activity_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(manifest.activity_id))
    throw invalidManifest('activity_id must contain 1-64 safe characters');
  if (!Number.isInteger(manifest.frontier_version) || (manifest.frontier_version ?? -1) < 0) {
    throw invalidManifest('frontier_version must be a non-negative integer');
  }
  if (!isLearningMove(manifest.move)) throw invalidManifest(`unknown learning move: ${String(manifest.move)}`);
  if (
    !Array.isArray(manifest.goal_ids) ||
    manifest.goal_ids.length === 0 ||
    manifest.goal_ids.length > 8 ||
    manifest.goal_ids.some((goal) => typeof goal !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(goal))
  ) {
    throw invalidManifest('goal_ids must contain 1-8 safe course outcome ids');
  }
  const activityReasons: ReadonlySet<string> = new Set(LEARNING_ACTIVITY_REASONS);
  if (!manifest.activity_reason || !activityReasons.has(manifest.activity_reason)) {
    throw invalidManifest('unknown learning activity reason');
  }
  const continuationPolicies: ReadonlySet<string> = new Set(LEARNING_CONTINUATION_POLICIES);
  if (!manifest.continuation_policy || !continuationPolicies.has(manifest.continuation_policy)) {
    throw invalidManifest('unknown learning continuation policy');
  }
  if (typeof manifest.title !== 'string' || manifest.title.length === 0 || manifest.title.length > 120) {
    throw invalidManifest('title must contain 1-120 characters');
  }
  if (typeof manifest.prompt !== 'string' || manifest.prompt.length === 0 || manifest.prompt.length > 1800) {
    throw invalidManifest('prompt must contain 1-1800 characters');
  }
  const responseKinds: ReadonlySet<string> = new Set(LEARNING_RESPONSE_KINDS);
  if (!manifest.response_kind || !responseKinds.has(manifest.response_kind))
    throw invalidManifest('unknown response_kind');
  if (
    !Array.isArray(manifest.target_concepts) ||
    manifest.target_concepts.length > 12 ||
    manifest.target_concepts.some(
      (concept) => typeof concept !== 'string' || concept.length === 0 || concept.length > 120,
    )
  ) {
    throw invalidManifest('target_concepts must contain at most 12 non-empty strings');
  }
  if (!Array.isArray(manifest.actions) || manifest.actions.length > 8)
    throw invalidManifest('actions must contain at most 8 items');
  const seen = new Set<string>();
  for (const action of manifest.actions) {
    if (!action || typeof action.key !== 'string' || !/^[a-z0-9_.-]{1,32}$/i.test(action.key)) {
      throw invalidManifest('action key must be 1-32 safe characters');
    }
    if (seen.has(action.key)) throw invalidManifest(`duplicate action key: ${action.key}`);
    seen.add(action.key);
    if (typeof action.label !== 'string' || action.label.length === 0 || action.label.length > 80) {
      throw invalidManifest('action label must contain 1-80 characters');
    }
    if (
      action.selected_label !== undefined &&
      (typeof action.selected_label !== 'string' || action.selected_label.length > 100)
    ) {
      throw invalidManifest('selected_label must contain at most 100 characters');
    }
    if (
      action.evidence_key !== undefined &&
      (typeof action.evidence_key !== 'string' || action.evidence_key.length > 120)
    ) {
      throw invalidManifest('evidence_key must contain at most 120 characters');
    }
    if (jsonSize(action.value ?? action.key) > 1000) {
      throw invalidManifest('action value is too large');
    }
  }
  if (manifest.actions.length === 0 && !['text_reply', 'voice_reply'].includes(manifest.response_kind)) {
    throw invalidManifest('button response kinds require at least one action');
  }
  if (
    manifest.accessibility_summary !== undefined &&
    (typeof manifest.accessibility_summary !== 'string' || manifest.accessibility_summary.length > 500)
  ) {
    throw invalidManifest('accessibility_summary must contain at most 500 characters');
  }
  return manifest as LearningActivityManifest;
}

function token(): string {
  return randomBytes(16).toString('base64url');
}

function callbackData(actionToken: string): string {
  const data = `lui:${actionToken}`;
  if (Buffer.byteLength(data, 'utf8') > 64) throw new Error('learning callback_data exceeds Telegram limit');
  return data;
}

function assertLearningCourseActive(
  courseKey: string,
  learnerKey: string,
  effectiveAdapter: LearningDomainAdapter,
  db: Database.Database,
): void {
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    throw new LearningPreconditionError('learning activities require an active course', {
      reason: 'learning-course-inactive',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningActivity',
    });
  }
}

function assertLearningActivityGoalsDeclared(
  manifest: LearningActivityManifest,
  effectiveAdapter: LearningDomainAdapter,
): void {
  const declaredGoals = new Set(
    (effectiveAdapter.course_design?.outcomes ?? effectiveAdapter.competence_model)
      .map((entry) =>
        typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).id === 'string'
          ? String((entry as Record<string, unknown>).id)
          : '',
      )
      .filter(Boolean),
  );
  if (declaredGoals.size > 0 && manifest.goal_ids.some((goalId) => !declaredGoals.has(goalId))) {
    throw new LearningPreconditionError(
      'learning activity goal_ids must reference declared course outcomes or competencies',
      {
        reason: 'learning-goal-undeclared',
        throwSite: 'src/extensions/learning/store.ts:prepareLearningActivity',
      },
    );
  }
}

function assertFrontierAcceptsActivity(manifest: LearningActivityManifest, frontier: FrontierRow): void {
  if (manifest.frontier_version !== frontier.version) {
    throw new LearningPreconditionError(
      `stale learning manifest: frontier version ${manifest.frontier_version}, current ${frontier.version}`,
      {
        reason: 'learning-manifest-stale-frontier',
        throwSite: 'src/extensions/learning/store.ts:prepareLearningActivity',
      },
    );
  }
  if (frontier.episode_phase !== 'ready' || frontier.active_activity_id) {
    throw new LearningPreconditionError(
      `learning episode is ${frontier.episode_phase}; complete the active response and feedback before sending another activity`,
      {
        reason: 'learning-episode-phase-conflict',
        throwSite: 'src/extensions/learning/store.ts:prepareLearningActivity',
      },
    );
  }
}

export function checkLearningActivityLead(args: {
  session: Session;
  rawManifest: unknown;
  adapter: LearningDomainAdapter;
  db?: Database.Database;
}): void {
  const db = args.db ?? getDb();
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  assertLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db);
  const manifest = validateManifest(args.rawManifest);
  const card = db
    .prepare('SELECT status, platform_message_id FROM learning_activities WHERE id = ?')
    .get(manifest.activity_id) as Pick<LearningActivityRow, 'status' | 'platform_message_id'> | undefined;
  if (card) {
    if (card.status === 'stale' && !card.platform_message_id) {
      throw new LearningPreconditionError('learning activity is no longer current', {
        reason: 'learning-activity-superseded',
        throwSite: 'src/extensions/learning/store.ts:checkLearningActivityLead',
      });
    }
    return;
  }
  assertLearningActivityGoalsDeclared(manifest, effectiveAdapter);
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  const frontier = db
    .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
    .get(courseKey, learnerKey) as FrontierRow;
  assertFrontierAcceptsActivity(manifest, frontier);
}

export function releaseUndeliveredLearningActivity(messageOutId: string, db: Database.Database = getDb()): boolean {
  return db.transaction((): boolean => {
    const activity = db.prepare('SELECT * FROM learning_activities WHERE message_out_id = ?').get(messageOutId) as
      LearningActivityRow | undefined;
    if (!activity || activity.status !== 'pending') return false;
    db.prepare("UPDATE learning_actions SET status = 'stale' WHERE activity_id = ? AND status = 'pending'").run(
      activity.id,
    );
    db.prepare("UPDATE learning_activities SET status = 'stale' WHERE id = ? AND status = 'pending'").run(activity.id);
    const frontier = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(activity.course_key, activity.learner_key) as FrontierRow | undefined;
    if (frontier?.episode_phase !== 'awaiting_response' || frontier.active_activity_id !== activity.id) return true;
    const now = new Date().toISOString();
    const nextEpisodeVersion = frontier.episode_version + 1;
    db.prepare(
      `UPDATE learning_frontiers
          SET episode_phase = 'ready', episode_version = ?, active_activity_id = NULL,
              consecutive_activity_count = MAX(consecutive_activity_count - 1, 0), updated_at = ?
        WHERE course_key = ? AND learner_key = ? AND episode_version = ?`,
    ).run(nextEpisodeVersion, now, activity.course_key, activity.learner_key, frontier.episode_version);
    insertLearningStateTransition(db, {
      courseKey: activity.course_key,
      learnerKey: activity.learner_key,
      episodeVersion: nextEpisodeVersion,
      fromPhase: 'awaiting_response',
      toPhase: 'ready',
      event: 'stale_activity_released',
      activityId: activity.id,
      metadata: { reason: 'delivery-cancelled' },
      now,
    });
    return true;
  })();
}

export function prepareLearningActivity(args: {
  session: Session;
  messageOutId: string;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  rawManifest: unknown;
  adapter: LearningDomainAdapter;
  db?: Database.Database;
}): PreparedLearningActivity {
  const db = args.db ?? getDb();
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  assertLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db);
  const existing = db.prepare('SELECT * FROM learning_activities WHERE message_out_id = ?').get(args.messageOutId) as
    LearningActivityRow | undefined;
  if (existing) {
    if (existing.status !== 'pending') {
      throw new LearningPreconditionError('learning activity is no longer current', {
        reason: 'learning-activity-superseded',
        throwSite: 'src/extensions/learning/store.ts:prepareLearningActivity',
      });
    }
    return renderPreparedActivity(existing, db);
  }

  const manifest = validateManifest(args.rawManifest);
  assertLearningActivityGoalsDeclared(manifest, effectiveAdapter);
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  const now = new Date().toISOString();
  db.transaction(() => {
    const frontier = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as FrontierRow;
    assertFrontierAcceptsActivity(manifest, frontier);
    db.prepare(
      `INSERT INTO learning_activities
         (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
          platform_id, channel_type, thread_id, move, target_concepts_json,
          manifest_json, frontier_version, goal_ids_json, activity_reason,
          continuation_policy, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      manifest.activity_id,
      courseKey,
      learnerKey,
      args.session.agent_group_id,
      args.session.id,
      args.messageOutId,
      args.platformId,
      args.channelType,
      args.threadId,
      manifest.move,
      JSON.stringify(manifest.target_concepts),
      JSON.stringify(manifest),
      manifest.frontier_version,
      JSON.stringify(manifest.goal_ids),
      manifest.activity_reason,
      manifest.continuation_policy,
      now,
    );
    const insertAction = db.prepare(
      `INSERT INTO learning_actions
         (token, activity_id, action_key, label, selected_label, value_json, evidence_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const action of manifest.actions) {
      insertAction.run(
        token(),
        manifest.activity_id,
        action.key,
        action.label,
        action.selected_label ?? action.label,
        JSON.stringify(action.value ?? action.key),
        action.evidence_key ?? null,
      );
    }
    const nextEpisodeVersion = frontier.episode_version + 1;
    db.prepare(
      `UPDATE learning_frontiers
          SET episode_phase = 'awaiting_response', episode_version = ?,
              active_activity_id = ?, consecutive_activity_count = consecutive_activity_count + 1,
              last_delivery_json = ?, updated_at = ?
        WHERE course_key = ? AND learner_key = ? AND episode_version = ?`,
    ).run(
      nextEpisodeVersion,
      manifest.activity_id,
      JSON.stringify({
        kind: 'reflection',
        summary: `Activity sent: ${manifest.title}`,
        goal_ids: manifest.goal_ids,
        delivered_at: now,
      }),
      now,
      courseKey,
      learnerKey,
      frontier.episode_version,
    );
    insertLearningStateTransition(db, {
      courseKey,
      learnerKey,
      episodeVersion: nextEpisodeVersion,
      fromPhase: 'ready',
      toPhase: 'awaiting_response',
      event: 'activity_sent',
      activityId: manifest.activity_id,
      metadata: {
        goal_ids: manifest.goal_ids,
        reason: manifest.activity_reason,
        continuation_policy: manifest.continuation_policy,
      },
      now,
    });
  })();
  const row = db
    .prepare('SELECT * FROM learning_activities WHERE id = ?')
    .get(manifest.activity_id) as LearningActivityRow;
  return renderPreparedActivity(row, db);
}

function renderPreparedActivity(activity: LearningActivityRow, db: Database.Database): PreparedLearningActivity {
  const manifest = parseJson<LearningActivityManifest>(activity.manifest_json);
  const actions = db
    .prepare('SELECT * FROM learning_actions WHERE activity_id = ? ORDER BY rowid')
    .all(activity.id) as LearningActionRow[];
  const inlineKeyboard = actions.map((action) => [{ text: action.label, callback_data: callbackData(action.token) }]);
  return {
    activityId: activity.id,
    text: `**${manifest.title}**\n\n${manifest.prompt}`,
    inlineKeyboard,
    forceReply: manifest.response_kind === 'text_reply' || manifest.response_kind === 'voice_reply',
  };
}

export function listLearningActionOptions(
  activityId: string,
  db: Database.Database = getDb(),
): Array<{ token: string; label: string }> {
  return db
    .prepare('SELECT token, label FROM learning_actions WHERE activity_id = ? ORDER BY rowid')
    .all(activityId) as Array<{ token: string; label: string }>;
}

export function updateLearningActivityPlatformMessage(
  messageOutId: string,
  platformMessageId: string,
  db: Database.Database = getDb(),
): void {
  db.prepare('UPDATE learning_activities SET platform_message_id = ? WHERE message_out_id = ?').run(
    platformMessageId,
    messageOutId,
  );
}

export function getActiveLearningActivity(
  courseKey: string,
  learnerKey: string,
  db: Database.Database = getDb(),
): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT ui.id, ui.move, ui.target_concepts_json, ui.goal_ids_json, ui.activity_reason,
              ui.continuation_policy, ui.manifest_json, ui.frontier_version, ui.status, ui.created_at
         FROM learning_frontiers f
         JOIN learning_activities ui ON ui.id = f.active_activity_id
        WHERE f.course_key = ? AND f.learner_key = ?
        LIMIT 1`,
    )
    .get(courseKey, learnerKey) as
    | {
        id: string;
        move: string;
        target_concepts_json: string;
        goal_ids_json: string;
        activity_reason: string;
        continuation_policy: string;
        manifest_json: string;
        frontier_version: number;
        status: string;
        created_at: string;
      }
    | undefined;
  if (!row) return null;
  const manifest = parseJson<LearningActivityManifest>(row.manifest_json);
  return {
    id: row.id,
    move: row.move,
    target_concepts: parseJson(row.target_concepts_json),
    goal_ids: parseJson(row.goal_ids_json),
    activity_reason: row.activity_reason,
    continuation_policy: row.continuation_policy,
    response_kind: manifest.response_kind,
    title: manifest.title,
    prompt: manifest.prompt,
    frontier_version: row.frontier_version,
    status: row.status,
    created_at: row.created_at,
  };
}

export function getLearningActionContext(
  actionToken: string,
  db: Database.Database = getDb(),
): LearningActionContext | undefined {
  const row = db
    .prepare(
      `SELECT
         a.token, a.activity_id, a.action_key, a.label, a.selected_label,
         a.value_json, a.evidence_key, a.status, a.callback_query_id,
         a.consumed_by, a.consumed_at,
         ui.id AS ui_id, ui.course_key, ui.learner_key, ui.agent_group_id,
         ui.session_id, ui.message_out_id, ui.platform_id, ui.channel_type,
         ui.thread_id, ui.move, ui.target_concepts_json, ui.manifest_json,
         ui.frontier_version, ui.goal_ids_json, ui.activity_reason,
         ui.continuation_policy, ui.status AS ui_status,
         ui.selected_action_key, ui.selected_response_json,
         ui.platform_message_id, ui.created_at, ui.completed_at
       FROM learning_actions a
       JOIN learning_activities ui ON ui.id = a.activity_id
       WHERE a.token = ?`,
    )
    .get(actionToken) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    action: {
      token: String(row.token),
      activity_id: String(row.activity_id),
      action_key: String(row.action_key),
      label: String(row.label),
      selected_label: String(row.selected_label),
      value_json: String(row.value_json),
      evidence_key: row.evidence_key == null ? null : String(row.evidence_key),
      status: row.status as LearningActionRow['status'],
      callback_query_id: row.callback_query_id == null ? null : String(row.callback_query_id),
      consumed_by: row.consumed_by == null ? null : String(row.consumed_by),
      consumed_at: row.consumed_at == null ? null : String(row.consumed_at),
    },
    activity: {
      id: String(row.ui_id),
      course_key: String(row.course_key),
      learner_key: String(row.learner_key),
      agent_group_id: String(row.agent_group_id),
      session_id: String(row.session_id),
      message_out_id: String(row.message_out_id),
      platform_id: row.platform_id == null ? null : String(row.platform_id),
      channel_type: row.channel_type == null ? null : String(row.channel_type),
      thread_id: row.thread_id == null ? null : String(row.thread_id),
      move: String(row.move),
      target_concepts_json: String(row.target_concepts_json),
      manifest_json: String(row.manifest_json),
      frontier_version: Number(row.frontier_version),
      goal_ids_json: String(row.goal_ids_json),
      activity_reason: row.activity_reason as LearningActivityRow['activity_reason'],
      continuation_policy: row.continuation_policy as LearningActivityRow['continuation_policy'],
      status: row.ui_status as LearningActivityRow['status'],
      selected_action_key: row.selected_action_key == null ? null : String(row.selected_action_key),
      selected_response_json: row.selected_response_json == null ? null : String(row.selected_response_json),
      platform_message_id: row.platform_message_id == null ? null : String(row.platform_message_id),
      created_at: String(row.created_at),
      completed_at: row.completed_at == null ? null : String(row.completed_at),
    },
  };
}

export function consumeLearningAction(args: {
  token: string;
  callbackQueryId: string;
  actorUserId: string;
  db?: Database.Database;
}): ConsumeLearningActionResult {
  const db = args.db ?? getDb();
  return db.transaction((): ConsumeLearningActionResult => {
    const already = db
      .prepare('SELECT token FROM learning_actions WHERE callback_query_id = ?')
      .get(args.callbackQueryId) as { token: string } | undefined;
    if (already) {
      const context = getLearningActionContext(already.token, db);
      return context ? { status: 'duplicate', context } : { status: 'unknown' };
    }
    const context = getLearningActionContext(args.token, db);
    if (!context) return { status: 'unknown' };
    if (context.action.status === 'completed') return { status: 'duplicate', context };

    const frontier = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(context.activity.course_key, context.activity.learner_key) as FrontierRow | undefined;
    if (
      !frontier ||
      context.activity.status !== 'pending' ||
      context.action.status !== 'pending' ||
      frontier.version !== context.activity.frontier_version ||
      frontier.episode_phase !== 'awaiting_response' ||
      frontier.active_activity_id !== context.activity.id
    ) {
      db.prepare("UPDATE learning_actions SET status = 'stale' WHERE activity_id = ? AND status = 'pending'").run(
        context.activity.id,
      );
      db.prepare("UPDATE learning_activities SET status = 'stale' WHERE id = ? AND status = 'pending'").run(
        context.activity.id,
      );
      if (frontier?.episode_phase === 'awaiting_response' && frontier.active_activity_id === context.activity.id) {
        const now = new Date().toISOString();
        const nextEpisodeVersion = frontier.episode_version + 1;
        db.prepare(
          `UPDATE learning_frontiers
              SET episode_phase = 'ready', episode_version = ?, active_activity_id = NULL, updated_at = ?
            WHERE course_key = ? AND learner_key = ? AND episode_version = ?`,
        ).run(
          nextEpisodeVersion,
          now,
          context.activity.course_key,
          context.activity.learner_key,
          frontier.episode_version,
        );
        insertLearningStateTransition(db, {
          courseKey: context.activity.course_key,
          learnerKey: context.activity.learner_key,
          episodeVersion: nextEpisodeVersion,
          fromPhase: 'awaiting_response',
          toPhase: 'ready',
          event: 'stale_activity_released',
          activityId: context.activity.id,
          now,
        });
      }
      return { status: 'stale', context };
    }

    const now = new Date().toISOString();
    const claimed = db
      .prepare(
        `UPDATE learning_actions
            SET status = 'completed', callback_query_id = ?, consumed_by = ?, consumed_at = ?
          WHERE token = ? AND status = 'pending'`,
      )
      .run(args.callbackQueryId, args.actorUserId, now, args.token);
    if (claimed.changes !== 1) return { status: 'duplicate', context };

    db.prepare(
      "UPDATE learning_actions SET status = 'stale' WHERE activity_id = ? AND token <> ? AND status = 'pending'",
    ).run(context.activity.id, args.token);
    db.prepare(
      `UPDATE learning_activities
          SET status = 'completed', selected_action_key = ?,
              selected_response_json = ?, completed_at = ?
        WHERE id = ? AND status = 'pending'`,
    ).run(context.action.action_key, context.action.value_json, now, context.activity.id);

    const nextVersion = frontier.version + 1;
    const concepts = parseJson<string[]>(context.activity.target_concepts_json);
    const oldSummary = parseJson<unknown[]>(frontier.evidence_summary_json);
    const observation = {
      move: context.activity.move,
      concept_id: concepts[0] ?? null,
      evidence_key: context.action.evidence_key,
      response: parseJson(context.action.value_json),
      observed_at: now,
    };
    const summary = [...oldSummary, observation].slice(-24);
    const nextEpisodeVersion = frontier.episode_version + 1;
    db.prepare(
      `UPDATE learning_frontiers
          SET version = ?, evidence_summary_json = ?, episode_phase = 'feedback_due',
              episode_version = ?, updated_at = ?
        WHERE course_key = ? AND learner_key = ? AND version = ?`,
    ).run(
      nextVersion,
      JSON.stringify(summary),
      nextEpisodeVersion,
      now,
      context.activity.course_key,
      context.activity.learner_key,
      frontier.version,
    );
    db.prepare(
      `INSERT INTO learning_evidence
         (id, course_key, learner_key, activity_id, move, concept_id,
          evidence_key, response_json, correctness, confidence, actor_user_id,
          frontier_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      newId('le'),
      context.activity.course_key,
      context.activity.learner_key,
      context.activity.id,
      context.activity.move,
      concepts[0] ?? null,
      context.action.evidence_key,
      context.action.value_json,
      args.actorUserId,
      nextVersion,
      now,
    );
    insertLearningStateTransition(db, {
      courseKey: context.activity.course_key,
      learnerKey: context.activity.learner_key,
      episodeVersion: nextEpisodeVersion,
      fromPhase: 'awaiting_response',
      toPhase: 'feedback_due',
      event: 'button_response',
      activityId: context.activity.id,
      metadata: { action_key: context.action.action_key },
      now,
    });
    return { status: 'accepted', context, frontierVersion: nextVersion };
  })();
}

function applyPatchToRow(row: FrontierRow, patch: LearningFrontierPatch): Record<string, unknown> {
  return {
    anchor_goal: patch.anchor_goal ?? row.anchor_goal,
    active_question: patch.active_question ?? row.active_question,
    active_concepts_json: JSON.stringify(patch.active_concepts ?? parseJson(row.active_concepts_json)),
    prerequisite_gaps_json: JSON.stringify(patch.prerequisite_gaps ?? parseJson(row.prerequisite_gaps_json)),
    open_inquiries_json: JSON.stringify(patch.open_inquiries ?? parseJson(row.open_inquiries_json)),
    evidence_summary_json: JSON.stringify(patch.evidence_summary ?? parseJson(row.evidence_summary_json)),
    review_due_json: JSON.stringify(patch.review_due ?? parseJson(row.review_due_json)),
    next_move_candidates_json: JSON.stringify(patch.next_move_candidates ?? parseJson(row.next_move_candidates_json)),
    main_path_position: patch.main_path_position ?? row.main_path_position,
    focus_outcomes_json: JSON.stringify(patch.focus_outcomes ?? parseJson(row.focus_outcomes_json)),
    detour_stack_json: JSON.stringify(patch.detour_stack ?? parseJson(row.detour_stack_json)),
    last_delivery_json: JSON.stringify(
      patch.last_delivery === undefined ? parseJson(row.last_delivery_json) : patch.last_delivery,
    ),
  };
}

function validateEvidenceFrontierPatch(raw: unknown): LearningEvidenceFrontierPatch {
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('frontier_patch must be an object');
  }
  const patch = raw as Record<string, unknown>;
  const allowed = new Set([
    'active_question',
    'active_concepts',
    'prerequisite_gaps',
    'open_inquiries',
    'evidence_summary',
    'review_due',
    'next_move_candidates',
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`unknown frontier patch field: ${key}`);
  }
  for (const key of ['active_question'] as const) {
    const value = patch[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > 1000)) {
      throw new Error(`${key} must contain at most 1000 characters`);
    }
  }
  for (const key of ['active_concepts', 'prerequisite_gaps', 'open_inquiries'] as const) {
    const value = patch[key];
    if (
      value !== undefined &&
      (!Array.isArray(value) ||
        value.length > 24 ||
        value.some((entry) => typeof entry !== 'string' || entry.length === 0 || entry.length > 160))
    ) {
      throw new Error(`${key} must contain at most 24 short strings`);
    }
  }
  for (const key of ['evidence_summary', 'review_due'] as const) {
    const value = patch[key];
    if (value !== undefined && (!Array.isArray(value) || value.length > 24 || jsonSize(value) > 8000)) {
      throw new Error(`${key} is too large`);
    }
  }
  const moves = patch.next_move_candidates;
  if (
    moves !== undefined &&
    (!Array.isArray(moves) || moves.length > 12 || moves.some((move) => !isLearningMove(move)))
  ) {
    throw new Error('next_move_candidates contains an invalid learning move');
  }
  return patch as LearningEvidenceFrontierPatch;
}

function validateEvidenceInput(raw: unknown): LearningEvidenceInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('learning evidence must be an object');
  }
  const evidence = raw as Partial<LearningEvidenceInput>;
  if (!isLearningMove(evidence.move)) throw new Error('invalid evidence move');
  if (
    evidence.activity_id !== undefined &&
    (typeof evidence.activity_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(evidence.activity_id))
  ) {
    throw new Error('activity_id must contain 1-64 safe characters');
  }
  for (const [key, value] of [
    ['concept_id', evidence.concept_id],
    ['evidence_key', evidence.evidence_key],
  ] as const) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 120)) {
      throw new Error(`${key} must contain at most 120 characters`);
    }
  }
  if (!Object.hasOwn(evidence, 'response') || jsonSize(evidence.response) > 4000) {
    throw new Error('response is required and must remain compact');
  }
  if (
    evidence.correctness !== undefined &&
    evidence.correctness !== null &&
    typeof evidence.correctness !== 'boolean'
  ) {
    throw new Error('correctness must be boolean or null');
  }
  if (
    evidence.confidence !== undefined &&
    evidence.confidence !== null &&
    (typeof evidence.confidence !== 'number' || evidence.confidence < 0 || evidence.confidence > 1)
  ) {
    throw new Error('confidence must be between 0 and 1');
  }
  return {
    ...evidence,
    frontier_patch: validateEvidenceFrontierPatch(evidence.frontier_patch),
  } as LearningEvidenceInput;
}

export function recordLearningEvidence(args: {
  session: Session;
  adapter: LearningDomainAdapter;
  evidence: LearningEvidenceInput;
  actorUserId?: string | null;
  db?: Database.Database;
}): LearningFrontier {
  const db = args.db ?? getDb();
  const evidence = validateEvidenceInput(args.evidence);
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    throw new Error('learning evidence requires an active course');
  }
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  const now = new Date().toISOString();
  db.transaction(() => {
    const row = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as FrontierRow;
    let linkedActivity: LearningActivityRow | undefined;
    if (evidence.activity_id) {
      linkedActivity = db
        .prepare(
          `SELECT * FROM learning_activities
            WHERE id = ? AND course_key = ? AND learner_key = ?`,
        )
        .get(evidence.activity_id, courseKey, learnerKey) as LearningActivityRow | undefined;
      if (!linkedActivity) throw new Error('learning activity not found for this course');
      const manifest = parseJson<LearningActivityManifest>(linkedActivity.manifest_json);
      if (!['text_reply', 'voice_reply'].includes(manifest.response_kind)) {
        throw new Error('activity_id can only bind text_reply or voice_reply evidence');
      }
      if (
        linkedActivity.status !== 'pending' ||
        row.episode_phase !== 'awaiting_response' ||
        row.active_activity_id !== linkedActivity.id ||
        row.version !== linkedActivity.frontier_version
      ) {
        throw new Error('learning activity is not the active response target');
      }
    } else if (row.episode_phase !== 'ready') {
      throw new Error(
        `learning episode is ${row.episode_phase}; bind evidence to the active activity or finish feedback first`,
      );
    }
    const nextVersion = row.version + 1;
    const nextEpisodeVersion = linkedActivity ? row.episode_version + 1 : row.episode_version;
    const values = applyPatchToRow(row, evidence.frontier_patch ?? {});
    if (linkedActivity) {
      db.prepare(
        `UPDATE learning_activities
            SET status = 'completed', selected_response_json = ?, completed_at = ?
          WHERE id = ? AND status = 'pending'`,
      ).run(JSON.stringify(evidence.response), now, linkedActivity.id);
      db.prepare("UPDATE learning_actions SET status = 'stale' WHERE activity_id = ? AND status = 'pending'").run(
        linkedActivity.id,
      );
    }
    db.prepare(
      `UPDATE learning_frontiers SET
         version = @version, anchor_goal = @anchor_goal, active_question = @active_question,
         active_concepts_json = @active_concepts_json,
         prerequisite_gaps_json = @prerequisite_gaps_json,
         open_inquiries_json = @open_inquiries_json,
         evidence_summary_json = @evidence_summary_json,
         review_due_json = @review_due_json,
         next_move_candidates_json = @next_move_candidates_json,
         main_path_position = @main_path_position,
         focus_outcomes_json = @focus_outcomes_json,
         detour_stack_json = @detour_stack_json,
         last_delivery_json = @last_delivery_json,
         episode_phase = @episode_phase,
         episode_version = @episode_version,
         updated_at = @updated_at
       WHERE course_key = @course_key AND learner_key = @learner_key`,
    ).run({
      ...values,
      version: nextVersion,
      episode_phase: linkedActivity ? 'feedback_due' : row.episode_phase,
      episode_version: nextEpisodeVersion,
      updated_at: now,
      course_key: courseKey,
      learner_key: learnerKey,
    });
    db.prepare(
      `INSERT INTO learning_evidence
         (id, course_key, learner_key, activity_id, move, concept_id, evidence_key,
          response_json, correctness, confidence, actor_user_id,
          frontier_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId('le'),
      courseKey,
      learnerKey,
      linkedActivity?.id ?? null,
      evidence.move,
      evidence.concept_id ?? null,
      evidence.evidence_key ?? null,
      JSON.stringify(evidence.response),
      evidence.correctness == null ? null : evidence.correctness ? 1 : 0,
      evidence.confidence ?? null,
      args.actorUserId ?? null,
      nextVersion,
      now,
    );
    if (linkedActivity) {
      insertLearningStateTransition(db, {
        courseKey,
        learnerKey,
        episodeVersion: nextEpisodeVersion,
        fromPhase: 'awaiting_response',
        toPhase: 'feedback_due',
        event: 'text_response',
        activityId: linkedActivity.id,
        now,
      });
    }
  })();
  const updated = db
    .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
    .get(courseKey, learnerKey) as FrontierRow;
  return toFrontier(updated);
}

function invalidStateUpdate(message: string): LearningPreconditionError {
  return new LearningPreconditionError(message, {
    reason: 'learning-state-update-invalid',
    throwSite: 'src/extensions/learning/store.ts:validateLearningStateUpdate',
  });
}

export function validateLearningStateUpdate(raw: unknown): LearningStateUpdateInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalidStateUpdate('learning state update must be an object');
  }
  const update = raw as Partial<LearningStateUpdateInput>;
  const events = new Set([
    'teaching_delivered',
    'enter_detour',
    'return_to_main',
    'advance_main_path',
    'feedback_delivered',
  ]);
  if (!update.event || !events.has(update.event)) throw invalidStateUpdate('unknown learning state event');
  if (
    update.expected_episode_version !== undefined &&
    (!Number.isInteger(update.expected_episode_version) || update.expected_episode_version < 0)
  ) {
    throw invalidStateUpdate('expected_episode_version must be a non-negative integer when present');
  }
  for (const [key, value, limit] of [
    ['activity_id', update.activity_id, 64],
    ['main_path_position', update.main_path_position, 160],
    ['detour_question', update.detour_question, 1000],
    ['from_position', update.from_position, 160],
  ] as const) {
    if (value !== undefined && (typeof value !== 'string' || value.length === 0 || value.length > limit)) {
      throw invalidStateUpdate(`${key} must contain 1-${limit} characters`);
    }
  }
  for (const [key, value] of [
    ['focus_outcomes', update.focus_outcomes],
    ['related_concepts', update.related_concepts],
  ] as const) {
    if (
      value !== undefined &&
      (!Array.isArray(value) || value.length > 12 || value.some((entry) => typeof entry !== 'string' || !entry))
    ) {
      throw invalidStateUpdate(`${key} must contain at most 12 non-empty strings`);
    }
  }
  if (update.event === 'return_to_main' && update.main_path_position !== undefined) {
    throw invalidStateUpdate('return_to_main restores the saved detour anchor and must not include main_path_position');
  }
  if (update.delivery !== undefined) {
    const rawDelivery = update.delivery as Record<string, unknown>;
    const inferredGoalIds =
      update.event === 'teaching_delivered' && rawDelivery?.goal_ids === undefined
        ? (update.focus_outcomes ?? [])
        : rawDelivery?.goal_ids;
    const delivery: Record<string, unknown> | null =
      typeof rawDelivery === 'object' && rawDelivery !== null ? { ...rawDelivery, goal_ids: inferredGoalIds } : null;
    const kinds: ReadonlySet<string> = new Set(LEARNING_DELIVERY_KINDS);
    if (
      typeof delivery !== 'object' ||
      delivery === null ||
      !kinds.has(String(delivery.kind)) ||
      typeof delivery.summary !== 'string' ||
      delivery.summary.length === 0 ||
      delivery.summary.length > 1000 ||
      isInternalPromptSummary(delivery.summary) ||
      !Array.isArray(delivery.goal_ids) ||
      (update.event === 'teaching_delivered' && delivery.goal_ids.length === 0) ||
      delivery.goal_ids.length > 8 ||
      delivery.goal_ids.some((goal) => typeof goal !== 'string' || !goal)
    ) {
      throw invalidStateUpdate(
        'delivery must contain a valid kind, a student-readable summary (not an internal message reference), and goal_ids',
      );
    }
    if (jsonSize(delivery) > 1800) throw invalidStateUpdate('delivery is too large');
    update.delivery = delivery as LearningStateUpdateInput['delivery'];
  }
  return update as LearningStateUpdateInput;
}

function validateLearningStateReferences(adapter: LearningDomainAdapter, update: LearningStateUpdateInput): void {
  const declaredGoals = new Set(
    (adapter.course_design?.outcomes ?? adapter.competence_model)
      .map((entry) =>
        typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).id === 'string'
          ? String((entry as Record<string, unknown>).id)
          : '',
      )
      .filter(Boolean),
  );
  const referencedGoals = [...(update.focus_outcomes ?? []), ...(update.delivery?.goal_ids ?? [])];
  if (declaredGoals.size > 0 && referencedGoals.some((goalId) => !declaredGoals.has(goalId))) {
    throw new LearningPreconditionError(
      'learning state goal ids must reference declared course outcomes or competencies',
      {
        reason: 'learning-goal-undeclared',
        throwSite: 'src/extensions/learning/store.ts:validateLearningStateReferences',
      },
    );
  }
  const declaredPathPositions = new Set(
    (adapter.course_design?.main_path ?? [])
      .map((entry) => (typeof entry.id === 'string' ? entry.id : ''))
      .filter(Boolean),
  );
  if (
    update.event === 'advance_main_path' &&
    update.main_path_position &&
    declaredPathPositions.size > 0 &&
    !declaredPathPositions.has(update.main_path_position)
  ) {
    throw new LearningPreconditionError('main_path_position must reference a declared course module', {
      reason: 'learning-path-position-undeclared',
      throwSite: 'src/extensions/learning/store.ts:validateLearningStateReferences',
    });
  }
}

function statePreconditionFailed(
  message: string,
  extra: {
    observed?: unknown;
    required?: unknown;
    operationType?: string;
    courseKey?: string;
    operationId?: string;
  } = {},
): LearningPreconditionError {
  return new LearningPreconditionError(message, {
    reason: 'learning-episode-phase-conflict',
    throwSite: 'src/extensions/learning/store.ts:assertLearningStatePreconditions',
    ...extra,
  });
}

function declaredMainPathPositions(adapter: LearningDomainAdapter): Set<string> {
  return new Set(
    (adapter.course_design?.main_path ?? [])
      .map((entry) => (typeof entry.id === 'string' ? entry.id : ''))
      .filter(Boolean),
  );
}

function assertLearningStatePreconditions(
  row: FrontierRow,
  update: LearningStateUpdateInput,
  adapter: LearningDomainAdapter,
  operationId?: string,
): void {
  const base = { operationType: update.event, courseKey: row.course_key, operationId };
  if (update.event === 'feedback_delivered') {
    if (
      row.episode_phase !== 'feedback_due' ||
      !row.active_activity_id ||
      update.activity_id !== row.active_activity_id
    ) {
      throw statePreconditionFailed('feedback_delivered must match the active feedback-due activity', {
        ...base,
        observed: row.episode_phase,
        required: 'feedback_due',
      });
    }
    return;
  }
  if (row.episode_phase !== 'ready' || row.active_activity_id) {
    throw statePreconditionFailed(`learning state event ${update.event} requires a ready episode`, {
      ...base,
      observed: row.episode_phase,
      required: 'ready',
    });
  }
  if (update.event === 'teaching_delivered' && !update.delivery) {
    throw statePreconditionFailed('teaching_delivered requires delivery', base);
  }
  if (update.event === 'enter_detour') {
    if (!update.detour_question) throw statePreconditionFailed('enter_detour requires detour_question', base);
    if (parseJson<LearningFrontier['detour_stack']>(row.detour_stack_json).length >= 8) {
      throw statePreconditionFailed('detour stack is full; return or park an earlier inquiry first', base);
    }
  }
  if (update.event === 'return_to_main') {
    const detourStack = parseJson<LearningFrontier['detour_stack']>(row.detour_stack_json);
    if (detourStack.length === 0) {
      throw statePreconditionFailed('no active detour to return from', base);
    }
    const anchor = detourStack.at(-1)!.return_anchor;
    const declared = declaredMainPathPositions(adapter);
    if (anchor && declared.size > 0 && !declared.has(anchor)) {
      throw new LearningPreconditionError(`return_to_main anchor is no longer a declared main-path entry: ${anchor}`, {
        reason: 'learning-return-anchor-retired',
        throwSite: 'src/extensions/learning/store.ts:assertLearningStatePreconditions',
        ...base,
        observed: anchor,
        required: [...declared],
      });
    }
  }
  if (update.event === 'advance_main_path') {
    if (!update.main_path_position) {
      throw statePreconditionFailed('advance_main_path requires main_path_position', base);
    }
    if (update.from_position !== undefined && update.from_position !== row.main_path_position) {
      throw new LearningPreconditionError(
        `advance_main_path origin is stale: declared ${update.from_position}, current ${row.main_path_position}`,
        {
          reason: 'learning-advance-origin-stale',
          throwSite: 'src/extensions/learning/store.ts:assertLearningStatePreconditions',
          ...base,
          observed: row.main_path_position,
          required: update.from_position,
        },
      );
    }
  }
}

export type PreparedLearningStateCompletion = {
  status: 'pending' | 'completed';
  update: LearningStateUpdateInput;
};

export function prepareLearningStateCompletion(args: {
  session: Session;
  adapter: LearningDomainAdapter;
  messageOutId: string;
  rawUpdate: unknown;
  db?: Database.Database;
}): PreparedLearningStateCompletion {
  const db = args.db ?? getDb();
  const update = validateLearningStateUpdate(args.rawUpdate);
  if (update.event === 'feedback_delivered') {
    throw new LearningPreconditionError('feedback_delivered must use the feedback delivery path', {
      reason: 'learning-state-update-invalid',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningStateCompletion',
    });
  }
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    throw new LearningPreconditionError('learning state transitions require an active course', {
      reason: 'learning-course-inactive',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningStateCompletion',
    });
  }
  validateLearningStateReferences(effectiveAdapter, update);
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  return db.transaction((): PreparedLearningStateCompletion => {
    const prior = db
      .prepare(
        `SELECT event FROM learning_state_transitions
        WHERE course_key = ? AND learner_key = ?
          AND json_extract(metadata_json, '$.operation_id') = ?
        ORDER BY created_at DESC LIMIT 1`,
      )
      .get(courseKey, learnerKey, args.messageOutId) as { event: string } | undefined;
    if (prior) {
      if (prior.event === update.event) return { status: 'completed', update };
      throw new LearningPreconditionError(
        'learning delivery operation was already committed with a different state event',
        {
          reason: 'learning-operation-event-conflict',
          throwSite: 'src/extensions/learning/store.ts:prepareLearningStateCompletion',
          courseKey,
          operationId: args.messageOutId,
        },
      );
    }
    const row = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as FrontierRow;
    assertLearningStatePreconditions(row, update, effectiveAdapter, args.messageOutId);
    return { status: 'pending', update };
  })();
}

export type PreparedLearningFeedbackCompletion =
  { status: 'pending'; update: LearningStateUpdateInput } | { status: 'completed' };

export function prepareLearningFeedbackCompletion(args: {
  session: Session;
  adapter: LearningDomainAdapter;
  messageOutId: string;
  rawFeedback: unknown;
  db?: Database.Database;
}): PreparedLearningFeedbackCompletion {
  if (typeof args.rawFeedback !== 'object' || args.rawFeedback === null || Array.isArray(args.rawFeedback)) {
    throw new LearningPreconditionError('learning_feedback must be an object', {
      reason: 'learning-manifest-invalid',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningFeedbackCompletion',
    });
  }
  const raw = args.rawFeedback as Record<string, unknown>;
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const db = args.db ?? getDb();
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    throw new LearningPreconditionError('learning feedback requires an active course', {
      reason: 'learning-course-inactive',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningFeedbackCompletion',
    });
  }
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);

  const activityId = typeof raw.activity_id === 'string' ? raw.activity_id : '';
  const prior = db
    .prepare(
      `SELECT metadata_json
         FROM learning_state_transitions
        WHERE course_key = ? AND learner_key = ?
          AND event = 'feedback_delivered' AND activity_id = ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(courseKey, learnerKey, activityId) as { metadata_json: string } | undefined;
  if (prior) {
    const metadata = parseJson<Record<string, unknown>>(prior.metadata_json);
    if (metadata.feedback_message_id === args.messageOutId) return { status: 'completed' };
    throw new LearningPreconditionError('feedback was already completed by a different outbound message', {
      reason: 'learning-feedback-already-completed',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningFeedbackCompletion',
    });
  }

  const row = db
    .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
    .get(courseKey, learnerKey) as FrontierRow;
  const update = validateLearningStateUpdate({
    event: 'feedback_delivered',
    ...(raw.expected_episode_version === undefined ? {} : { expected_episode_version: raw.expected_episode_version }),
    activity_id: raw.activity_id,
    delivery: raw.delivery,
  });
  validateLearningStateReferences(effectiveAdapter, update);
  if (
    row.episode_phase !== 'feedback_due' ||
    !row.active_activity_id ||
    row.active_activity_id !== update.activity_id
  ) {
    throw new LearningPreconditionError('learning feedback does not match the current feedback-due episode', {
      reason: 'learning-episode-phase-conflict',
      throwSite: 'src/extensions/learning/store.ts:prepareLearningFeedbackCompletion',
    });
  }
  return { status: 'pending', update };
}

export function updateLearningState(args: {
  session: Session;
  adapter: LearningDomainAdapter;
  update: LearningStateUpdateInput;
  actorUserId?: string | null;
  operationId?: string;
  db?: Database.Database;
}): LearningFrontier {
  const db = args.db ?? getDb();
  const update = validateLearningStateUpdate(args.update);
  if (update.event === 'feedback_delivered' && !args.operationId) {
    throw new Error('feedback_delivered requires a host-confirmed outbound operation id');
  }
  const courseKey = learningCourseKey(args.session);
  const learnerKey = args.adapter.learner_key ?? 'owner';
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, args.adapter, db);
  if (!isLearningCourseActive(courseKey, learnerKey, effectiveAdapter, db)) {
    throw new Error('learning state transitions require an active course');
  }
  validateLearningStateReferences(effectiveAdapter, update);
  ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter, db);
  const now = new Date().toISOString();

  db.transaction(() => {
    if (args.operationId) {
      const prior = db
        .prepare(
          `SELECT event FROM learning_state_transitions
          WHERE course_key = ? AND learner_key = ?
            AND json_extract(metadata_json, '$.operation_id') = ?
          ORDER BY created_at DESC LIMIT 1`,
        )
        .get(courseKey, learnerKey, args.operationId) as { event: string } | undefined;
      if (prior) {
        if (prior.event === update.event) return;
        throw new Error('learning operation id was already committed with a different state event');
      }
    }
    const row = db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as FrontierRow;
    assertLearningStatePreconditions(row, update, effectiveAdapter, args.operationId);
    const advisoryVersionMismatch =
      update.expected_episode_version !== undefined && update.expected_episode_version !== row.episode_version;

    const nextEpisodeVersion = row.episode_version + 1;
    let nextPhase = row.episode_phase;
    let activeActivityId = row.active_activity_id;
    let mainPathPosition = row.main_path_position;
    let focusOutcomes = parseJson<string[]>(row.focus_outcomes_json);
    let detourStack = parseJson<LearningFrontier['detour_stack']>(row.detour_stack_json);
    let lastDelivery = parseJson<LearningFrontier['last_delivery']>(row.last_delivery_json);
    let consecutiveActivityCount = row.consecutive_activity_count;

    if (update.event === 'feedback_delivered') {
      if (
        row.episode_phase !== 'feedback_due' ||
        !row.active_activity_id ||
        update.activity_id !== row.active_activity_id
      ) {
        throw new Error('feedback_delivered must match the active feedback-due activity');
      }
      nextPhase = 'ready';
      activeActivityId = null;
      lastDelivery = update.delivery
        ? { ...update.delivery, delivered_at: now }
        : { kind: 'feedback', summary: 'Feedback delivered', goal_ids: [], delivered_at: now };
    } else {
      if (row.episode_phase !== 'ready' || row.active_activity_id) {
        throw new Error(`learning state event ${update.event} requires a ready episode`);
      }
      if (update.event === 'teaching_delivered') {
        if (!update.delivery) throw new Error('teaching_delivered requires delivery');
        lastDelivery = { ...update.delivery, delivered_at: now };
        consecutiveActivityCount = 0;
      } else if (update.event === 'enter_detour') {
        if (!update.detour_question) throw new Error('enter_detour requires detour_question');
        if (detourStack.length >= 8) throw new Error('detour stack is full; return or park an earlier inquiry first');
        detourStack = [
          ...detourStack,
          {
            id: newId('ldt'),
            question: update.detour_question,
            return_anchor: mainPathPosition,
            related_concepts: update.related_concepts ?? [],
            entered_at: now,
          },
        ];
      } else if (update.event === 'return_to_main') {
        if (detourStack.length === 0) throw new Error('no active detour to return from');
        const returning = detourStack.at(-1)!;
        mainPathPosition = returning.return_anchor || mainPathPosition;
        detourStack = detourStack.slice(0, -1);
      } else if (update.event === 'advance_main_path') {
        if (!update.main_path_position) throw new Error('advance_main_path requires main_path_position');
        mainPathPosition = update.main_path_position;
        focusOutcomes = update.focus_outcomes ?? focusOutcomes;
        detourStack = [];
      }
    }

    db.prepare(
      `UPDATE learning_frontiers
          SET episode_phase = ?, episode_version = ?, active_activity_id = ?,
              main_path_position = ?, focus_outcomes_json = ?, detour_stack_json = ?,
              last_delivery_json = ?, consecutive_activity_count = ?, updated_at = ?
        WHERE course_key = ? AND learner_key = ? AND episode_version = ?`,
    ).run(
      nextPhase,
      nextEpisodeVersion,
      activeActivityId,
      mainPathPosition,
      JSON.stringify(focusOutcomes),
      JSON.stringify(detourStack),
      JSON.stringify(lastDelivery),
      consecutiveActivityCount,
      now,
      courseKey,
      learnerKey,
      row.episode_version,
    );
    insertLearningStateTransition(db, {
      courseKey,
      learnerKey,
      episodeVersion: nextEpisodeVersion,
      fromPhase: row.episode_phase,
      toPhase: nextPhase,
      event: update.event,
      activityId: update.activity_id,
      metadata: {
        main_path_position: mainPathPosition,
        focus_outcomes: focusOutcomes,
        detour_depth: detourStack.length,
        actor_user_id: args.actorUserId ?? null,
        operation_id: args.operationId ?? null,
        feedback_message_id: update.event === 'feedback_delivered' ? (args.operationId ?? null) : null,
        ...(advisoryVersionMismatch
          ? { advisory_episode_version: { declared: update.expected_episode_version, live: row.episode_version } }
          : {}),
      },
      now,
    });
  })();

  return toFrontier(
    db
      .prepare('SELECT * FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as FrontierRow,
  );
}

export function getRecentLearningEvidence(
  courseKey: string,
  learnerKey: string,
  limit = 8,
  db: Database.Database = getDb(),
): unknown[] {
  return db
    .prepare(
      `SELECT move, concept_id, evidence_key, response_json, correctness,
              confidence, frontier_version, created_at
         FROM learning_evidence
        WHERE course_key = ? AND learner_key = ?
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(courseKey, learnerKey, Math.max(1, Math.min(limit, 20)));
}
