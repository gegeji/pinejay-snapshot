import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration014CreateLogicalChannels } from '../../shared/db/migrations/014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from '../../shared/db/migrations/072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from '../../shared/db/migrations/073-learning-course-lifecycle.js';
import { migration077AddLearningCourseStages } from '../../shared/db/migrations/077-learning-course-stages.js';
import { applyLearningCourseUpdate, ensureLearningCourse } from './course.js';
import {
  promoteLegacyLearningCourse,
  type RuntimeCoursePromotionPlan,
  validateRuntimeCoursePromotionPlan,
} from './course-promotion.js';
import { ensureLearningFrontier } from './store.js';
import type { LearningDomainAdapter } from './types.js';

const TS = '2026-08-01T00:00:00.000Z';

const legacyAdapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'psychology',
  adapter_version: 'legacy-v1',
  label: 'Psychology',
  course_plan_mode: 'static',
  learner_key: 'owner',
  learner_profile: {},
  anchor_goal: 'Legacy psychology goal',
  competence_model: [{ id: 'legacy-goal' }],
  concept_graph: {},
  knowledge_types: ['concept'],
  misconception_library: [],
  activity_generators: [],
  representation_rules: [],
  evidence_rules: [],
  epistemic_rules: [],
  safety_boundaries: [],
  course_design: {
    outcomes: [{ id: 'legacy-goal', description: 'Legacy goal' }],
    main_path: [{ id: 'legacy-path', label: 'Legacy path' }],
    navigation_rules: [],
    assessment_rules: [],
  },
  initial_frontier: {
    main_path_position: 'legacy-path',
    focus_outcomes: ['legacy-goal'],
    active_question: 'Legacy question',
    active_concepts: ['legacy-concept'],
    evidence_summary: [{ type: 'learner_response', response: 'legacy evidence' }],
  },
};

const runtimeAdapter: LearningDomainAdapter = {
  ...legacyAdapter,
  adapter_version: 'runtime-v2',
  course_plan_mode: 'runtime',
  anchor_goal: 'Runtime plan is authoritative',
  course_design: {
    outcomes: [],
    main_path: [],
    navigation_rules: ['follow the runtime plan'],
    assessment_rules: ['preserve evidence'],
  },
};

const plan: RuntimeCoursePromotionPlan = {
  schema_version: 1,
  migration_id: 'psychology-systematic-v1',
  course_key: 'course',
  adapter_id: 'psychology',
  purpose: 'Build a systematic psychology framework',
  outcomes: [
    { id: 'construct', description: 'Distinguish constructs from measures.' },
    { id: 'causality', description: 'Judge causal evidence.' },
  ],
  main_path: [
    { id: 'P0-method', label: 'Methods' },
    { id: 'P1-memory', label: 'Memory' },
  ],
  learning_preferences: ['Treat legacy lessons as prior exposure, not automatic mastery.'],
  revision_summary: 'Promoted the legacy channel into a systematic runtime course.',
  stage: { id: 'systematic-foundations', title: 'Systematic foundations' },
  start_frontier: {
    main_path_position: 'P0-method',
    focus_outcomes: ['construct', 'causality'],
    active_question: 'How can a psychology claim become testable?',
    active_concepts: ['construct', 'measure'],
    prerequisite_gaps: ['organize prior exposure'],
    open_inquiries: ['which prior ideas transfer'],
    review_due: ['legacy-memory'],
    next_move_candidates: ['orient', 'compare'],
  },
  prior_coverage: {
    classification: 'prior_exposure',
    stage_id: 'legacy-preview',
    stage_title: 'Legacy preview',
    summary: 'Earlier lessons covered methods and memory without a blanket mastery claim.',
    mapped_path_ids: ['P0-method', 'P1-memory'],
  },
};

beforeEach(() => {
  const db = initTestDb();
  migration001CreateInitialSchema.up(db);
  migration014CreateLogicalChannels.up(db);
  migration070CreateLearningRuntimeTables.up(db);
  migration071AddLearningEpisodeState.up(db);
  migration072AddLearningHandoffs.up(db);
  migration073CreateLearningCourses.up(db);
  migration077AddLearningCourseStages.up(db);
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    'agent',
    'Agent',
    'agent',
    TS,
  );
  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'course',
    'Course',
    'front',
    'agent',
    TS,
  );
});

afterEach(() => closeDb());

describe('legacy learning course promotion', () => {
  it('activates a runtime plan, preserves evidence, and records prior coverage', () => {
    const db = getDb();
    ensureLearningFrontier('course', 'owner', legacyAdapter, db);
    const result = promoteLegacyLearningCourse({ db, adapter: runtimeAdapter, plan, actorUserId: 'owner-user' });

    expect(result.applied).toBe(true);
    expect(result.course).toMatchObject({ status: 'active', version: 2, purpose: plan.purpose });
    expect(result.course.main_path.map((entry) => entry.id)).toEqual(['P0-method', 'P1-memory']);
    expect(result.frontier).toMatchObject({
      adapter_version: 'runtime-v2',
      main_path_position: 'P0-method',
      focus_outcomes: ['construct', 'causality'],
      active_question: 'How can a psychology claim become testable?',
      episode_phase: 'ready',
      episode_version: 1,
    });
    expect(result.frontier.evidence_summary[0]).toEqual({
      type: 'learner_response',
      response: 'legacy evidence',
    });
    expect(result.frontier.evidence_summary[1]).toMatchObject({
      type: 'legacy_course_import',
      migration_id: 'psychology-systematic-v1',
      classification: 'prior_exposure',
      mapped_path_ids: ['P0-method', 'P1-memory'],
      legacy_frontier: {
        adapter_version: 'legacy-v1',
        main_path_position: 'legacy-path',
        active_question: 'Legacy question',
      },
    });
    expect(
      db
        .prepare(
          'SELECT action, from_status, to_status, course_version FROM learning_course_revisions ORDER BY course_version',
        )
        .all(),
    ).toEqual([
      { action: 'created', from_status: null, to_status: 'planning', course_version: 0 },
      { action: 'request_start', from_status: 'planning', to_status: 'awaiting_start_confirmation', course_version: 1 },
      { action: 'start', from_status: 'awaiting_start_confirmation', to_status: 'active', course_version: 2 },
    ]);
    expect(
      db
        .prepare(
          `SELECT stage_key, ordinal, title, status, entry_kind, exit_kind,
                  predecessor_stage_id, transition_reason
             FROM learning_course_stages
            ORDER BY ordinal ASC`,
        )
        .all(),
    ).toEqual([
      {
        stage_key: 'legacy-preview',
        ordinal: 0,
        title: 'Legacy preview',
        status: 'redirected',
        entry_kind: 'legacy_import',
        exit_kind: 'redirected',
        predecessor_stage_id: null,
        transition_reason: 'Earlier lessons covered methods and memory without a blanket mastery claim.',
      },
      expect.objectContaining({
        stage_key: 'systematic-foundations',
        ordinal: 1,
        title: 'Systematic foundations',
        status: 'active',
        entry_kind: 'redirection',
        exit_kind: null,
        transition_reason: 'Promoted the legacy channel into a systematic runtime course.',
      }),
    ]);
    const stages = db
      .prepare(
        `SELECT id, stage_key, predecessor_stage_id, transition_reason
           FROM learning_course_stages ORDER BY ordinal ASC`,
      )
      .all() as Array<{
      id: string;
      stage_key: string;
      predecessor_stage_id: string | null;
      transition_reason: string | null;
    }>;
    expect(stages[1]?.predecessor_stage_id).toBe(stages[0]?.id);
  });

  it('is idempotent after the promotion has completed', () => {
    const db = getDb();
    ensureLearningFrontier('course', 'owner', legacyAdapter, db);
    promoteLegacyLearningCourse({ db, adapter: runtimeAdapter, plan, actorUserId: 'owner-user' });
    const replay = promoteLegacyLearningCourse({ db, adapter: runtimeAdapter, plan, actorUserId: 'owner-user' });

    expect(replay.applied).toBe(false);
    expect(replay.course.version).toBe(2);
    expect(
      replay.frontier.evidence_summary.filter(
        (entry) =>
          typeof entry === 'object' && entry !== null && (entry as { type?: string }).type === 'legacy_course_import',
      ),
    ).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM learning_course_revisions').get()).toEqual({ count: 3 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM learning_course_stages').get()).toEqual({ count: 2 });
  });

  it('refuses to overwrite an unrelated runtime plan', () => {
    const db = getDb();
    ensureLearningCourse('course', 'owner', runtimeAdapter, db);
    applyLearningCourseUpdate({
      courseKey: 'course',
      learnerKey: 'owner',
      adapter: runtimeAdapter,
      operationId: 'unrelated-plan',
      update: { action: 'save_draft', expected_course_version: 0, purpose: 'Different purpose' },
      db,
    });
    expect(() => promoteLegacyLearningCourse({ db, adapter: runtimeAdapter, plan, actorUserId: 'owner-user' })).toThrow(
      'unrelated runtime plan',
    );
  });

  it('rejects route mappings that are not declared by the new plan', () => {
    expect(() =>
      validateRuntimeCoursePromotionPlan({
        ...plan,
        prior_coverage: { ...plan.prior_coverage, mapped_path_ids: ['missing-path'] },
      }),
    ).toThrow('prior coverage path is not declared');
  });
});
