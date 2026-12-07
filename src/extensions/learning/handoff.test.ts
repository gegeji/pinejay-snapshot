import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration014CreateLogicalChannels } from '../../shared/db/migrations/014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from '../../shared/db/migrations/072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from '../../shared/db/migrations/073-learning-course-lifecycle.js';
import type { Session } from '../../shared/types.js';
import { applyLearningCourseUpdate, ensureLearningCourse } from './course.js';
import { ensureLearningFrontier } from './store.js';
import { consumeLearningHandoffAction, prepareLearningHandoff, prepareLearningHandoffIfEligible } from './handoff.js';
import type { LearningDomainAdapter } from './types.js';

const adapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'economics',
  adapter_version: '1',
  label: 'Economics',
  learner_key: 'telegram:1',
  learner_profile: {},
  anchor_goal: 'understand economic news and make sound investment decisions',
  competence_model: [],
  concept_graph: {},
  knowledge_types: [],
  misconception_library: [],
  activity_generators: [],
  representation_rules: [],
  evidence_rules: [],
  epistemic_rules: [],
  safety_boundaries: [],
};

const session: Session = {
  id: 'sess-1',
  agent_group_id: 'course-agent',
  messaging_group_id: null,
  thread_id: 'telegram:-100:11',
  logical_channel_id: 'economics-course',
  status: 'active',
  container_status: 'stopped',
  last_active: null,
  created_at: '2026-07-27T00:00:00.000Z',
};

function setup() {
  const db = new Database(':memory:');
  migration001CreateInitialSchema.up(db);
  migration070CreateLearningRuntimeTables.up(db);
  migration071AddLearningEpisodeState.up(db);
  migration072AddLearningHandoffs.up(db);
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    session.agent_group_id,
    'Course agent',
    'course-agent',
    session.created_at,
  );
  db.prepare(
    `INSERT INTO sessions
       (id, agent_group_id, thread_id, status,
        container_status, last_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.agent_group_id,
    session.thread_id,
    session.status,
    session.container_status,
    session.last_active,
    session.created_at,
  );
  ensureLearningFrontier('economics-course', 'telegram:1', adapter, db);
  return db;
}

function prepare(db: Database.Database, messageOutId = 'out-1', autoTriggered = false) {
  return prepareLearningHandoff({
    session,
    adapter,
    messageOutId,
    platformId: 'telegram:-100',
    channelType: 'telegram',
    threadId: 'telegram:-100:11',
    autoTriggered,
    db,
  });
}

function setupRuntimeCourse() {
  const db = new Database(':memory:');
  migration001CreateInitialSchema.up(db);
  migration014CreateLogicalChannels.up(db);
  migration070CreateLearningRuntimeTables.up(db);
  migration071AddLearningEpisodeState.up(db);
  migration072AddLearningHandoffs.up(db);
  migration073CreateLearningCourses.up(db);
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    session.agent_group_id,
    'Course agent',
    'course-agent',
    session.created_at,
  );
  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'economics-course',
    'Economics course',
    'front',
    session.agent_group_id,
    session.created_at,
  );
  db.prepare(
    `INSERT INTO sessions
       (id, agent_group_id, logical_channel_id, thread_id,
        status, container_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.agent_group_id,
    'economics-course',
    session.thread_id,
    session.status,
    session.container_status,
    session.created_at,
  );
  const runtimeAdapter: LearningDomainAdapter = { ...adapter, course_plan_mode: 'runtime' };
  ensureLearningCourse('economics-course', 'telegram:1', runtimeAdapter, db);
  return { db, runtimeAdapter };
}

describe('learning handoff controls', () => {
  it('builds opaque manual controls and treats selection as navigation only', () => {
    const db = setup();
    const prepared = prepare(db);
    const buttons = prepared.inlineKeyboard.flat();
    expect(buttons.map((button) => button.text)).toEqual([
      '懂了，下一讲',
      '还没懂，换个讲法',
      '举个例子',
      '练一下',
      '连续讲解：关',
    ]);
    expect(buttons.every((button) => /^lhn:[A-Za-z0-9_-]{22}$/.test(button.callback_data))).toBe(true);

    const token = buttons[0].callback_data.slice(4);
    const accepted = consumeLearningHandoffAction({
      token,
      callbackQueryId: 'cb-continue',
      actorUserId: 'telegram:1',
      db,
    });
    expect(accepted.status).toBe('accepted');
    expect((db.prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(0);
    expect(
      consumeLearningHandoffAction({ token, callbackQueryId: 'cb-continue', actorUserId: 'telegram:1', db }).status,
    ).toBe('duplicate');
    db.close();
  });

  it('enables a three-segment budget, decrements once per delivered automatic handoff, and returns to manual', () => {
    const db = setup();
    const manual = prepare(db);
    const enableToken = manual.inlineKeyboard.flat().at(-1)!.callback_data.slice(4);
    expect(
      consumeLearningHandoffAction({
        token: enableToken,
        callbackQueryId: 'cb-enable',
        actorUserId: 'telegram:1',
        db,
      }).status,
    ).toBe('accepted');

    const first = prepare(db, 'out-auto-1', true);
    expect(first).toMatchObject({ continuationMode: 'bounded_auto', autoRemaining: 2, scheduleAuto: true });
    expect(first.inlineKeyboard.flat()[0].text).toBe('暂停连续讲解');
    const retry = prepare(db, 'out-auto-1', true);
    expect(retry.autoRemaining).toBe(2);

    const second = prepare(db, 'out-auto-2', true);
    expect(second).toMatchObject({ continuationMode: 'bounded_auto', autoRemaining: 1, scheduleAuto: true });
    const third = prepare(db, 'out-auto-3', true);
    expect(third).toMatchObject({ continuationMode: 'manual', autoRemaining: 0, scheduleAuto: false });
    expect(third.inlineKeyboard.flat().at(-1)?.text).toBe('连续讲解：关');
    db.close();
  });

  it('rejects callbacks after the frontier episode changes', () => {
    const db = setup();
    const prepared = prepare(db);
    const token = prepared.inlineKeyboard[0][0].callback_data.slice(4);
    db.prepare('UPDATE learning_frontiers SET episode_version = episode_version + 1').run();
    expect(
      consumeLearningHandoffAction({ token, callbackQueryId: 'cb-stale', actorUserId: 'telegram:1', db }).status,
    ).toBe('stale');
    db.close();
  });

  it('omits controls and pauses auto mode when an episode is not ready', () => {
    const db = setup();
    db.prepare(
      `UPDATE learning_frontiers
          SET episode_phase = 'awaiting_response', active_activity_id = 'la-active',
              continuation_mode = 'bounded_auto', auto_remaining = 2`,
    ).run();
    const result = prepareLearningHandoffIfEligible({
      session,
      adapter,
      messageOutId: 'out-not-ready',
      platformId: 'telegram:-100',
      channelType: 'telegram',
      threadId: 'telegram:-100:11',
      autoTriggered: true,
      db,
    });
    expect(result).toBeNull();
    expect(db.prepare('SELECT continuation_mode, auto_remaining FROM learning_frontiers').get()).toEqual({
      continuation_mode: 'manual',
      auto_remaining: 0,
    });
    db.close();
  });

  it('suppresses navigation before start and never resurrects controls invalidated by a plan revision', () => {
    const { db, runtimeAdapter } = setupRuntimeCourse();
    const args = {
      session,
      adapter: runtimeAdapter,
      messageOutId: 'out-runtime',
      platformId: 'telegram:-100',
      channelType: 'telegram',
      threadId: 'telegram:-100:11',
      autoTriggered: false,
      db,
    } as const;
    expect(prepareLearningHandoffIfEligible(args)).toBeNull();

    const mutate = (operationId: string, update: unknown) =>
      applyLearningCourseUpdate({
        courseKey: 'economics-course',
        learnerKey: 'telegram:1',
        adapter: runtimeAdapter,
        operationId,
        actorUserId: 'telegram:1',
        update,
        db,
      });
    mutate('draft', {
      action: 'save_draft',
      expected_course_version: 0,
      purpose: 'Understand inflation and real returns',
      outcomes: [{ id: 'real-return', description: 'Explain nominal versus real return.' }],
      main_path: [{ id: 'inflation', label: 'Inflation foundations' }],
    });
    mutate('request', { action: 'request_start', expected_course_version: 1 });
    expect(prepareLearningHandoffIfEligible(args)).toBeNull();
    mutate('start', { action: 'start', expected_course_version: 2 });

    expect(prepareLearningHandoffIfEligible(args)?.inlineKeyboard.flat()).toHaveLength(5);
    mutate('revise', {
      action: 'revise',
      expected_course_version: 3,
      main_path: [{ id: 'portfolio', label: 'Portfolio applications' }],
    });
    expect(prepareLearningHandoffIfEligible(args)).toBeNull();
    expect(db.prepare("SELECT status FROM learning_handoffs WHERE message_out_id = 'out-runtime'").get()).toEqual({
      status: 'stale',
    });
    db.close();
  });
});
