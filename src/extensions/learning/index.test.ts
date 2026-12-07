import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration014CreateLogicalChannels } from '../../shared/db/migrations/014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from '../../shared/db/migrations/072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from '../../shared/db/migrations/073-learning-course-lifecycle.js';

vi.mock('../../core/permissions/db/user-roles.js', () => ({
  isOwner: vi.fn((userId: string) => userId === 'telegram:1'),
}));

import {
  LEARNING_COMPOSING_NOTICE,
  assertLearningActor,
  dispatchLearningCommand,
  handleLearningHandoffTelegramCallback,
  handleLearningTelegramCallback,
  isSupersededTurn,
  learningActorMatches,
  learningActorOf,
  noteCancelledLearningDelivery,
  notifyLearnerLectureInProgress,
} from './index.js';
import { courseEvents } from './course-events.js';
import { inboundTurnOf } from '../../shared/extension-host/session-queries.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import type { AgentNotifyMessage } from '../../shared/contracts/host-capabilities.js';
import { getLearningCourse } from './course.js';
import type { LearningActionContext } from './store.js';
import type { LearningHandoffActionContext } from './handoff.js';
import type { LearningDomainAdapter } from './types.js';

const context: LearningActionContext = {
  action: {
    token: 'token',
    activity_id: 'la-1',
    action_key: 'down',
    label: '购买力下降',
    selected_label: '你选择了购买力下降',
    value_json: '"down"',
    evidence_key: 'real-return',
    status: 'pending',
    callback_query_id: null,
    consumed_by: null,
    consumed_at: null,
  },
  activity: {
    id: 'la-1',
    course_key: 'economics',
    learner_key: 'telegram:1',
    agent_group_id: 'econ-agent',
    session_id: 'sess-1',
    message_out_id: 'out-1',
    platform_id: 'telegram:-100',
    channel_type: 'telegram',
    thread_id: 'telegram:-100:11',
    move: 'predict',
    target_concepts_json: '["real-return"]',
    manifest_json: '{}',
    frontier_version: 0,
    goal_ids_json: '["O3-distinctions"]',
    activity_reason: 'diagnostic',
    continuation_policy: 'stop_after_feedback',
    status: 'pending',
    selected_action_key: null,
    selected_response_json: null,
    platform_message_id: '-100:99',
    created_at: '2026-07-26T00:00:00.000Z',
    completed_at: null,
  },
};

const callback = {
  id: 'cb-1',
  data: 'lui:token',
  from: { id: 1 },
  message: {
    message_id: 99,
    message_thread_id: 11,
    chat: { id: -100, type: 'supergroup' },
  },
};

const activeSession = {
  id: 'sess-1',
  agent_group_id: 'econ-agent',
  messaging_group_id: null,
  thread_id: 'telegram:-100:11',
  logical_channel_id: 'economics',
  status: 'active' as const,
  container_status: 'stopped' as const,
  last_active: null,
  created_at: '2026-07-26T00:00:00.000Z',
};

const handoffContext: LearningHandoffActionContext = {
  action: {
    token: 'handoff-token',
    handoff_id: 'lh-1',
    action_key: 'continue',
    label: '懂了，下一讲',
    selected_label: '继续下一讲',
    status: 'pending',
    callback_query_id: null,
    consumed_by: null,
    consumed_at: null,
  },
  handoff: {
    id: 'lh-1',
    course_key: 'economics',
    learner_key: 'telegram:1',
    agent_group_id: 'econ-agent',
    session_id: 'sess-1',
    message_out_id: 'out-handoff',
    platform_id: 'telegram:-100',
    channel_type: 'telegram',
    thread_id: 'telegram:-100:11',
    frontier_version: 0,
    episode_version: 0,
    continuation_mode: 'manual',
    auto_remaining: 0,
    auto_triggered: 0,
    status: 'pending',
    selected_action_key: null,
    platform_message_id: '-100:100',
    created_at: '2026-07-27T00:00:00.000Z',
    completed_at: null,
  },
};

describe('learning handoff Telegram callback', () => {
  it('turns the next-lesson button into authenticated navigation rather than evidence', async () => {
    const answer = vi.fn(async () => ({}));
    const edit = vi.fn(async () => ({}));
    const write = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    await handleLearningHandoffTelegramCallback(
      { ...callback, data: 'lhn:handoff-token', message: { ...callback.message, message_id: 100 } },
      {
        answerCallbackQuery: answer,
        editMessageReplyMarkup: edit,
        getActionContext: () => handoffContext,
        consumeAction: () => ({ status: 'accepted', context: handoffContext }),
        canAccess: () => ({ allowed: true, reason: 'owner' }),
        resolveSession: () => activeSession,
        notify: write,
        cancelAuto: vi.fn(),
      },
    );

    expect(write).toHaveBeenCalledTimes(1);
    const written = write.mock.calls[0][2] as AgentNotifyMessage;
    const content = JSON.parse(written.content);
    expect(written.id).toBe('ln-lh-1-handoff-token');
    expect(written.authenticatedActorUserId).toBe('telegram:1');
    expect(content).toMatchObject({
      type: 'learning_navigation',
      handoff_id: 'lh-1',
      action_key: 'continue',
      auto_advance: false,
    });
    expect(content.text).toContain('not evidence of mastery');
    expect(content.text).toContain('Do not send an activity');
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: 100,
        reply_markup: { inline_keyboard: [[{ text: '已选：继续下一讲', disabled: {} }]] },
      }),
    );
  });

  it('enables bounded auto mode on the explicit toggle', async () => {
    const autoContext: LearningHandoffActionContext = {
      ...handoffContext,
      action: { ...handoffContext.action, action_key: 'enable_auto', label: '连续讲解：关' },
    };
    const write = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    await handleLearningHandoffTelegramCallback(
      { ...callback, data: 'lhn:handoff-token', message: { ...callback.message, message_id: 100 } },
      {
        answerCallbackQuery: vi.fn(async () => ({})),
        editMessageReplyMarkup: vi.fn(async () => ({})),
        getActionContext: () => autoContext,
        consumeAction: () => ({ status: 'accepted', context: autoContext }),
        canAccess: () => ({ allowed: true, reason: 'owner' }),
        resolveSession: () => activeSession,
        notify: write,
      },
    );
    expect(JSON.parse((write.mock.calls[0][2] as AgentNotifyMessage).content)).toMatchObject({ auto_advance: true });
  });
});

describe('learning Telegram callback', () => {
  it('acknowledges, writes one response, and wakes after an accepted action', async () => {
    const answer = vi.fn(async () => ({}));
    const edit = vi.fn(async () => ({}));
    const write = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    await handleLearningTelegramCallback(callback, {
      answerCallbackQuery: answer,
      editMessageReplyMarkup: edit,
      getActionContext: () => context,
      consumeAction: () => ({ status: 'accepted', context, frontierVersion: 1 }),
      canAccess: () => ({ allowed: true, reason: 'owner' }),
      resolveSession: () => activeSession,
      notify: write,
    });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    const written = write.mock.calls[0][2] as AgentNotifyMessage;
    expect(written.kind).toBe('chat');
    expect(written.id).toBe('lr-la-1-token');
    expect((write.mock.calls[0] as unknown[])[3]).toBeUndefined();
    expect(written.authenticatedActorUserId).toBe('telegram:1');
    expect(JSON.parse(written.content)).toMatchObject({
      type: 'learning_response',
      sender: 'Learner via Telegram button',
      senderId: 'telegram:1',
      activity_id: 'la-1',
      action_key: 'down',
    });
    expect(JSON.parse(written.content).text).toContain('Never send another activity in this turn');
    expect(JSON.parse(written.content).text).toContain('update_learning_state');
    expect(JSON.parse(written.content).text).toContain('feedback_text');
  });

  it('answers a duplicate callback without writing or waking', async () => {
    const answer = vi.fn(async () => ({}));
    const write = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    await handleLearningTelegramCallback(callback, {
      answerCallbackQuery: answer,
      editMessageReplyMarkup: vi.fn(async () => ({})),
      getActionContext: () => context,
      consumeAction: () => ({ status: 'duplicate', context }),
      canAccess: () => ({ allowed: true, reason: 'owner' }),
      notify: write,
    });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('已经记录') }));
    expect(write).not.toHaveBeenCalled();
  });

  it('removes a stale card keyboard without writing or waking', async () => {
    const answer = vi.fn(async () => ({}));
    const edit = vi.fn(async () => ({}));
    const write = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    await handleLearningTelegramCallback(callback, {
      answerCallbackQuery: answer,
      editMessageReplyMarkup: edit,
      getActionContext: () => context,
      consumeAction: () => ({ status: 'stale', context }),
      canAccess: () => ({ allowed: true, reason: 'owner' }),
      notify: write,
    });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('状态已经更新') }));
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({ message_id: 99, reply_markup: { inline_keyboard: [] } }),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a callback from another topic before consuming it', async () => {
    const consume = vi.fn(() => ({ status: 'unknown' as const }));
    const answer = vi.fn(async () => ({}));
    await handleLearningTelegramCallback(
      { ...callback, message: { ...callback.message, message_thread_id: 12 } },
      {
        answerCallbackQuery: answer,
        editMessageReplyMarkup: vi.fn(async () => ({})),
        getActionContext: () => context,
        consumeAction: consume,
        canAccess: () => ({ allowed: true, reason: 'owner' }),
      },
    );
    expect(consume).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ show_alert: true }));
  });
});

describe('learning course command dispatch', () => {
  it('persists planning, waits for confirmation, and emits one deterministic active-course wake on start', async () => {
    const db = initTestDb();
    migration001CreateInitialSchema.up(db);
    migration014CreateLogicalChannels.up(db);
    migration070CreateLearningRuntimeTables.up(db);
    migration071AddLearningEpisodeState.up(db);
    migration072AddLearningHandoffs.up(db);
    migration073CreateLearningCourses.up(db);
    db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
      'course-agent',
      'Course agent',
      'course-agent',
      '2026-07-28T00:00:00.000Z',
    );
    db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'course-runtime',
      'Course runtime',
      'front',
      'course-agent',
      '2026-07-28T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO sessions
         (id, agent_group_id, logical_channel_id, thread_id,
          status, container_status, created_at)
       VALUES (?, ?, ?, ?, 'active', 'stopped', ?)`,
    ).run('course-session', 'course-agent', 'course-runtime', 'telegram:-100:11', '2026-07-28T00:00:00.000Z');

    const runtimeAdapter: LearningDomainAdapter = {
      schema_version: 1,
      id: 'course-runtime',
      adapter_version: 'runtime-v1',
      label: 'Course runtime',
      course_plan_mode: 'runtime',
      learner_key: 'owner',
      learner_profile: {},
      anchor_goal: 'Pending purpose',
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
    const write = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    const deps = { loadAdapter: () => runtimeAdapter, notify: write };
    const route = {
      platformId: 'telegram:-100',
      channelType: 'telegram',
      threadId: 'telegram:-100:11',
    };

    const pageWrites: string[] = [];
    courseEvents.subscribe(
      'course-agent',
      Object.assign(new EventEmitter(), {
        writeHead: () => undefined,
        write: (chunk: string) => pageWrites.push(chunk),
        end: () => undefined,
      }) as unknown as ServerResponse,
    );

    try {
      await dispatchLearningCommand(
        {
          type: 'update_learning_course',
          update: {
            action: 'save_draft',
            expected_course_version: 0,
            purpose: 'Understand vector index design trade-offs',
            outcomes: [{ id: 'compare-indexes', description: 'Compare graph and partition-based indexes.' }],
            main_path: [{ id: 'foundations', label: 'Index foundations' }],
            learning_preferences: ['Use ANNS examples'],
          },
        },
        'course-session',
        'telegram:1',
        { operationId: 'out-draft', ...route },
        deps,
      );
      await dispatchLearningCommand(
        {
          type: 'update_learning_course',
          update: { action: 'request_start', expected_course_version: 1 },
        },
        'course-session',
        'telegram:1',
        { operationId: 'out-request-start', ...route },
        deps,
      );
      expect(getLearningCourse('course-runtime', 'owner')).toMatchObject({
        status: 'awaiting_start_confirmation',
        version: 2,
      });
      expect(write).not.toHaveBeenCalled();

      const start = {
        type: 'update_learning_course',
        update: { action: 'start', expected_course_version: 2 },
      };
      await dispatchLearningCommand(
        start,
        'course-session',
        'telegram:1',
        { operationId: 'out-start', ...route },
        deps,
      );
      await dispatchLearningCommand(
        start,
        'course-session',
        'telegram:1',
        { operationId: 'out-start', ...route },
        deps,
      );

      expect(pageWrites.filter((chunk) => chunk.startsWith('data: ')).length).toBeGreaterThanOrEqual(2);
      expect(getLearningCourse('course-runtime', 'owner')).toMatchObject({ status: 'active', version: 3 });
      expect(write).toHaveBeenCalledTimes(2);
      expect(write.mock.calls.map((call) => (call[2] as AgentNotifyMessage).id)).toEqual([
        'learning-course-start:out-start',
        'learning-course-start:out-start',
      ]);
      const written = write.mock.calls[0][2] as AgentNotifyMessage;
      expect(written).toMatchObject({
        kind: 'chat',
        route: { platformId: 'telegram:-100', channelType: 'telegram', threadId: 'telegram:-100:11' },
        authenticatedActorUserId: 'telegram:1',
      });
      expect(JSON.parse(written.content)).toMatchObject({
        type: 'learning_course_start',
        course_key: 'course-runtime',
        course_version: 3,
      });
      expect(
        (
          getDb().prepare("SELECT COUNT(*) AS count FROM learning_course_revisions WHERE action = 'start'").get() as {
            count: number;
          }
        ).count,
      ).toBe(1);
    } finally {
      courseEvents.closeAll();
      closeDb();
    }
  });
});

describe('learning actor binding', () => {
  function authorityDb(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE messages_in (
        id TEXT PRIMARY KEY, kind TEXT, status TEXT, content TEXT NOT NULL,
        platform_id TEXT, channel_type TEXT, thread_id TEXT
      );
      CREATE TABLE learning_turn_authority (
        inbound_message_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL,
        actor_user_id TEXT NOT NULL
      );
    `);
    return db;
  }
  const insert = (db: Database.Database, id: string, content: object) =>
    db
      .prepare("INSERT INTO messages_in (id, kind, status, content) VALUES (?, 'chat', 'pending', ?)")
      .run(id, JSON.stringify(content));
  const authorize = (db: Database.Database, id: string, seq: number, actor: string) =>
    db
      .prepare(
        'INSERT OR REPLACE INTO learning_turn_authority (inbound_message_id, inbound_seq, actor_user_id) VALUES (?, ?, ?)',
      )
      .run(id, seq, actor);

  it('resolves actors only from the authenticated inbound envelope shapes', () => {
    const db = authorityDb();
    insert(db, 'telegram-message', { sender: { user_id: 'telegram:1' }, senderId: 'spoofed' });
    insert(db, 'callback-message', { type: 'learning_response', senderId: 'telegram:2' });
    insert(db, 'untrusted-message', { learner_id: 'telegram:1' });

    authorize(db, 'telegram-message', 2, 'telegram:1');
    expect(learningActorOf(inboundTurnOf(db, 'telegram-message'))).toBe('telegram:1');

    authorize(db, 'callback-message', 4, 'telegram:2');
    expect(learningActorOf(inboundTurnOf(db, 'telegram-message'))).toBe('telegram:1');
    expect(learningActorOf(inboundTurnOf(db, 'callback-message'))).toBe('telegram:2');

    authorize(db, 'untrusted-message', 6, 'telegram:1');
    expect(learningActorOf(inboundTurnOf(db, 'untrusted-message'))).toBeNull();
    expect(learningActorOf(inboundTurnOf(db, 'missing'))).toBeNull();
    db.close();
  });

  it('requires the configured learner, including a real owner role for owner-scoped courses', () => {
    expect(learningActorMatches('telegram:1', 'telegram:1')).toBe(true);
    expect(learningActorMatches('telegram:1', 'telegram:2')).toBe(false);
    expect(learningActorMatches('owner', 'telegram:1')).toBe(true);
    expect(learningActorMatches('owner', 'telegram:2')).toBe(false);
    expect(() => assertLearningActor({ learner_key: 'telegram:1' }, 'telegram:2')).toThrow(/not authorized/);
  });

  it('reports an anchor superseded only when a newer authorized turn exists, without revoking its authority', () => {
    const db = authorityDb();
    insert(db, 'first', { sender: { user_id: 'telegram:1' } });
    insert(db, 'second', { sender: { user_id: 'telegram:1' } });
    insert(db, 'never-authorized', { sender: { user_id: 'telegram:1' } });
    authorize(db, 'first', 2, 'telegram:1');
    authorize(db, 'second', 4, 'telegram:1');

    expect(isSupersededTurn(inboundTurnOf(db, 'first'))).toBe(true);
    expect(isSupersededTurn(inboundTurnOf(db, 'second'))).toBe(false);
    expect(isSupersededTurn(inboundTurnOf(db, 'never-authorized'))).toBe(true);
    expect(isSupersededTurn(null)).toBe(true);
    expect(learningActorOf(inboundTurnOf(db, 'first'))).toBe('telegram:1');
    db.close();
  });
});

describe('cancelled learning delivery notice', () => {
  const session = { id: 'sess-1', agent_group_id: 'course_x' } as Session;
  const msg = {
    id: 'lt-1',
    platform_id: 'telegram:-100',
    channel_type: 'telegram',
    thread_id: 'telegram:-100:7',
  };

  it('tells the tutor the lecture never reached the learner, as context that cannot wake it', async () => {
    const notify = vi.fn(async (_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    await noteCancelledLearningDelivery(session, msg, 'learning_turn', 'stale episode version', { notify });

    expect(notify).toHaveBeenCalledTimes(1);
    const [groupId, sessionId, row, options] = notify.mock.calls[0] as unknown as [
      string,
      string,
      AgentNotifyMessage,
      { trigger?: boolean },
    ];
    expect(groupId).toBe('course_x');
    expect(sessionId).toBe('sess-1');
    expect(options).toEqual({ trigger: false });
    expect(row.id).toBe('learning-delivery-cancelled:lt-1');
    const content = JSON.parse(row.content);
    expect(content.type).toBe('learning_delivery_cancelled');
    expect(content.operation_id).toBe('lt-1');
    expect(content.reason).toBe('stale episode version');
    expect(content.text).toContain('stale episode version');
  });
});

describe('composing notice for a waiting learner', () => {
  const session = { id: 'sess-compose', agent_group_id: 'course_x' } as Session;
  const agentGroup = { id: 'course_x' } as AgentGroup;
  const route = { platformId: 'telegram:-100', channelType: 'telegram', threadId: 'telegram:-100:7' };

  function deps(claims: string[]) {
    const send = vi.fn((_group: string, _session: string, message: { id: string }) => ({
      messageId: message.id,
      created: true,
    }));
    return { send, opts: { loadAdapter: () => ({ id: 'adapter' }) as never, claimIds: () => claims, send } };
  }

  it('answers once per composing turn, not once per nudge', () => {
    const { send, opts } = deps(['turn-a']);

    expect(notifyLearnerLectureInProgress(session, agentGroup, route, 'msg-1', opts)).toBe(true);
    expect(notifyLearnerLectureInProgress(session, agentGroup, route, 'msg-2', opts)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][2] as unknown as { content: string; inReplyTo: string };
    expect(JSON.parse(sent.content).text).toBe(LEARNING_COMPOSING_NOTICE);
    expect(sent.inReplyTo).toBe('msg-1');
  });

  it('stays silent when the container is idle', () => {
    const idle = deps([]);
    expect(notifyLearnerLectureInProgress(session, agentGroup, route, 'msg-1', idle.opts)).toBe(false);
    expect(idle.send).not.toHaveBeenCalled();
  });

  it('says nothing for a group with no learning runtime', () => {
    const { send, opts } = deps(['turn-c']);
    expect(
      notifyLearnerLectureInProgress(session, agentGroup, route, 'msg-1', { ...opts, loadAdapter: () => null }),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
