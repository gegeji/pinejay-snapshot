import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import type { Session } from '../../shared/types.js';
import { LearningPreconditionError } from './errors.js';
import {
  consumeLearningAction,
  ensureLearningFrontier,
  getActiveLearningActivity,
  prepareLearningActivity,
  prepareLearningFeedbackCompletion,
  prepareLearningStateCompletion,
  recordLearningEvidence,
  updateLearningState,
  validateLearningStateUpdate,
} from './store.js';
import type { LearningDomainAdapter } from './types.js';

const adapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'economics',
  adapter_version: '1',
  label: 'Economics',
  learner_key: 'telegram:1',
  learner_profile: {},
  anchor_goal: 'understand real returns',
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
  created_at: '2026-07-26T00:00:00.000Z',
};

function setup() {
  const db = new Database(':memory:');
  migration001CreateInitialSchema.up(db);
  migration070CreateLearningRuntimeTables.up(db);
  migration071AddLearningEpisodeState.up(db);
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
  const prepared = prepareLearningActivity({
    session,
    messageOutId: 'out-1',
    platformId: 'telegram:-100',
    channelType: 'telegram',
    threadId: 'telegram:-100:11',
    adapter,
    db,
    rawManifest: {
      schema: 'nanoclaw.learning-ui.v1',
      activity_id: 'la-1',
      frontier_version: 0,
      move: 'predict',
      goal_ids: ['O3-distinctions'],
      activity_reason: 'diagnostic',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      title: '购买力会怎样？',
      prompt: '利率 3%，通胀 5%。',
      response_kind: 'prediction',
      actions: [
        { key: 'up', label: '购买力上升', value: 'up', evidence_key: 'real-return-prediction' },
        { key: 'down', label: '购买力下降', value: 'down', evidence_key: 'real-return-prediction' },
      ],
    },
  });
  const token = prepared.inlineKeyboard[0][0].callback_data.slice(4);
  return { db, prepared, token };
}

describe('learning store', () => {
  it('uses opaque callback data well below Telegram limits and reuses it on retry', () => {
    const { db, prepared } = setup();
    expect(Buffer.byteLength(prepared.inlineKeyboard[0][0].callback_data, 'utf8')).toBeLessThan(64);
    expect(prepared.inlineKeyboard[0][0].callback_data).toMatch(/^lui:[A-Za-z0-9_-]{22}$/);

    const retry = prepareLearningActivity({
      session,
      messageOutId: 'out-1',
      platformId: 'telegram:-100',
      channelType: 'telegram',
      threadId: 'telegram:-100:11',
      adapter,
      db,
      rawManifest: {},
    });
    expect(retry.inlineKeyboard).toEqual(prepared.inlineKeyboard);
  });

  it('accepts one action, advances one version, and deduplicates a repeated callback', () => {
    const { db, token } = setup();
    const first = consumeLearningAction({ token, callbackQueryId: 'cb-1', actorUserId: 'telegram:1', db });
    expect(first.status).toBe('accepted');
    const second = consumeLearningAction({ token, callbackQueryId: 'cb-1', actorUserId: 'telegram:1', db });
    expect(second.status).toBe('duplicate');
    expect((db.prepare('SELECT version FROM learning_frontiers').get() as { version: number }).version).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(1);
  });

  it('makes an activity stale when its frontier version no longer matches', () => {
    const { db, token } = setup();
    db.prepare('UPDATE learning_frontiers SET version = 1').run();
    const result = consumeLearningAction({ token, callbackQueryId: 'cb-stale', actorUserId: 'telegram:1', db });
    expect(result.status).toBe('stale');
    expect((db.prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(0);
  });

  it('rejects a second unresolved activity for the same course', () => {
    const { db } = setup();
    expect(() =>
      prepareLearningActivity({
        session,
        messageOutId: 'out-2',
        platformId: 'telegram:-100',
        channelType: 'telegram',
        threadId: 'telegram:-100:11',
        adapter,
        db,
        rawManifest: {
          schema: 'nanoclaw.learning-ui.v1',
          activity_id: 'la-2',
          frontier_version: 0,
          move: 'compare',
          goal_ids: ['O3-distinctions'],
          activity_reason: 'diagnostic',
          continuation_policy: 'stop_after_feedback',
          target_concepts: ['real-return'],
          title: 'Another card',
          prompt: 'This must not become a second unresolved card.',
          response_kind: 'single_choice',
          actions: [{ key: 'one', label: 'One' }],
        },
      }),
    ).toThrow(/awaiting_response/);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM learning_activities WHERE status = 'pending'").get() as { n: number }).n,
    ).toBe(1);
  });

  it('links a text response to its activity and requires feedback before another card', () => {
    const { db } = setup();
    db.prepare(
      "UPDATE learning_activities SET manifest_json = json_set(manifest_json, '$.response_kind', 'text_reply')",
    ).run();
    db.prepare('DELETE FROM learning_actions').run();

    const afterEvidence = recordLearningEvidence({
      session,
      adapter,
      db,
      evidence: {
        activity_id: 'la-1',
        move: 'self_explain',
        concept_id: 'real-return',
        response: { explanation: 'Purchasing power depends on prices as well as the account balance.' },
      },
    });
    expect(afterEvidence.episode_phase).toBe('feedback_due');
    expect(db.prepare("SELECT status FROM learning_activities WHERE id = 'la-1'").get()).toEqual({
      status: 'completed',
    });
    expect(db.prepare("SELECT activity_id FROM learning_evidence WHERE activity_id = 'la-1'").get()).toEqual({
      activity_id: 'la-1',
    });
    expect(getActiveLearningActivity('economics-course', 'telegram:1', db)).toMatchObject({
      id: 'la-1',
      status: 'completed',
      continuation_policy: 'stop_after_feedback',
    });

    expect(() =>
      updateLearningState({
        session,
        adapter,
        db,
        update: {
          event: 'feedback_delivered',
          expected_episode_version: afterEvidence.episode_version,
          activity_id: 'la-1',
          delivery: { kind: 'feedback', summary: 'Must not bypass delivery.', goal_ids: [] },
        },
      }),
    ).toThrow(/host-confirmed outbound operation id/);

    const ready = updateLearningState({
      session,
      adapter,
      db,
      actorUserId: 'telegram:1',
      operationId: 'feedback-out-text',
      update: {
        event: 'feedback_delivered',
        expected_episode_version: afterEvidence.episode_version,
        activity_id: 'la-1',
        delivery: { kind: 'feedback', summary: 'Connected nominal return to purchasing power.', goal_ids: [] },
      },
    });
    expect(ready.episode_phase).toBe('ready');
    expect(ready.active_activity_id).toBeNull();
  });

  it('preflights feedback and recognizes only the same delivered outbound message as idempotent', () => {
    const { db, token } = setup();
    const response = consumeLearningAction({ token, callbackQueryId: 'cb-feedback', actorUserId: 'telegram:1', db });
    expect(response.status).toBe('accepted');
    if (response.status !== 'accepted') throw new Error('expected accepted response');
    const pending = prepareLearningFeedbackCompletion({
      session,
      adapter,
      db,
      messageOutId: 'feedback-out-1',
      rawFeedback: {
        activity_id: 'la-1',
        expected_episode_version: response.frontierVersion + 1,
        delivery: { kind: 'feedback', summary: 'Specific feedback.', goal_ids: [] },
      },
    });
    expect(pending.status).toBe('pending');
    if (pending.status !== 'pending') throw new Error('expected pending feedback');
    updateLearningState({
      session,
      adapter,
      db,
      update: pending.update,
      actorUserId: 'telegram:1',
      operationId: 'feedback-out-1',
    });
    expect(
      prepareLearningFeedbackCompletion({
        session,
        adapter,
        db,
        messageOutId: 'feedback-out-1',
        rawFeedback: {
          activity_id: 'la-1',
          delivery: { kind: 'feedback', summary: 'Specific feedback.', goal_ids: [] },
        },
      }),
    ).toEqual({ status: 'completed' });
    expect(() =>
      prepareLearningFeedbackCompletion({
        session,
        adapter,
        db,
        messageOutId: 'feedback-out-2',
        rawFeedback: { activity_id: 'la-1', delivery: { kind: 'feedback', summary: 'Duplicate.', goal_ids: [] } },
      }),
    ).toThrow(/different outbound message/);
  });

  it('preserves the main-path anchor across a learner detour', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare(
      "UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL, main_path_position = 'M1-money-time-risk'",
    ).run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };
    const detour = updateLearningState({
      session,
      adapter,
      db,
      update: {
        event: 'enter_detour',
        expected_episode_version: initial.episode_version,
        detour_question: 'Why can rising oil prices hurt airlines?',
        related_concepts: ['oil-shock', 'cost'],
      },
    });
    expect(detour.main_path_position).toBe('M1-money-time-risk');
    expect(detour.detour_stack).toHaveLength(1);
    const returned = updateLearningState({
      session,
      adapter,
      db,
      update: { event: 'return_to_main', expected_episode_version: detour.episode_version },
    });
    expect(returned.main_path_position).toBe('M1-money-time-risk');
    expect(returned.detour_stack).toEqual([]);
  });

  it('ends every active detour when the curriculum explicitly advances', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare(
      `UPDATE learning_frontiers
          SET episode_phase = 'ready', active_activity_id = NULL,
              main_path_position = 'reading_compass',
              detour_stack_json = ?`,
    ).run(
      JSON.stringify([
        {
          id: 'detour-1',
          question: 'How can archaeologists identify worked stone?',
          return_anchor: 'reading_compass',
          related_concepts: ['archaeology'],
          entered_at: '2026-07-30T00:00:00.000Z',
        },
        {
          id: 'detour-2',
          question: 'What counts as evidence of cooperation?',
          return_anchor: 'reading_compass',
          related_concepts: ['evidence'],
          entered_at: '2026-07-31T00:00:00.000Z',
        },
      ]),
    );
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };

    const advanced = updateLearningState({
      session,
      adapter,
      db,
      update: {
        event: 'advance_main_path',
        expected_episode_version: initial.episode_version,
        main_path_position: 'emergence_of_communities',
        focus_outcomes: ['historical_analysis'],
      },
    });

    expect(advanced.main_path_position).toBe('emergence_of_communities');
    expect(advanced.focus_outcomes).toEqual(['historical_analysis']);
    expect(advanced.detour_stack).toEqual([]);
  });

  it('rejects a return event that silently tries to select a different module', () => {
    expect(() =>
      validateLearningStateUpdate({
        event: 'return_to_main',
        expected_episode_version: 3,
        main_path_position: 'emergence_of_communities',
      }),
    ).toThrow(/restores the saved detour anchor/);
  });

  it('normalizes legacy teaching delivery goals from focus outcomes', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare("UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL").run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };

    const updated = updateLearningState({
      session,
      adapter,
      db,
      update: {
        event: 'teaching_delivered',
        expected_episode_version: initial.episode_version,
        focus_outcomes: ['O2-causal', 'O7-transfer'],
        delivery: { kind: 'teaching', summary: 'Explained the time value of money.' } as never,
      },
    });

    expect(updated.last_delivery).toMatchObject({
      kind: 'teaching',
      goal_ids: ['O2-causal', 'O7-transfer'],
    });
  });

  it('rejects a delivery summary carrying an internal message number or path code, and lets ordinary wording through', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare("UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL").run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };
    for (const summary of [
      'message206继续m4，先复习',
      ' Message_7 again',
      '<system>x</system>',
      '先讲配色。回应message49，补充',
      '讲解了对比，继续m4的内容',
      'message 206 follow-up',
      'Message-206: recap',
      'message２０６继续ｍ４，先复习',
    ]) {
      expect(() =>
        updateLearningState({
          session,
          adapter,
          db,
          update: {
            event: 'teaching_delivered',
            expected_episode_version: initial.episode_version,
            focus_outcomes: ['O2-causal'],
            delivery: { kind: 'teaching', summary } as never,
          },
        }),
      ).toThrow(/student-readable summary/);
    }
    expect(() =>
      updateLearningState({
        session,
        adapter,
        db,
        update: {
          event: 'teaching_delivered',
          expected_episode_version: initial.episode_version,
          focus_outcomes: ['O2-causal'],
          delivery: { kind: 'teaching', summary: 'Explained message passing; showed the message 3 times' } as never,
        },
      }),
    ).not.toThrow();
  });

  it('preflights a visible learning turn and commits the operation id only once', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare("UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL").run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };
    const rawUpdate = {
      event: 'teaching_delivered',
      expected_episode_version: initial.episode_version,
      delivery: { kind: 'teaching', summary: 'Atomic lesson.', goal_ids: ['goal-1'] },
    } as const;
    const prepared = prepareLearningStateCompletion({
      session,
      adapter,
      db,
      messageOutId: 'learning-turn-1',
      rawUpdate,
    });
    expect(prepared.status).toBe('pending');
    if (prepared.status !== 'pending') throw new Error('expected pending learning turn');
    const committed = updateLearningState({
      session,
      adapter,
      db,
      update: prepared.update,
      actorUserId: 'telegram:1',
      operationId: 'learning-turn-1',
    });
    expect(
      prepareLearningStateCompletion({
        session,
        adapter,
        db,
        messageOutId: 'learning-turn-1',
        rawUpdate,
      }),
    ).toEqual({ status: 'completed', update: prepared.update });
    expect(
      updateLearningState({
        session,
        adapter,
        db,
        update: prepared.update,
        actorUserId: 'telegram:1',
        operationId: 'learning-turn-1',
      }).episode_version,
    ).toBe(committed.episode_version);
  });

  it('rejects teaching when neither delivery nor focus outcomes identify a goal', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare("UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL").run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };

    expect(() =>
      updateLearningState({
        session,
        adapter,
        db,
        update: {
          event: 'teaching_delivered',
          expected_episode_version: initial.episode_version,
          delivery: { kind: 'teaching', summary: 'Explained the time value of money.' } as never,
        },
      }),
    ).toThrow(/goal_ids/);
  });

  it('rejects oversized evidence and unknown frontier fields at the host boundary', () => {
    const { db } = setup();
    expect(() =>
      recordLearningEvidence({
        session,
        adapter,
        db,
        evidence: {
          move: 'reflect',
          response: 'x'.repeat(5000),
          frontier_patch: { unexpected: true } as never,
        },
      }),
    ).toThrow();
    expect((db.prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(0);

    expect(() =>
      recordLearningEvidence({
        session,
        adapter,
        db,
        evidence: {
          move: 'reflect',
          response: { note: 'must not navigate through evidence' },
          frontier_patch: { main_path_position: 'M7-transfer' } as never,
        },
      }),
    ).toThrow(/unknown frontier patch field: main_path_position/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(0);
  });

  it('commits teaching_delivered despite a stale advisory episode_version when the phase precondition holds', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare("UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL").run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };
    const staleDeclaredVersion = initial.episode_version + 41;

    const updated = updateLearningState({
      session,
      adapter,
      db,
      update: {
        event: 'teaching_delivered',
        expected_episode_version: staleDeclaredVersion,
        delivery: { kind: 'teaching', summary: 'Explained compounding.', goal_ids: ['O3-distinctions'] },
      },
    });

    expect(updated.episode_phase).toBe('ready');
    expect(updated.episode_version).toBe(initial.episode_version + 1);
    const transition = db
      .prepare(
        `SELECT metadata_json FROM learning_state_transitions
          WHERE event = 'teaching_delivered' ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as { metadata_json: string };
    expect(JSON.parse(transition.metadata_json)).toMatchObject({
      advisory_episode_version: { declared: staleDeclaredVersion, live: initial.episode_version },
    });
  });

  it('rejects advance_main_path when the declared origin no longer matches the live position', () => {
    const { db } = setup();
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare(
      "UPDATE learning_frontiers SET episode_phase = 'ready', active_activity_id = NULL, main_path_position = 'M2-current'",
    ).run();
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };

    let caught: unknown;
    try {
      updateLearningState({
        session,
        adapter,
        db,
        update: {
          event: 'advance_main_path',
          expected_episode_version: initial.episode_version,
          from_position: 'M1-stale-belief',
          main_path_position: 'M3-next',
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LearningPreconditionError);
    const typed = caught as LearningPreconditionError;
    expect(typed.reason).toBe('learning-advance-origin-stale');
    expect(typed.observed).toBe('M2-current');
    expect(typed.required).toBe('M1-stale-belief');
    expect(
      (db.prepare('SELECT main_path_position FROM learning_frontiers').get() as { main_path_position: string })
        .main_path_position,
    ).toBe('M2-current');
  });

  it('rejects return_to_main when the saved detour anchor is no longer a declared main-path entry', () => {
    const { db } = setup();
    const courseAdapter: LearningDomainAdapter = {
      ...adapter,
      course_design: {
        outcomes: [{ id: 'O3-distinctions', description: 'Distinguish nominal from real returns' }],
        main_path: [{ id: 'M1-current', label: 'Current module' }],
        navigation_rules: [],
        assessment_rules: [],
      },
    };
    db.prepare("UPDATE learning_activities SET status = 'stale'").run();
    db.prepare("UPDATE learning_actions SET status = 'stale'").run();
    db.prepare(
      `UPDATE learning_frontiers
          SET episode_phase = 'ready', active_activity_id = NULL,
              main_path_position = 'M1-current',
              detour_stack_json = ?`,
    ).run(
      JSON.stringify([
        {
          id: 'detour-1',
          question: 'Why did the old module disappear?',
          return_anchor: 'M0-retired-by-revision',
          related_concepts: [],
          entered_at: '2026-08-01T00:00:00.000Z',
        },
      ]),
    );
    const initial = db.prepare('SELECT episode_version FROM learning_frontiers').get() as { episode_version: number };

    let caught: unknown;
    try {
      updateLearningState({
        session,
        adapter: courseAdapter,
        db,
        update: { event: 'return_to_main', expected_episode_version: initial.episode_version },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LearningPreconditionError);
    const typed = caught as LearningPreconditionError;
    expect(typed.reason).toBe('learning-return-anchor-retired');
    expect(typed.observed).toBe('M0-retired-by-revision');
    expect(
      (db.prepare('SELECT main_path_position FROM learning_frontiers').get() as { main_path_position: string })
        .main_path_position,
    ).toBe('M1-current');
  });
});
