import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { DATA_DIR, GROUPS_DIR } from '../src/shared/config.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { validateLearningDomainAdapter } from '../src/extensions/learning/adapter.js';
import { updateLearningState } from '../src/extensions/learning/store.js';
import type { LearningStateUpdateInput } from '../src/extensions/learning/types.js';
import type { Session } from '../src/shared/types.js';

const COURSE_KEY = 'course_history_learning';
const LEARNER_KEY = 'owner';
const SOURCE_OPERATION_ID = 'legacy:lscmd-1785561986565-i6t6oqtl';
const REPAIR_OPERATION_ID = `repair:${SOURCE_OPERATION_ID}`;
const TARGET_PATH = 'emergence_of_communities';

interface LedgerRow {
  operation_id: string;
  visible_message_out_id: string;
  course_key: string;
  learner_key: string;
  session_id: string;
  state_event: string;
  delivery_json: string;
  visible_status: string;
  state_status: string;
  state_error: string | null;
  prepared_at: string;
}

interface FrontierRow {
  episode_phase: string;
  episode_version: number;
  main_path_position: string;
  focus_outcomes_json: string;
  detour_stack_json: string;
}

interface CourseRow {
  status: string;
  main_path_json: string;
  outcomes_json: string;
}

function parseObject(raw: string, label: string): Record<string, unknown> {
  const value = JSON.parse(raw) as unknown;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parseSourceUpdate(row: LedgerRow): LearningStateUpdateInput {
  const delivery = parseObject(row.delivery_json, 'legacy delivery_json');
  const update = delivery.update;
  if (typeof update !== 'object' || update === null || Array.isArray(update)) {
    throw new Error('legacy delivery ledger row has no state update');
  }
  return update as LearningStateUpdateInput;
}

function parseIds(raw: string, label: string): Set<string> {
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON array`);
  return new Set(
    value.map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return '';
      return typeof (entry as Record<string, unknown>).id === 'string'
        ? String((entry as Record<string, unknown>).id)
        : '';
    }),
  );
}

const apply = process.argv.includes('--apply');
const dbPath = path.join(DATA_DIR, 'v2.db');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const source = db.prepare('SELECT * FROM learning_delivery_ledger WHERE operation_id = ?').get(SOURCE_OPERATION_ID) as
  LedgerRow | undefined;
if (!source) throw new Error(`reviewed source delivery is missing: ${SOURCE_OPERATION_ID}`);
if (
  source.course_key !== COURSE_KEY ||
  source.learner_key !== LEARNER_KEY ||
  source.state_event !== 'advance_main_path' ||
  source.visible_status !== 'delivered' ||
  source.state_status !== 'rejected'
) {
  throw new Error('reviewed source must be a delivered/rejected History advance_main_path operation');
}
if (!source.state_error?.includes('stale learning state update')) {
  throw new Error('reviewed source rejection is not the expected legacy stale-version failure');
}

const sourceUpdate = parseSourceUpdate(source);
if (sourceUpdate.main_path_position !== TARGET_PATH) {
  throw new Error(`reviewed source targets ${String(sourceUpdate.main_path_position)}, expected ${TARGET_PATH}`);
}
const focusOutcomes = sourceUpdate.focus_outcomes ?? [];
if (focusOutcomes.length === 0) throw new Error('reviewed source contains no focus outcomes');

const course = db
  .prepare(
    'SELECT status, main_path_json, outcomes_json FROM learning_courses WHERE course_key = ? AND learner_key = ?',
  )
  .get(COURSE_KEY, LEARNER_KEY) as CourseRow | undefined;
if (!course || course.status !== 'active') throw new Error('History runtime course is not active');
if (!parseIds(course.main_path_json, 'course main path').has(TARGET_PATH)) {
  throw new Error(`reviewed target is not declared by the active course: ${TARGET_PATH}`);
}
const outcomeIds = parseIds(course.outcomes_json, 'course outcomes');
if (focusOutcomes.some((id) => !outcomeIds.has(id))) {
  throw new Error('reviewed source references outcomes outside the active course');
}

const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(source.session_id) as Session | undefined;
if (!session || session.logical_channel_id !== COURSE_KEY) {
  throw new Error('reviewed source session is missing or belongs to another logical course');
}
const adapterPath = path.join(GROUPS_DIR, session.agent_group_id, 'learning-domain.json');
if (!fs.existsSync(adapterPath)) throw new Error(`History runtime adapter is missing: ${adapterPath}`);
const adapter = validateLearningDomainAdapter(JSON.parse(fs.readFileSync(adapterPath, 'utf8')) as unknown);
if (adapter.learner_key !== LEARNER_KEY || adapter.course_plan_mode !== 'runtime') {
  throw new Error('History adapter does not match the reviewed runtime course scope');
}

const conflicting = (
  db
    .prepare(
      `SELECT operation_id, delivery_json
       FROM learning_delivery_ledger
      WHERE course_key = ? AND learner_key = ?
        AND state_event = 'advance_main_path' AND state_status = 'committed'
        AND prepared_at > ?`,
    )
    .all(COURSE_KEY, LEARNER_KEY, source.prepared_at) as Array<Pick<LedgerRow, 'operation_id' | 'delivery_json'>>
).filter((row) => parseSourceUpdate(row as LedgerRow).main_path_position !== TARGET_PATH);
if (conflicting.length > 0) {
  throw new Error(`a later committed advance conflicts with the reviewed target: ${conflicting[0]!.operation_id}`);
}

const priorRepair = db
  .prepare(
    `SELECT id, episode_version, created_at
       FROM learning_state_transitions
      WHERE course_key = ? AND learner_key = ?
        AND json_extract(metadata_json, '$.operation_id') = ?`,
  )
  .get(COURSE_KEY, LEARNER_KEY, REPAIR_OPERATION_ID) as
  { id: string; episode_version: number; created_at: string } | undefined;
const before = db
  .prepare(
    `SELECT episode_phase, episode_version, main_path_position,
            focus_outcomes_json, detour_stack_json
       FROM learning_frontiers WHERE course_key = ? AND learner_key = ?`,
  )
  .get(COURSE_KEY, LEARNER_KEY) as FrontierRow | undefined;
if (!before) throw new Error('History frontier is missing');
if (!priorRepair && before.main_path_position === TARGET_PATH) {
  throw new Error('History frontier already has the target without this reviewed repair operation');
}
if (!priorRepair && before.episode_phase !== 'ready') {
  throw new Error(`History frontier is not ready for repair: ${before.episode_phase}`);
}

let backupPath: string | null = null;
if (apply && !priorRepair) {
  const backupDir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  backupPath = path.join(backupDir, `v2-before-history-frontier-repair-${stamp}.db`);
  await db.backup(backupPath);
  runMigrations(db);
  updateLearningState({
    session,
    adapter,
    db,
    actorUserId: LEARNER_KEY,
    operationId: REPAIR_OPERATION_ID,
    update: {
      event: 'advance_main_path',
      expected_episode_version: before.episode_version,
      main_path_position: TARGET_PATH,
      focus_outcomes: focusOutcomes,
    },
  });
}

const after = db
  .prepare(
    `SELECT episode_phase, episode_version, main_path_position,
            focus_outcomes_json, detour_stack_json
       FROM learning_frontiers WHERE course_key = ? AND learner_key = ?`,
  )
  .get(COURSE_KEY, LEARNER_KEY) as FrontierRow;

process.stdout.write(
  `${JSON.stringify(
    {
      mode: apply ? 'apply' : 'dry-run',
      sourceOperationId: SOURCE_OPERATION_ID,
      sourceVisibleMessageId: source.visible_message_out_id,
      repairOperationId: REPAIR_OPERATION_ID,
      alreadyApplied: Boolean(priorRepair),
      backupPath,
      before: {
        episodePhase: before.episode_phase,
        episodeVersion: before.episode_version,
        mainPathPosition: before.main_path_position,
        focusOutcomes: JSON.parse(before.focus_outcomes_json),
        detourDepth: (JSON.parse(before.detour_stack_json) as unknown[]).length,
      },
      after: {
        episodePhase: after.episode_phase,
        episodeVersion: after.episode_version,
        mainPathPosition: after.main_path_position,
        focusOutcomes: JSON.parse(after.focus_outcomes_json),
        detourDepth: (JSON.parse(after.detour_stack_json) as unknown[]).length,
      },
    },
    null,
    2,
  )}\n`,
);

db.close();
