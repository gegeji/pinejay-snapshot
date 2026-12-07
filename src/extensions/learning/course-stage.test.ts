import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration014CreateLogicalChannels } from '../../shared/db/migrations/014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from '../../shared/db/migrations/072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from '../../shared/db/migrations/073-learning-course-lifecycle.js';
import { migration077AddLearningCourseStages } from '../../shared/db/migrations/077-learning-course-stages.js';
import { applyLearningCourseUpdate, ensureLearningCourse, getLearningCourseStages } from './course.js';
import { ensureLearningFrontier } from './store.js';
import type { LearningDomainAdapter } from './types.js';

const adapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'course-adapter',
  adapter_version: 'v1',
  label: 'Course',
  course_plan_mode: 'runtime',
  learner_key: 'owner',
  learner_profile: {},
  anchor_goal: 'Runtime plan',
  competence_model: [],
  concept_graph: {},
  knowledge_types: ['concept'],
  misconception_library: [],
  activity_generators: [],
  representation_rules: [],
  evidence_rules: [],
  epistemic_rules: [],
  safety_boundaries: [],
  course_design: { outcomes: [], main_path: [], navigation_rules: [], assessment_rules: [] },
};

const stageOne = {
  purpose: 'Build foundations',
  outcomes: [{ id: 'foundation', description: 'Explain the foundations.' }],
  main_path: [{ id: 'foundation-path', label: 'Foundation path' }],
  learning_preferences: ['Use examples'],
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
  db.prepare("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('agent', 'Agent', 'agent', 't')").run();
  db.prepare(
    "INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES ('course', 'Course', 'front', 'agent', 't')",
  ).run();
});

afterEach(() => closeDb());

function update(operationId: string, input: unknown) {
  return applyLearningCourseUpdate({
    courseKey: 'course',
    learnerKey: 'owner',
    adapter,
    operationId,
    actorUserId: 'owner-user',
    update: input,
  });
}

function startStageOne(): void {
  ensureLearningCourse('course', 'owner', adapter);
  update('proposal', { action: 'request_start', expected_course_version: 0, ...stageOne });
  update('start', {
    action: 'start',
    expected_course_version: 1,
    stage_id: 'foundations',
    stage_title: 'Foundations',
  });
}

describe('runtime course stage transitions', () => {
  it('creates an initial stage and atomically progresses to a complete new route', () => {
    startStageOne();
    const db = getDb();
    const effective = {
      ...adapter,
      anchor_goal: stageOne.purpose,
      course_design: { ...adapter.course_design!, outcomes: stageOne.outcomes, main_path: stageOne.main_path },
    };
    ensureLearningFrontier('course', 'owner', effective, db);
    db.prepare(
      `UPDATE learning_frontiers
          SET evidence_summary_json = '[{"type":"learner_response","response":"kept"}]',
              episode_version = 4
        WHERE course_key = 'course' AND learner_key = 'owner'`,
    ).run();

    const transitioned = update('transition-to-applications', {
      action: 'transition_stage',
      expected_course_version: 2,
      stage_id: 'applications',
      stage_title: 'Applications',
      prior_stage_outcome: 'completed',
      purpose: 'Apply the foundations to authentic cases',
      outcomes: [{ id: 'transfer', description: 'Transfer the framework to a new case.' }],
      main_path: [{ id: 'case-studio', label: 'Case studio' }],
      learning_preferences: ['Use authentic cases'],
      revision_summary: 'Advanced from foundations to applications.',
      reason: 'The learner explicitly completed the foundation stage and requested applications.',
    });

    expect(transitioned.course).toMatchObject({
      status: 'active',
      version: 3,
      purpose: 'Apply the foundations to authentic cases',
    });
    expect(getLearningCourseStages('course', 'owner')).toMatchObject([
      {
        stage_key: 'foundations',
        ordinal: 1,
        title: 'Foundations',
        status: 'completed',
        entry_kind: 'initial',
        exit_kind: 'completed',
      },
      {
        stage_key: 'applications',
        ordinal: 2,
        title: 'Applications',
        status: 'active',
        entry_kind: 'progression',
        exit_kind: null,
      },
    ]);
    expect(
      db
        .prepare(
          `SELECT main_path_position, focus_outcomes_json, episode_phase,
                  episode_version, evidence_summary_json
             FROM learning_frontiers WHERE course_key = 'course' AND learner_key = 'owner'`,
        )
        .get(),
    ).toEqual({
      main_path_position: 'case-studio',
      focus_outcomes_json: '["transfer"]',
      episode_phase: 'ready',
      episode_version: 5,
      evidence_summary_json: '[{"type":"learner_response","response":"kept"}]',
    });
    expect(
      db
        .prepare("SELECT action FROM learning_course_revisions WHERE operation_id = 'transition-to-applications'")
        .get(),
    ).toEqual({ action: 'transition_stage' });
  });

  it('replays a transition idempotently and rejects duplicate stage identities', () => {
    startStageOne();
    const transition = {
      action: 'transition_stage',
      expected_course_version: 2,
      stage_id: 'new-direction',
      stage_title: 'New direction',
      prior_stage_outcome: 'redirected',
      purpose: 'Change the course direction',
      outcomes: [{ id: 'new-goal', description: 'Serve the new goal.' }],
      main_path: [{ id: 'new-path', label: 'New path' }],
      reason: 'The learner explicitly chose a different route before completing foundations.',
    };
    const first = update('redirect-stage', transition);
    const replay = update('redirect-stage', { action: 'transition_stage', expected_course_version: -1 });

    expect(first.applied).toBe(true);
    expect(replay.applied).toBe(false);
    expect(replay.revision.id).toBe(first.revision.id);
    expect(getLearningCourseStages('course', 'owner')).toHaveLength(2);
    expect(() =>
      update('duplicate-stage', {
        ...transition,
        expected_course_version: 3,
      }),
    ).toThrow('course stage already exists');
  });

  it('requires a complete new stage and an active course', () => {
    ensureLearningCourse('course', 'owner', adapter);
    expect(() =>
      update('incomplete-stage', {
        action: 'transition_stage',
        expected_course_version: 0,
        stage_id: 'next',
        stage_title: 'Next',
        prior_stage_outcome: 'completed',
        reason: 'Move on',
      }),
    ).toThrow('complete purpose, outcomes, and main_path');
  });
});
