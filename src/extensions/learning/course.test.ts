import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration014CreateLogicalChannels } from '../../shared/db/migrations/014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from '../../shared/db/migrations/072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from '../../shared/db/migrations/073-learning-course-lifecycle.js';
import type { Session } from '../../shared/types.js';
import {
  applyLearningCourseUpdate,
  ensureLearningCourse,
  getDeclaredLearningGoalIds,
  getDeclaredLearningPathIds,
  getEffectiveLearningAdapter,
  getLearningCourse,
  isLearningCourseActive,
} from './course.js';
import { ensureLearningFrontier, prepareLearningActivity, updateLearningState } from './store.js';
import type { LearningDomainAdapter } from './types.js';

const TS = '2026-07-28T00:00:00.000Z';

const runtimeAdapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'runtime-course',
  adapter_version: 'runtime-v1',
  label: 'Runtime course',
  course_plan_mode: 'runtime',
  learner_key: 'owner',
  learner_profile: { baseline: 'unknown' },
  anchor_goal: 'Pending purpose',
  competence_model: [],
  concept_graph: {},
  knowledge_types: ['conceptual'],
  misconception_library: [],
  activity_generators: [],
  representation_rules: [],
  evidence_rules: [],
  epistemic_rules: [],
  safety_boundaries: [],
};

const staticAdapter: LearningDomainAdapter = {
  ...runtimeAdapter,
  id: 'static-course',
  course_plan_mode: 'static',
  anchor_goal: 'Understand the static course',
  competence_model: [{ id: 'fallback-goal' }],
  course_design: {
    outcomes: [{ id: 'static-goal' }],
    main_path: [{ id: 'static-module' }],
    navigation_rules: ['stay oriented'],
    assessment_rules: ['use evidence'],
  },
};

const plan = {
  purpose: 'Understand causal inference for product decisions',
  outcomes: [{ id: 'identify-confounding', description: 'Identify likely confounders in a product experiment.' }],
  main_path: [{ id: 'foundations', label: 'Foundations' }],
  learning_preferences: ['Prefer concrete product examples'],
};

const runtimeSession: Session = {
  id: 'session',
  agent_group_id: 'agent',
  messaging_group_id: null,
  thread_id: null,
  logical_channel_id: 'course',
  status: 'active',
  container_status: 'stopped',
  last_active: null,
  created_at: TS,
};

beforeEach(() => {
  const db = initTestDb();
  migration001CreateInitialSchema.up(db);
  migration014CreateLogicalChannels.up(db);
  migration070CreateLearningRuntimeTables.up(db);
  migration071AddLearningEpisodeState.up(db);
  migration072AddLearningHandoffs.up(db);
  migration073CreateLearningCourses.up(db);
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
  db.prepare(
    `INSERT INTO sessions
       (id, agent_group_id, logical_channel_id, status, container_status, created_at)
     VALUES ('session', 'agent', 'course', 'active', 'stopped', ?)`,
  ).run(TS);
});

afterEach(() => closeDb());

function apply(operationId: string, update: unknown, actorUserId: string | null = 'owner-user') {
  return applyLearningCourseUpdate({
    courseKey: 'course',
    learnerKey: 'owner',
    adapter: runtimeAdapter,
    operationId,
    actorUserId,
    update,
  });
}

function activateCourse(): void {
  apply('op-draft', { action: 'save_draft', expected_course_version: 0, ...plan });
  apply('op-propose', { action: 'request_start', expected_course_version: 1 });
  apply('op-start', { action: 'start', expected_course_version: 2 });
}

describe('learning course lifecycle', () => {
  it('keeps static adapters implicitly active without creating lifecycle rows', () => {
    expect(ensureLearningCourse('course', 'owner', staticAdapter)).toBeNull();
    expect(isLearningCourseActive('course', 'owner', staticAdapter)).toBe(true);
    expect(getLearningCourse('course', 'owner')).toBeNull();
    expect(getEffectiveLearningAdapter('course', 'owner', staticAdapter)).toBe(staticAdapter);
  });

  it('creates one planning projection and one created revision for a runtime adapter', () => {
    const first = ensureLearningCourse('course', 'owner', runtimeAdapter);
    const second = ensureLearningCourse('course', 'owner', runtimeAdapter);

    expect(first).toMatchObject({ status: 'planning', version: 0, purpose: '', outcomes: [], main_path: [] });
    expect(second).toEqual(first);
    expect(
      getDb().prepare('SELECT action, from_status, to_status, course_version FROM learning_course_revisions').all(),
    ).toEqual([{ action: 'created', from_status: null, to_status: 'planning', course_version: 0 }]);
    expect(isLearningCourseActive('course', 'owner', runtimeAdapter)).toBe(false);
  });

  it('blocks episode activities and state transitions until the course is explicitly active', () => {
    ensureLearningCourse('course', 'owner', runtimeAdapter);
    expect(() =>
      prepareLearningActivity({
        session: runtimeSession,
        adapter: runtimeAdapter,
        messageOutId: 'planning-activity',
        platformId: null,
        channelType: null,
        threadId: null,
        rawManifest: {},
      }),
    ).toThrow('active course');
    expect(() =>
      updateLearningState({
        session: runtimeSession,
        adapter: runtimeAdapter,
        update: {
          event: 'teaching_delivered',
          expected_episode_version: 0,
          delivery: { kind: 'teaching', summary: 'Must not be accepted before start.', goal_ids: ['planned'] },
        },
      }),
    ).toThrow('active course');
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM learning_frontiers').get()).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM learning_activities').get()).toEqual({ count: 0 });
  });

  it('persists draft, explicit proposal, and explicit start as full snapshots', () => {
    ensureLearningCourse('course', 'owner', runtimeAdapter);
    const draft = apply('op-draft', { action: 'save_draft', expected_course_version: 0, ...plan });
    expect(draft.course).toMatchObject({ status: 'planning', version: 1, ...plan });

    const proposal = apply('op-propose', {
      action: 'request_start',
      expected_course_version: 1,
      revision_summary: 'Initial proposal ready',
    });
    expect(proposal.course).toMatchObject({ status: 'awaiting_start_confirmation', version: 2 });

    const started = apply('op-start', { action: 'start', expected_course_version: 2 });
    expect(started.course).toMatchObject({ status: 'active', version: 3 });
    expect(started.revision).toMatchObject({
      operation_id: 'op-start',
      action: 'start',
      actor_user_id: 'owner-user',
      from_status: 'awaiting_start_confirmation',
      to_status: 'active',
      course_version: 3,
    });
    expect(started.revision.snapshot).toEqual(started.course);
    expect(isLearningCourseActive('course', 'owner', runtimeAdapter)).toBe(true);
    expect(() => apply('op-start-again', { action: 'start', expected_course_version: 3 })).toThrow(
      'awaiting start confirmation',
    );
  });

  it('returns the original revision on operation replay before checking a stale payload version', () => {
    ensureLearningCourse('course', 'owner', runtimeAdapter);
    const first = apply('op-replay', { action: 'save_draft', expected_course_version: 0, ...plan });
    const replay = apply('op-replay', { action: 'start', expected_course_version: -1 });

    expect(first.applied).toBe(true);
    expect(replay.applied).toBe(false);
    expect(replay.course.version).toBe(1);
    expect(replay.revision.id).toBe(first.revision.id);
    expect(replay.revision.action).toBe('save_draft');
    expect(() => apply('op-stale', { action: 'save_draft', expected_course_version: 0, purpose: 'Other' })).toThrow(
      'stale learning course update',
    );
  });

  it('supports revising while awaiting confirmation and returning the proposal to planning', () => {
    ensureLearningCourse('course', 'owner', runtimeAdapter);
    apply('op-draft', { action: 'save_draft', expected_course_version: 0, ...plan });
    apply('op-propose', { action: 'request_start', expected_course_version: 1 });
    const revised = apply('op-revise', {
      action: 'revise',
      expected_course_version: 2,
      purpose: 'Use causal inference to evaluate marketplace launches',
    });
    expect(revised.course.status).toBe('awaiting_start_confirmation');

    const draft = apply('op-back-to-draft', {
      action: 'save_draft',
      expected_course_version: 3,
      learning_preferences: ['Use marketplace examples'],
    });
    expect(draft.course).toMatchObject({ status: 'planning', version: 4 });
  });

  it('rejects incomplete proposals, invalid transitions, unsafe ids, and oversized input', () => {
    ensureLearningCourse('course', 'owner', runtimeAdapter);
    expect(() => apply('op-empty', { action: 'request_start', expected_course_version: 0 })).toThrow(
      'non-empty purpose',
    );
    expect(() =>
      apply('op-duplicate-id', {
        action: 'save_draft',
        expected_course_version: 0,
        outcomes: [
          { id: 'same', description: 'One' },
          { id: 'same', description: 'Two' },
        ],
      }),
    ).toThrow('duplicate outcome id');
    expect(() =>
      apply('op-unsafe-id', {
        action: 'save_draft',
        expected_course_version: 0,
        main_path: [{ id: 'not safe', label: 'Bad' }],
      }),
    ).toThrow('safe id');
    expect(() =>
      apply('op-too-long', {
        action: 'save_draft',
        expected_course_version: 0,
        learning_preferences: ['x'.repeat(501)],
      }),
    ).toThrow('learning_preferences');
    expect(() =>
      applyLearningCourseUpdate({
        courseKey: 'course',
        learnerKey: 'owner',
        adapter: runtimeAdapter,
        operationId: 'unsafe operation',
        update: { action: 'save_draft', expected_course_version: 0, purpose: 'Purpose' },
      }),
    ).toThrow('operation_id');
  });
});

describe('runtime plan overlay and reconciliation', () => {
  it('uses the runtime plan as the effective goal/path catalog', () => {
    ensureLearningCourse('course', 'owner', runtimeAdapter);
    apply('op-draft', { action: 'save_draft', expected_course_version: 0, ...plan });
    const effective = getEffectiveLearningAdapter('course', 'owner', runtimeAdapter);

    expect(effective.anchor_goal).toBe(plan.purpose);
    expect(effective.course_design?.outcomes).toEqual(plan.outcomes);
    expect(effective.course_design?.main_path).toEqual(plan.main_path);
    expect(effective.learner_profile).toMatchObject({ learning_preferences: plan.learning_preferences });
    expect([...getDeclaredLearningGoalIds(effective)]).toEqual(['identify-confounding']);
    expect([...getDeclaredLearningPathIds(effective)]).toEqual(['foundations']);
    expect([...getDeclaredLearningGoalIds(staticAdapter)]).toEqual(['static-goal']);
  });

  it('reanchors the frontier, stales pending controls, and preserves evidence in one revision', () => {
    activateCourse();
    const effective = getEffectiveLearningAdapter('course', 'owner', runtimeAdapter);
    ensureLearningFrontier('course', 'owner', effective);
    const db = getDb();
    db.prepare(
      `UPDATE learning_frontiers
          SET version = 7, anchor_goal = ?, focus_outcomes_json = ?,
              main_path_position = ?, episode_phase = 'awaiting_response',
              episode_version = 4, active_activity_id = 'activity',
              consecutive_activity_count = 2,
              continuation_mode = 'bounded_auto', auto_remaining = 3
        WHERE course_key = 'course' AND learner_key = 'owner'`,
    ).run(plan.purpose, JSON.stringify(['identify-confounding', 'removed-goal']), 'removed-module');
    db.prepare(
      `INSERT INTO learning_activities
         (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
          move, manifest_json, frontier_version, created_at)
       VALUES ('activity', 'course', 'owner', 'agent', 'session', 'activity-out',
               'predict', '{}', 7, ?)`,
    ).run(TS);
    db.prepare(
      `INSERT INTO learning_actions
         (token, activity_id, action_key, label, selected_label, value_json)
       VALUES ('activity-token', 'activity', 'answer', 'Answer', 'Answered', 'true')`,
    ).run();
    db.prepare(
      `INSERT INTO learning_evidence
         (id, course_key, learner_key, activity_id, move, response_json,
          frontier_version, created_at)
       VALUES ('evidence', 'course', 'owner', 'activity', 'predict', 'true', 7, ?)`,
    ).run(TS);
    db.prepare(
      `INSERT INTO learning_handoffs
         (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
          frontier_version, episode_version, continuation_mode, auto_remaining, created_at)
       VALUES ('handoff', 'course', 'owner', 'agent', 'session', 'handoff-out',
               7, 4, 'bounded_auto', 3, ?)`,
    ).run(TS);
    db.prepare(
      `INSERT INTO learning_handoff_actions
         (token, handoff_id, action_key, label, selected_label)
       VALUES ('handoff-token', 'handoff', 'continue', 'Continue', 'Continued')`,
    ).run();

    const revised = apply('op-active-revision', {
      action: 'revise',
      expected_course_version: 3,
      purpose: 'Evaluate marketplace launches with causal evidence',
      outcomes: [
        ...plan.outcomes,
        { id: 'choose-design', description: 'Choose an appropriate identification strategy.' },
      ],
      main_path: [{ id: 'marketplace-designs', label: 'Marketplace designs' }],
      revision_summary: 'Shifted examples and path to marketplaces',
    });

    expect(revised.course).toMatchObject({ status: 'active', version: 4 });
    expect(
      db
        .prepare(
          `SELECT version, anchor_goal, focus_outcomes_json, main_path_position,
                  episode_phase, episode_version, active_activity_id,
                  consecutive_activity_count, continuation_mode, auto_remaining
             FROM learning_frontiers WHERE course_key = 'course' AND learner_key = 'owner'`,
        )
        .get(),
    ).toEqual({
      version: 8,
      anchor_goal: 'Evaluate marketplace launches with causal evidence',
      focus_outcomes_json: '["identify-confounding"]',
      main_path_position: 'marketplace-designs',
      episode_phase: 'ready',
      episode_version: 5,
      active_activity_id: null,
      consecutive_activity_count: 0,
      continuation_mode: 'manual',
      auto_remaining: 0,
    });
    expect(db.prepare("SELECT status FROM learning_activities WHERE id = 'activity'").get()).toEqual({
      status: 'stale',
    });
    expect(db.prepare("SELECT status FROM learning_actions WHERE token = 'activity-token'").get()).toEqual({
      status: 'stale',
    });
    expect(db.prepare("SELECT status FROM learning_handoffs WHERE id = 'handoff'").get()).toEqual({
      status: 'stale',
    });
    expect(db.prepare("SELECT status FROM learning_handoff_actions WHERE token = 'handoff-token'").get()).toEqual({
      status: 'stale',
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM learning_evidence WHERE id = 'evidence'").get()).toEqual({
      count: 1,
    });
  });
});
