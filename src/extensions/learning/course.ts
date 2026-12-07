import { LEARNING_COURSE_UPDATE_ACTIONS } from '../../shared/contracts/shared/learning-vocabulary.js';
import type Database from 'better-sqlite3';

import { getDb, hasTable } from '../../shared/db/connection.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import type {
  ApplyLearningCourseUpdateResult,
  LearningCourse,
  LearningCourseAction,
  LearningCourseOutcome,
  LearningCoursePathEntry,
  LearningCourseRevision,
  LearningCourseStage,
  LearningCourseStageEntryKind,
  LearningCourseStatus,
  LearningCourseUpdateInput,
  LearningDomainAdapter,
} from './types.js';

const SAFE_ITEM_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_OPERATION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const UPDATE_ACTIONS = new Set<LearningCourseUpdateInput['action']>(LEARNING_COURSE_UPDATE_ACTIONS);

interface LearningCourseRow {
  course_key: string;
  learner_key: string;
  status: LearningCourseStatus;
  version: number;
  purpose: string;
  outcomes_json: string;
  main_path_json: string;
  learning_preferences_json: string;
  latest_revision_summary: string;
  created_at: string;
  updated_at: string;
}

interface LearningCourseRevisionRow {
  id: string;
  operation_id: string;
  course_key: string;
  learner_key: string;
  course_version: number;
  action: LearningCourseAction;
  actor_user_id: string | null;
  from_status: LearningCourseStatus | null;
  to_status: LearningCourseStatus;
  reason: string | null;
  snapshot_json: string;
  created_at: string;
}

interface LearningCourseStageRow {
  id: string;
  course_key: string;
  learner_key: string;
  stage_key: string;
  ordinal: number;
  title: string;
  status: LearningCourseStage['status'];
  entry_kind: LearningCourseStageEntryKind;
  exit_kind: LearningCourseStage['exit_kind'];
  predecessor_stage_id: string | null;
  course_version: number;
  purpose: string;
  outcomes_json: string;
  main_path_json: string;
  learning_preferences_json: string;
  transition_reason: string | null;
  started_at: string;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ValidatedLearningCourseUpdate {
  action: LearningCourseUpdateInput['action'];
  expected_course_version: number;
  purpose?: string;
  outcomes?: LearningCourseOutcome[];
  main_path?: LearningCoursePathEntry[];
  learning_preferences?: string[];
  revision_summary?: string;
  reason?: string;
  stage_id?: string;
  stage_title?: string;
  prior_stage_outcome?: 'completed' | 'redirected';
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function jsonSize(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === 'string' ? Buffer.byteLength(encoded, 'utf8') : Number.POSITIVE_INFINITY;
  } catch (err) {
    if (err instanceof TypeError) return Number.POSITIVE_INFINITY;
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toCourse(row: LearningCourseRow): LearningCourse {
  return {
    course_key: row.course_key,
    learner_key: row.learner_key,
    status: row.status,
    version: row.version,
    purpose: row.purpose,
    outcomes: parseJson<LearningCourseOutcome[]>(row.outcomes_json),
    main_path: parseJson<LearningCoursePathEntry[]>(row.main_path_json),
    learning_preferences: parseJson<string[]>(row.learning_preferences_json),
    latest_revision_summary: row.latest_revision_summary,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toRevision(row: LearningCourseRevisionRow): LearningCourseRevision {
  return {
    id: row.id,
    operation_id: row.operation_id,
    course_key: row.course_key,
    learner_key: row.learner_key,
    course_version: row.course_version,
    action: row.action,
    actor_user_id: row.actor_user_id,
    from_status: row.from_status,
    to_status: row.to_status,
    reason: row.reason,
    snapshot: parseJson<LearningCourse>(row.snapshot_json),
    created_at: row.created_at,
  };
}

function toStage(row: LearningCourseStageRow): LearningCourseStage {
  return {
    id: row.id,
    course_key: row.course_key,
    learner_key: row.learner_key,
    stage_key: row.stage_key,
    ordinal: row.ordinal,
    title: row.title,
    status: row.status,
    entry_kind: row.entry_kind,
    exit_kind: row.exit_kind,
    predecessor_stage_id: row.predecessor_stage_id,
    course_version: row.course_version,
    purpose: row.purpose,
    outcomes: parseJson<LearningCourseOutcome[]>(row.outcomes_json),
    main_path: parseJson<LearningCoursePathEntry[]>(row.main_path_json),
    learning_preferences: parseJson<string[]>(row.learning_preferences_json),
    transition_reason: row.transition_reason,
    started_at: row.started_at,
    ended_at: row.ended_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function validateScopeId(name: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw new Error(`${name} must contain 1-200 characters`);
  }
}

function validateOperationId(value: string): void {
  if (typeof value !== 'string' || !SAFE_OPERATION_ID.test(value)) {
    throw new Error('operation_id must contain 1-200 safe characters');
  }
}

function validateOptionalText(name: string, value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new Error(`${name} must contain 1-${maxLength} characters`);
  }
  return trimmed;
}

function validateOutcomes(value: unknown): LearningCourseOutcome[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 24) {
    throw new Error('outcomes must contain at most 24 items');
  }
  const ids = new Set<string>();
  for (const outcome of value) {
    if (!isRecord(outcome) || typeof outcome.id !== 'string' || !SAFE_ITEM_ID.test(outcome.id)) {
      throw new Error('each outcome requires a safe id');
    }
    if (ids.has(outcome.id)) throw new Error(`duplicate outcome id: ${outcome.id}`);
    ids.add(outcome.id);
    if (
      typeof outcome.description !== 'string' ||
      outcome.description.trim().length === 0 ||
      outcome.description.length > 1000
    ) {
      throw new Error(`outcome ${outcome.id} requires a 1-1000 character description`);
    }
  }
  if (jsonSize(value) > 32_000) throw new Error('outcomes are too large');
  return value as LearningCourseOutcome[];
}

function validateMainPath(value: unknown): LearningCoursePathEntry[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32) {
    throw new Error('main_path must contain at most 32 items');
  }
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !SAFE_ITEM_ID.test(entry.id)) {
      throw new Error('each main_path item requires a safe id');
    }
    if (ids.has(entry.id)) throw new Error(`duplicate main_path id: ${entry.id}`);
    ids.add(entry.id);
    if (typeof entry.label !== 'string' || entry.label.trim().length === 0 || entry.label.length > 160) {
      throw new Error(`main_path item ${entry.id} requires a 1-160 character label`);
    }
    if (
      entry.description !== undefined &&
      (typeof entry.description !== 'string' ||
        entry.description.trim().length === 0 ||
        entry.description.length > 1000)
    ) {
      throw new Error(`main_path item ${entry.id} description must contain 1-1000 characters`);
    }
    if (
      entry.concepts !== undefined &&
      (!Array.isArray(entry.concepts) ||
        entry.concepts.length > 24 ||
        entry.concepts.some(
          (concept) => typeof concept !== 'string' || concept.trim().length === 0 || concept.length > 160,
        ))
    ) {
      throw new Error(`main_path item ${entry.id} concepts must contain at most 24 short strings`);
    }
  }
  if (jsonSize(value) > 48_000) throw new Error('main_path is too large');
  return value as LearningCoursePathEntry[];
}

function validateLearningPreferences(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > 24 ||
    value.some(
      (preference) => typeof preference !== 'string' || preference.trim().length === 0 || preference.length > 500,
    )
  ) {
    throw new Error('learning_preferences must contain at most 24 non-empty strings of at most 500 characters');
  }
  if (jsonSize(value) > 16_000) throw new Error('learning_preferences are too large');
  return value as string[];
}

function validateUpdate(raw: unknown): ValidatedLearningCourseUpdate {
  if (!isRecord(raw)) throw new Error('learning course update must be an object');
  const allowed = new Set([
    'action',
    'expected_course_version',
    'purpose',
    'outcomes',
    'main_path',
    'learning_preferences',
    'revision_summary',
    'reason',
    'stage_id',
    'stage_title',
    'prior_stage_outcome',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`unknown learning course update field: ${key}`);
  }
  if (typeof raw.action !== 'string' || !UPDATE_ACTIONS.has(raw.action as LearningCourseUpdateInput['action'])) {
    throw new Error('unknown learning course update action');
  }
  if (!Number.isInteger(raw.expected_course_version) || Number(raw.expected_course_version) < 0) {
    throw new Error('expected_course_version must be a non-negative integer');
  }
  const purpose = validateOptionalText('purpose', raw.purpose, 2000);
  const outcomes = validateOutcomes(raw.outcomes);
  const mainPath = validateMainPath(raw.main_path);
  const preferences = validateLearningPreferences(raw.learning_preferences);
  const revisionSummary = validateOptionalText('revision_summary', raw.revision_summary, 1000);
  const reason = validateOptionalText('reason', raw.reason, 1000);
  const stageId = validateOptionalText('stage_id', raw.stage_id, 64);
  if (stageId !== undefined && !SAFE_ITEM_ID.test(stageId)) {
    throw new Error('stage_id must contain 1-64 safe characters');
  }
  const stageTitle = validateOptionalText('stage_title', raw.stage_title, 160);
  const priorStageOutcome =
    raw.prior_stage_outcome === undefined
      ? undefined
      : raw.prior_stage_outcome === 'completed' || raw.prior_stage_outcome === 'redirected'
        ? raw.prior_stage_outcome
        : (() => {
            throw new Error('prior_stage_outcome must be completed or redirected');
          })();
  const action = raw.action as LearningCourseUpdateInput['action'];
  const hasPlanPatch =
    purpose !== undefined || outcomes !== undefined || mainPath !== undefined || preferences !== undefined;

  if ((action === 'save_draft' || action === 'revise') && !hasPlanPatch) {
    throw new Error(`${action} requires at least one course plan field`);
  }
  if (
    action === 'start' &&
    (raw.purpose !== undefined ||
      raw.outcomes !== undefined ||
      raw.main_path !== undefined ||
      raw.learning_preferences !== undefined)
  ) {
    throw new Error('start cannot change the course plan');
  }
  const hasStageFields = stageId !== undefined || stageTitle !== undefined || priorStageOutcome !== undefined;
  if (action === 'transition_stage') {
    if (purpose === undefined || outcomes === undefined || mainPath === undefined) {
      throw new Error('transition_stage requires a complete purpose, outcomes, and main_path');
    }
    if (stageId === undefined || stageTitle === undefined || priorStageOutcome === undefined || reason === undefined) {
      throw new Error('transition_stage requires stage_id, stage_title, prior_stage_outcome, and reason');
    }
  } else if (action === 'start') {
    if (priorStageOutcome !== undefined) throw new Error('start cannot close a prior course stage');
    if ((stageId === undefined) !== (stageTitle === undefined)) {
      throw new Error('start requires both stage_id and stage_title when either is supplied');
    }
  } else if (hasStageFields) {
    throw new Error(`${action} cannot change course stage identity`);
  }

  return {
    action,
    expected_course_version: Number(raw.expected_course_version),
    purpose,
    outcomes,
    main_path: mainPath,
    learning_preferences: preferences,
    revision_summary: revisionSummary,
    reason,
    stage_id: stageId,
    stage_title: stageTitle,
    prior_stage_outcome: priorStageOutcome,
  };
}

function insertRevision(
  db: Database.Database,
  args: {
    operationId: string;
    action: LearningCourseAction;
    actorUserId: string | null;
    fromStatus: LearningCourseStatus | null;
    course: LearningCourse;
    reason: string | null;
    now: string;
  },
): LearningCourseRevision {
  const id = newId('lcr');
  db.prepare(
    `INSERT INTO learning_course_revisions
       (id, operation_id, course_key, learner_key, course_version, action,
        actor_user_id, from_status, to_status, reason, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    args.operationId,
    args.course.course_key,
    args.course.learner_key,
    args.course.version,
    args.action,
    args.actorUserId,
    args.fromStatus,
    args.course.status,
    args.reason,
    JSON.stringify(args.course),
    args.now,
  );
  return toRevision(
    db.prepare('SELECT * FROM learning_course_revisions WHERE id = ?').get(id) as LearningCourseRevisionRow,
  );
}

function ensureRuntimeCourseRow(courseKey: string, learnerKey: string, db: Database.Database): LearningCourse {
  const existing = db
    .prepare('SELECT * FROM learning_courses WHERE course_key = ? AND learner_key = ?')
    .get(courseKey, learnerKey) as LearningCourseRow | undefined;
  if (existing) return toCourse(existing);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO learning_courses
       (course_key, learner_key, status, version, purpose, outcomes_json,
        main_path_json, learning_preferences_json, latest_revision_summary,
        created_at, updated_at)
     VALUES (?, ?, 'planning', 0, '', '[]', '[]', '[]', '', ?, ?)`,
  ).run(courseKey, learnerKey, now, now);
  const course = toCourse(
    db
      .prepare('SELECT * FROM learning_courses WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, learnerKey) as LearningCourseRow,
  );
  insertRevision(db, {
    operationId: newId('lccreate'),
    action: 'created',
    actorUserId: null,
    fromStatus: null,
    course,
    reason: 'Runtime-planned course initialized',
    now,
  });
  return course;
}

export function getLearningCourse(
  courseKey: string,
  learnerKey: string,
  db: Database.Database = getDb(),
): LearningCourse | null {
  validateScopeId('course_key', courseKey);
  validateScopeId('learner_key', learnerKey);
  const row = db
    .prepare('SELECT * FROM learning_courses WHERE course_key = ? AND learner_key = ?')
    .get(courseKey, learnerKey) as LearningCourseRow | undefined;
  return row ? toCourse(row) : null;
}

export function getLearningCourseStages(
  courseKey: string,
  learnerKey: string,
  db: Database.Database = getDb(),
): LearningCourseStage[] {
  validateScopeId('course_key', courseKey);
  validateScopeId('learner_key', learnerKey);
  if (!hasTable(db, 'learning_course_stages')) return [];
  return (
    db
      .prepare(
        `SELECT * FROM learning_course_stages
          WHERE course_key = ? AND learner_key = ?
          ORDER BY ordinal ASC, created_at ASC`,
      )
      .all(courseKey, learnerKey) as LearningCourseStageRow[]
  ).map(toStage);
}

export function getActiveLearningCourseStage(
  courseKey: string,
  learnerKey: string,
  db: Database.Database = getDb(),
): LearningCourseStage | null {
  validateScopeId('course_key', courseKey);
  validateScopeId('learner_key', learnerKey);
  if (!hasTable(db, 'learning_course_stages')) return null;
  const row = db
    .prepare(
      `SELECT * FROM learning_course_stages
        WHERE course_key = ? AND learner_key = ? AND status = 'active'
        ORDER BY ordinal DESC LIMIT 1`,
    )
    .get(courseKey, learnerKey) as LearningCourseStageRow | undefined;
  return row ? toStage(row) : null;
}

function insertActiveStage(
  db: Database.Database,
  course: LearningCourse,
  args: {
    stageKey: string;
    title: string;
    entryKind: LearningCourseStageEntryKind;
    predecessorStageId?: string | null;
    transitionReason?: string | null;
    ordinal?: number;
    now: string;
  },
): LearningCourseStage {
  const ordinal =
    args.ordinal ??
    (
      db
        .prepare(
          `SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
           FROM learning_course_stages WHERE course_key = ? AND learner_key = ?`,
        )
        .get(course.course_key, course.learner_key) as { ordinal: number }
    ).ordinal;
  const id = newId('lcs');
  db.prepare(
    `INSERT INTO learning_course_stages
       (id, course_key, learner_key, stage_key, ordinal, title, status,
        entry_kind, exit_kind, predecessor_stage_id, course_version, purpose,
        outcomes_json, main_path_json, learning_preferences_json,
        transition_reason, started_at, ended_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    id,
    course.course_key,
    course.learner_key,
    args.stageKey,
    ordinal,
    args.title,
    args.entryKind,
    args.predecessorStageId ?? null,
    course.version,
    course.purpose,
    JSON.stringify(course.outcomes),
    JSON.stringify(course.main_path),
    JSON.stringify(course.learning_preferences),
    args.transitionReason ?? null,
    args.now,
    args.now,
    args.now,
  );
  return toStage(db.prepare('SELECT * FROM learning_course_stages WHERE id = ?').get(id) as LearningCourseStageRow);
}

function ensureActiveStageSnapshot(
  db: Database.Database,
  course: LearningCourse,
  args: { stageKey?: string; title?: string; now: string },
): LearningCourseStage | null {
  if (!hasTable(db, 'learning_course_stages') || course.status !== 'active') return null;
  const active = getActiveLearningCourseStage(course.course_key, course.learner_key, db);
  if (active) return active;
  return insertActiveStage(db, course, {
    stageKey: args.stageKey ?? 'stage-1',
    title: args.title ?? 'Stage 1',
    entryKind: 'initial',
    transitionReason: 'Initial active course stage.',
    now: args.now,
  });
}

function syncActiveStagePlan(db: Database.Database, course: LearningCourse, now: string): void {
  if (!hasTable(db, 'learning_course_stages')) return;
  db.prepare(
    `UPDATE learning_course_stages
        SET course_version = ?, purpose = ?, outcomes_json = ?, main_path_json = ?,
            learning_preferences_json = ?, updated_at = ?
      WHERE course_key = ? AND learner_key = ? AND status = 'active'`,
  ).run(
    course.version,
    course.purpose,
    JSON.stringify(course.outcomes),
    JSON.stringify(course.main_path),
    JSON.stringify(course.learning_preferences),
    now,
    course.course_key,
    course.learner_key,
  );
}

export function getLearningCourseRevisionByOperation(
  operationId: string,
  db: Database.Database = getDb(),
): LearningCourseRevision | null {
  validateOperationId(operationId);
  const row = db.prepare('SELECT * FROM learning_course_revisions WHERE operation_id = ?').get(operationId) as
    LearningCourseRevisionRow | undefined;
  return row ? toRevision(row) : null;
}

export function ensureLearningCourse(
  courseKey: string,
  learnerKey: string,
  adapter: LearningDomainAdapter,
  db: Database.Database = getDb(),
): LearningCourse | null {
  if (adapter.course_plan_mode !== 'runtime') return null;
  validateScopeId('course_key', courseKey);
  validateScopeId('learner_key', learnerKey);
  return db.transaction(() => ensureRuntimeCourseRow(courseKey, learnerKey, db))();
}

export function getEffectiveLearningAdapter(
  courseKey: string,
  learnerKey: string,
  adapter: LearningDomainAdapter,
  db: Database.Database = getDb(),
): LearningDomainAdapter {
  if (adapter.course_plan_mode !== 'runtime') return adapter;
  const course = ensureLearningCourse(courseKey, learnerKey, adapter, db);
  if (!course) return adapter;
  const baseDesign = adapter.course_design;
  return {
    ...adapter,
    anchor_goal: course.purpose,
    learner_profile: {
      ...adapter.learner_profile,
      learning_preferences: course.learning_preferences,
    },
    course_design: {
      outcomes: course.outcomes,
      main_path: course.main_path,
      navigation_rules: baseDesign?.navigation_rules ?? [],
      assessment_rules: baseDesign?.assessment_rules ?? [],
      ...(baseDesign?.formula_policy === undefined ? {} : { formula_policy: baseDesign.formula_policy }),
    },
  };
}

function declaredIds(entries: unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry.id === 'string' && SAFE_ITEM_ID.test(entry.id)) ids.add(entry.id);
  }
  return ids;
}

export function getDeclaredLearningGoalIds(adapter: LearningDomainAdapter): Set<string> {
  return declaredIds(adapter.course_design?.outcomes ?? adapter.competence_model);
}

export function getDeclaredLearningPathIds(adapter: LearningDomainAdapter): Set<string> {
  return declaredIds(adapter.course_design?.main_path ?? []);
}

export function isLearningCourseActive(
  courseKey: string,
  learnerKey: string,
  adapter: LearningDomainAdapter,
  db: Database.Database = getDb(),
): boolean {
  if (adapter.course_plan_mode !== 'runtime') return true;
  return getLearningCourse(courseKey, learnerKey, db)?.status === 'active';
}

function safeStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch (err) {
    if (err instanceof SyntaxError) return [];
    throw err;
  }
}

function reconcileLearningRuntime(db: Database.Database, course: LearningCourse, now: string): void {
  if (hasTable(db, 'learning_activities')) {
    db.prepare(
      `UPDATE learning_actions
          SET status = 'stale'
        WHERE status = 'pending'
          AND activity_id IN (
            SELECT id FROM learning_activities
             WHERE course_key = ? AND learner_key = ? AND status = 'pending'
          )`,
    ).run(course.course_key, course.learner_key);
    db.prepare(
      `UPDATE learning_activities SET status = 'stale'
        WHERE course_key = ? AND learner_key = ? AND status = 'pending'`,
    ).run(course.course_key, course.learner_key);
  }
  if (hasTable(db, 'learning_handoffs')) {
    db.prepare(
      `UPDATE learning_handoff_actions
          SET status = 'stale'
        WHERE status = 'pending'
          AND handoff_id IN (
            SELECT id FROM learning_handoffs
             WHERE course_key = ? AND learner_key = ? AND status = 'pending'
          )`,
    ).run(course.course_key, course.learner_key);
    db.prepare(
      `UPDATE learning_handoffs SET status = 'stale'
        WHERE course_key = ? AND learner_key = ? AND status = 'pending'`,
    ).run(course.course_key, course.learner_key);
  }
  if (!hasTable(db, 'learning_frontiers')) return;

  const frontier = db
    .prepare(
      `SELECT focus_outcomes_json, main_path_position
         FROM learning_frontiers WHERE course_key = ? AND learner_key = ?`,
    )
    .get(course.course_key, course.learner_key) as
    { focus_outcomes_json: string; main_path_position: string } | undefined;
  if (!frontier) return;

  const goalIds = course.outcomes.map((outcome) => outcome.id);
  const validGoals = new Set(goalIds);
  const retainedFocus = [...new Set(safeStringArray(frontier.focus_outcomes_json))].filter((id) => validGoals.has(id));
  const nextFocus = retainedFocus.length > 0 ? retainedFocus : goalIds.slice(0, 1);
  const pathIds = course.main_path.map((entry) => entry.id);
  const nextPath = pathIds.includes(frontier.main_path_position) ? frontier.main_path_position : (pathIds[0] ?? '');

  db.prepare(
    `UPDATE learning_frontiers
        SET version = version + 1,
            anchor_goal = ?,
            focus_outcomes_json = ?,
            main_path_position = ?,
            episode_phase = 'ready',
            episode_version = episode_version + 1,
            active_activity_id = NULL,
            consecutive_activity_count = 0,
            continuation_mode = 'manual',
            auto_remaining = 0,
            updated_at = ?
      WHERE course_key = ? AND learner_key = ?`,
  ).run(course.purpose, JSON.stringify(nextFocus), nextPath, now, course.course_key, course.learner_key);
}

function assertCompletePlan(course: LearningCourse): void {
  if (course.purpose.trim().length === 0) throw new Error('request_start requires a non-empty purpose');
  if (course.outcomes.length === 0) throw new Error('request_start requires at least one outcome');
  if (course.main_path.length === 0) throw new Error('request_start requires at least one main_path item');
}

function nextStatus(current: LearningCourseStatus, action: LearningCourseUpdateInput['action']): LearningCourseStatus {
  switch (action) {
    case 'save_draft':
      if (current === 'active') throw new Error('save_draft is not allowed for an active course');
      return 'planning';
    case 'request_start':
      if (current !== 'planning') throw new Error('request_start is allowed only while planning');
      return 'awaiting_start_confirmation';
    case 'start':
      if (current !== 'awaiting_start_confirmation') {
        throw new Error('start is allowed only while awaiting start confirmation');
      }
      return 'active';
    case 'revise':
      if (current !== 'active' && current !== 'awaiting_start_confirmation') {
        throw new Error('revise is allowed only for an awaiting or active course');
      }
      return current;
    case 'transition_stage':
      if (current !== 'active') throw new Error('transition_stage is allowed only for an active course');
      return 'active';
  }
}

export function applyLearningCourseUpdate(args: {
  courseKey: string;
  learnerKey: string;
  adapter: LearningDomainAdapter;
  operationId: string;
  actorUserId?: string | null;
  update: LearningCourseUpdateInput | unknown;
  db?: Database.Database;
}): ApplyLearningCourseUpdateResult {
  if (args.adapter.course_plan_mode !== 'runtime') {
    throw new Error('course updates require a runtime-planned learning adapter');
  }
  validateScopeId('course_key', args.courseKey);
  validateScopeId('learner_key', args.learnerKey);
  validateOperationId(args.operationId);
  if (args.actorUserId !== undefined && args.actorUserId !== null) {
    validateScopeId('actor_user_id', args.actorUserId);
  }
  const db = args.db ?? getDb();

  return db.transaction((): ApplyLearningCourseUpdateResult => {
    const duplicate = db
      .prepare('SELECT * FROM learning_course_revisions WHERE operation_id = ?')
      .get(args.operationId) as LearningCourseRevisionRow | undefined;
    if (duplicate) {
      if (duplicate.course_key !== args.courseKey || duplicate.learner_key !== args.learnerKey) {
        throw new Error('operation_id already belongs to a different learning course');
      }
      const current = getLearningCourse(args.courseKey, args.learnerKey, db);
      if (!current) throw new Error('learning course projection is missing for an existing revision');
      return { applied: false, course: current, revision: toRevision(duplicate) };
    }

    const update = validateUpdate(args.update);
    const current = ensureRuntimeCourseRow(args.courseKey, args.learnerKey, db);
    if (current.version !== update.expected_course_version) {
      throw new Error(
        `stale learning course update: course version ${update.expected_course_version}, current ${current.version}`,
      );
    }
    const status = nextStatus(current.status, update.action);
    if (update.action === 'transition_stage' && !hasTable(db, 'learning_course_stages')) {
      throw new Error('transition_stage requires the learning course stages migration');
    }
    if (
      update.stage_id !== undefined &&
      hasTable(db, 'learning_course_stages') &&
      db
        .prepare(
          `SELECT 1 FROM learning_course_stages
            WHERE course_key = ? AND learner_key = ? AND stage_key = ?`,
        )
        .get(args.courseKey, args.learnerKey, update.stage_id)
    ) {
      throw new Error(`course stage already exists: ${update.stage_id}`);
    }
    const now = new Date().toISOString();
    const priorStage = update.action === 'transition_stage' ? ensureActiveStageSnapshot(db, current, { now }) : null;
    const nextCourse: LearningCourse = {
      ...current,
      status,
      version: current.version + 1,
      purpose: update.purpose ?? current.purpose,
      outcomes: update.outcomes ?? current.outcomes,
      main_path: update.main_path ?? current.main_path,
      learning_preferences: update.learning_preferences ?? current.learning_preferences,
      latest_revision_summary: update.revision_summary ?? current.latest_revision_summary,
      updated_at: now,
    };
    if (update.action === 'request_start' || update.action === 'start' || update.action === 'revise') {
      assertCompletePlan(nextCourse);
    }

    const planChanged =
      nextCourse.purpose !== current.purpose ||
      JSON.stringify(nextCourse.outcomes) !== JSON.stringify(current.outcomes) ||
      JSON.stringify(nextCourse.main_path) !== JSON.stringify(current.main_path) ||
      JSON.stringify(nextCourse.learning_preferences) !== JSON.stringify(current.learning_preferences);

    const updated = db
      .prepare(
        `UPDATE learning_courses
            SET status = ?, version = ?, purpose = ?, outcomes_json = ?,
                main_path_json = ?, learning_preferences_json = ?,
                latest_revision_summary = ?, updated_at = ?
          WHERE course_key = ? AND learner_key = ? AND version = ?`,
      )
      .run(
        nextCourse.status,
        nextCourse.version,
        nextCourse.purpose,
        JSON.stringify(nextCourse.outcomes),
        JSON.stringify(nextCourse.main_path),
        JSON.stringify(nextCourse.learning_preferences),
        nextCourse.latest_revision_summary,
        nextCourse.updated_at,
        nextCourse.course_key,
        nextCourse.learner_key,
        current.version,
      );
    if (updated.changes !== 1) throw new Error('learning course changed concurrently');

    if (planChanged || update.action === 'transition_stage') {
      reconcileLearningRuntime(db, nextCourse, nextCourse.updated_at);
    }
    if (update.action === 'start') {
      ensureActiveStageSnapshot(db, nextCourse, {
        stageKey: update.stage_id,
        title: update.stage_title,
        now: nextCourse.updated_at,
      });
    } else if (update.action === 'revise' && nextCourse.status === 'active') {
      ensureActiveStageSnapshot(db, nextCourse, { now: nextCourse.updated_at });
      syncActiveStagePlan(db, nextCourse, nextCourse.updated_at);
    } else if (update.action === 'transition_stage') {
      if (!priorStage || !update.stage_id || !update.stage_title || !update.prior_stage_outcome) {
        throw new Error('transition_stage could not resolve the prior and next stage');
      }
      db.prepare(
        `UPDATE learning_course_stages
            SET status = ?, exit_kind = ?, transition_reason = ?,
                ended_at = ?, updated_at = ?
          WHERE id = ? AND status = 'active'`,
      ).run(
        update.prior_stage_outcome,
        update.prior_stage_outcome,
        update.reason ?? null,
        nextCourse.updated_at,
        nextCourse.updated_at,
        priorStage.id,
      );
      insertActiveStage(db, nextCourse, {
        stageKey: update.stage_id,
        title: update.stage_title,
        entryKind: update.prior_stage_outcome === 'completed' ? 'progression' : 'redirection',
        predecessorStageId: priorStage.id,
        transitionReason: update.reason ?? null,
        now: nextCourse.updated_at,
      });
    }
    const revision = insertRevision(db, {
      operationId: args.operationId,
      action: update.action,
      actorUserId: args.actorUserId ?? null,
      fromStatus: current.status,
      course: nextCourse,
      reason: update.reason ?? null,
      now: nextCourse.updated_at,
    });
    return { applied: true, course: nextCourse, revision };
  })();
}
