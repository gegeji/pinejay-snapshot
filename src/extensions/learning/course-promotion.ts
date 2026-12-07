import type Database from 'better-sqlite3';

import {
  applyLearningCourseUpdate,
  ensureLearningCourse,
  getActiveLearningCourseStage,
  getEffectiveLearningAdapter,
  getLearningCourse,
  getLearningCourseRevisionByOperation,
} from './course.js';
import { ensureLearningFrontier } from './store.js';
import type {
  LearningCourse,
  LearningCourseOutcome,
  LearningCoursePathEntry,
  LearningDomainAdapter,
  LearningFrontier,
  LearningMove,
} from './types.js';
import { newId } from '../../shared/contracts/shared/ids.js';

const SAFE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

export interface RuntimeCoursePromotionPlan {
  schema_version: 1;
  migration_id: string;
  course_key: string;
  adapter_id: string;
  purpose: string;
  outcomes: LearningCourseOutcome[];
  main_path: LearningCoursePathEntry[];
  learning_preferences: string[];
  revision_summary: string;
  stage: {
    id: string;
    title: string;
  };
  start_frontier: {
    main_path_position: string;
    focus_outcomes: string[];
    active_question: string;
    active_concepts: string[];
    prerequisite_gaps: string[];
    open_inquiries: string[];
    review_due: unknown[];
    next_move_candidates: LearningMove[];
  };
  prior_coverage: {
    classification: 'prior_exposure';
    stage_id: string;
    stage_title: string;
    summary: string;
    mapped_path_ids: string[];
  };
}

export interface PromoteRuntimeCourseResult {
  applied: boolean;
  course: LearningCourse;
  frontier: LearningFrontier;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
    throw new Error(`${field} must be an array of non-empty strings`);
  }
  return value;
}

export function validateRuntimeCoursePromotionPlan(value: unknown): RuntimeCoursePromotionPlan {
  if (!isRecord(value) || value.schema_version !== 1) {
    throw new Error('runtime course promotion plan must use schema_version 1');
  }
  const migrationId = requireString(value.migration_id, 'migration_id');
  if (!SAFE_ID.test(migrationId)) throw new Error('migration_id must be a safe id');
  const courseKey = requireString(value.course_key, 'course_key');
  const adapterId = requireString(value.adapter_id, 'adapter_id');
  const purpose = requireString(value.purpose, 'purpose');
  const revisionSummary = requireString(value.revision_summary, 'revision_summary');
  if (!isRecord(value.stage)) throw new Error('stage must be an object');
  const stageId = requireString(value.stage.id, 'stage.id');
  if (!SAFE_ID.test(stageId)) throw new Error('stage.id must be a safe id');
  const stageTitle = requireString(value.stage.title, 'stage.title');
  if (!Array.isArray(value.outcomes) || value.outcomes.length === 0) {
    throw new Error('outcomes must contain at least one item');
  }
  if (!Array.isArray(value.main_path) || value.main_path.length === 0) {
    throw new Error('main_path must contain at least one item');
  }
  const outcomes = value.outcomes as LearningCourseOutcome[];
  const mainPath = value.main_path as LearningCoursePathEntry[];
  const outcomeIds = new Set<string>();
  for (const outcome of outcomes) {
    if (!isRecord(outcome) || typeof outcome.id !== 'string' || !SAFE_ID.test(outcome.id)) {
      throw new Error('each outcome requires a safe id');
    }
    requireString(outcome.description, `outcome ${outcome.id} description`);
    if (outcomeIds.has(outcome.id)) throw new Error(`duplicate outcome id: ${outcome.id}`);
    outcomeIds.add(outcome.id);
  }
  const pathIds = new Set<string>();
  for (const entry of mainPath) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !SAFE_ID.test(entry.id)) {
      throw new Error('each main_path item requires a safe id');
    }
    requireString(entry.label, `main_path ${entry.id} label`);
    if (pathIds.has(entry.id)) throw new Error(`duplicate main_path id: ${entry.id}`);
    pathIds.add(entry.id);
  }
  if (!isRecord(value.start_frontier)) throw new Error('start_frontier must be an object');
  const startPath = requireString(value.start_frontier.main_path_position, 'start_frontier.main_path_position');
  if (!pathIds.has(startPath)) throw new Error(`start frontier path is not declared: ${startPath}`);
  const focusOutcomes = requireStringArray(value.start_frontier.focus_outcomes, 'start_frontier.focus_outcomes');
  for (const id of focusOutcomes) {
    if (!outcomeIds.has(id)) throw new Error(`start frontier outcome is not declared: ${id}`);
  }
  if (!isRecord(value.prior_coverage) || value.prior_coverage.classification !== 'prior_exposure') {
    throw new Error('prior_coverage must use the prior_exposure classification');
  }
  const priorStageId = requireString(value.prior_coverage.stage_id, 'prior_coverage.stage_id');
  if (!SAFE_ID.test(priorStageId)) throw new Error('prior_coverage.stage_id must be a safe id');
  if (priorStageId === stageId) throw new Error('prior and active stage ids must differ');
  const mappedPathIds = requireStringArray(value.prior_coverage.mapped_path_ids, 'prior_coverage.mapped_path_ids');
  for (const id of mappedPathIds) {
    if (!pathIds.has(id)) throw new Error(`prior coverage path is not declared: ${id}`);
  }

  return {
    schema_version: 1,
    migration_id: migrationId,
    course_key: courseKey,
    adapter_id: adapterId,
    purpose,
    outcomes,
    main_path: mainPath,
    learning_preferences: requireStringArray(value.learning_preferences, 'learning_preferences'),
    revision_summary: revisionSummary,
    stage: { id: stageId, title: stageTitle },
    start_frontier: {
      main_path_position: startPath,
      focus_outcomes: focusOutcomes,
      active_question: requireString(value.start_frontier.active_question, 'start_frontier.active_question'),
      active_concepts: requireStringArray(value.start_frontier.active_concepts, 'start_frontier.active_concepts'),
      prerequisite_gaps: requireStringArray(value.start_frontier.prerequisite_gaps, 'start_frontier.prerequisite_gaps'),
      open_inquiries: requireStringArray(value.start_frontier.open_inquiries, 'start_frontier.open_inquiries'),
      review_due: Array.isArray(value.start_frontier.review_due) ? value.start_frontier.review_due : [],
      next_move_candidates: requireStringArray(
        value.start_frontier.next_move_candidates,
        'start_frontier.next_move_candidates',
      ) as LearningMove[],
    },
    prior_coverage: {
      classification: 'prior_exposure',
      stage_id: priorStageId,
      stage_title: requireString(value.prior_coverage.stage_title, 'prior_coverage.stage_title'),
      summary: requireString(value.prior_coverage.summary, 'prior_coverage.summary'),
      mapped_path_ids: mappedPathIds,
    },
  };
}

function samePlan(course: LearningCourse, plan: RuntimeCoursePromotionPlan): boolean {
  return (
    course.purpose === plan.purpose &&
    JSON.stringify(course.outcomes) === JSON.stringify(plan.outcomes) &&
    JSON.stringify(course.main_path) === JSON.stringify(plan.main_path) &&
    JSON.stringify(course.learning_preferences) === JSON.stringify(plan.learning_preferences)
  );
}

export function promoteLegacyLearningCourse(args: {
  db: Database.Database;
  adapter: LearningDomainAdapter;
  plan: RuntimeCoursePromotionPlan;
  actorUserId: string;
}): PromoteRuntimeCourseResult {
  const { db, adapter, plan, actorUserId } = args;
  if (adapter.course_plan_mode !== 'runtime') throw new Error('course promotion requires a runtime adapter');
  if (adapter.id !== plan.adapter_id)
    throw new Error(`adapter mismatch: expected ${plan.adapter_id}, got ${adapter.id}`);
  if ((adapter.learner_key ?? 'owner').trim().length === 0) throw new Error('adapter learner key is empty');
  const learnerKey = adapter.learner_key ?? 'owner';
  const proposalOperationId = `promotion:${plan.migration_id}:proposal`;
  const startOperationId = `promotion:${plan.migration_id}:start`;

  return db.transaction(() => {
    const before = getLearningCourse(plan.course_key, learnerKey, db);
    const proposalRevision = getLearningCourseRevisionByOperation(proposalOperationId, db);
    const startRevision = getLearningCourseRevisionByOperation(startOperationId, db);
    const resumable =
      before === null ||
      (before.status === 'planning' && before.version === 0 && proposalRevision === null && startRevision === null) ||
      (proposalRevision !== null && (startRevision !== null || before?.status === 'awaiting_start_confirmation'));
    if (!resumable) {
      throw new Error(`course ${plan.course_key} already has an unrelated runtime plan; use a normal course revision`);
    }

    const legacyFrontier = db
      .prepare(
        `SELECT adapter_id, adapter_version, version, main_path_position,
                focus_outcomes_json, active_question, active_concepts_json,
                evidence_summary_json, created_at, updated_at
           FROM learning_frontiers WHERE course_key = ? AND learner_key = ?`,
      )
      .get(plan.course_key, learnerKey) as
      | {
          adapter_id: string;
          adapter_version: string;
          version: number;
          main_path_position: string;
          focus_outcomes_json: string;
          active_question: string;
          active_concepts_json: string;
          evidence_summary_json: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    ensureLearningCourse(plan.course_key, learnerKey, adapter, db);
    applyLearningCourseUpdate({
      courseKey: plan.course_key,
      learnerKey,
      adapter,
      operationId: proposalOperationId,
      actorUserId,
      update: {
        action: 'request_start',
        expected_course_version: 0,
        purpose: plan.purpose,
        outcomes: plan.outcomes,
        main_path: plan.main_path,
        learning_preferences: plan.learning_preferences,
        revision_summary: plan.revision_summary,
        reason: 'Operator requested migration from a legacy static learning channel to a systematic runtime course.',
      },
      db,
    });
    applyLearningCourseUpdate({
      courseKey: plan.course_key,
      learnerKey,
      adapter,
      operationId: startOperationId,
      actorUserId,
      update: {
        action: 'start',
        expected_course_version: 1,
        stage_id: plan.stage.id,
        stage_title: plan.stage.title,
        reason: 'The operator explicitly requested that the replanned course become active immediately.',
      },
      db,
    });

    const course = getLearningCourse(plan.course_key, learnerKey, db);
    if (!course || course.status !== 'active' || !samePlan(course, plan)) {
      throw new Error(`course ${plan.course_key} did not reach the expected active runtime plan`);
    }
    const activeStage = getActiveLearningCourseStage(plan.course_key, learnerKey, db);
    if (!activeStage || activeStage.stage_key !== plan.stage.id) {
      throw new Error(`course ${plan.course_key} did not create the expected active stage`);
    }
    const existingPriorStage = db
      .prepare(
        `SELECT id FROM learning_course_stages
          WHERE course_key = ? AND learner_key = ? AND stage_key = ?`,
      )
      .get(plan.course_key, learnerKey, plan.prior_coverage.stage_id) as { id: string } | undefined;
    let priorStageId = existingPriorStage?.id ?? null;
    if (!existingPriorStage) {
      const legacyStageId = newId('lcs');
      priorStageId = legacyStageId;
      const legacyOutcomes =
        adapter.course_design?.outcomes && adapter.course_design.outcomes.length > 0
          ? adapter.course_design.outcomes
          : adapter.competence_model;
      const legacyPath =
        adapter.course_design?.main_path && adapter.course_design.main_path.length > 0
          ? adapter.course_design.main_path
          : [
              {
                id: 'legacy-material',
                label: plan.prior_coverage.stage_title,
                description: plan.prior_coverage.summary,
              },
            ];
      const stageStartedAt = legacyFrontier?.created_at ?? course.created_at;
      db.prepare(
        `INSERT INTO learning_course_stages
           (id, course_key, learner_key, stage_key, ordinal, title, status,
            entry_kind, exit_kind, predecessor_stage_id, course_version, purpose,
            outcomes_json, main_path_json, learning_preferences_json,
            transition_reason, started_at, ended_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, 'redirected', 'legacy_import', 'redirected',
                 NULL, 0, ?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
      ).run(
        legacyStageId,
        plan.course_key,
        learnerKey,
        plan.prior_coverage.stage_id,
        plan.prior_coverage.stage_title,
        adapter.anchor_goal,
        JSON.stringify(legacyOutcomes),
        JSON.stringify(legacyPath),
        plan.prior_coverage.summary,
        stageStartedAt,
        course.updated_at,
        stageStartedAt,
        course.updated_at,
      );
    }
    if (!priorStageId) throw new Error(`course ${plan.course_key} could not resolve the legacy stage`);
    db.prepare(
      `UPDATE learning_course_stages
          SET predecessor_stage_id = ?, entry_kind = 'redirection',
              transition_reason = ?, updated_at = ?
        WHERE id = ?`,
    ).run(priorStageId, plan.revision_summary, course.updated_at, activeStage.id);
    const effective = getEffectiveLearningAdapter(plan.course_key, learnerKey, adapter, db);
    let frontier = ensureLearningFrontier(plan.course_key, learnerKey, effective, db);
    const alreadyImported = frontier.evidence_summary.some(
      (entry) => isRecord(entry) && entry.type === 'legacy_course_import' && entry.migration_id === plan.migration_id,
    );
    if (!alreadyImported) {
      const evidenceSummary = [
        ...frontier.evidence_summary,
        {
          type: 'legacy_course_import',
          migration_id: plan.migration_id,
          classification: plan.prior_coverage.classification,
          source: 'legacy_static_course',
          note: plan.prior_coverage.summary,
          mapped_path_ids: plan.prior_coverage.mapped_path_ids,
          legacy_frontier: legacyFrontier
            ? {
                adapter_id: legacyFrontier.adapter_id,
                adapter_version: legacyFrontier.adapter_version,
                version: legacyFrontier.version,
                main_path_position: legacyFrontier.main_path_position,
                focus_outcomes: JSON.parse(legacyFrontier.focus_outcomes_json) as unknown,
                active_question: legacyFrontier.active_question,
                active_concepts: JSON.parse(legacyFrontier.active_concepts_json) as unknown,
                updated_at: legacyFrontier.updated_at,
              }
            : null,
        },
      ];
      const next = plan.start_frontier;
      db.prepare(
        `UPDATE learning_frontiers
            SET adapter_id = ?, adapter_version = ?, anchor_goal = ?,
                main_path_position = ?, focus_outcomes_json = ?,
                active_question = ?, active_concepts_json = ?,
                prerequisite_gaps_json = ?, open_inquiries_json = ?,
                evidence_summary_json = ?, review_due_json = ?,
                next_move_candidates_json = ?, updated_at = ?
          WHERE course_key = ? AND learner_key = ?`,
      ).run(
        adapter.id,
        adapter.adapter_version,
        course.purpose,
        next.main_path_position,
        JSON.stringify(next.focus_outcomes),
        next.active_question,
        JSON.stringify(next.active_concepts),
        JSON.stringify(next.prerequisite_gaps),
        JSON.stringify(next.open_inquiries),
        JSON.stringify(evidenceSummary),
        JSON.stringify(next.review_due),
        JSON.stringify(next.next_move_candidates),
        new Date().toISOString(),
        plan.course_key,
        learnerKey,
      );
      frontier = ensureLearningFrontier(plan.course_key, learnerKey, effective, db);
    }

    return { applied: before === null || !alreadyImported, course, frontier };
  })();
}
