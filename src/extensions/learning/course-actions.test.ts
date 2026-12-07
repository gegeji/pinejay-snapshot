import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentNotifyMessage } from '../../shared/contracts/host-capabilities.js';
import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { migration001CreateInitialSchema } from '../../shared/db/migrations/001-initial.js';
import { migration014CreateLogicalChannels } from '../../shared/db/migrations/014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from '../../shared/db/migrations/070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from '../../shared/db/migrations/071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from '../../shared/db/migrations/072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from '../../shared/db/migrations/073-learning-course-lifecycle.js';
import type { Session } from '../../shared/types.js';

vi.mock('../../core/permissions/db/user-roles.js', () => ({
  isOwner: vi.fn((userId: string) => userId === 'telegram:1'),
  getOwners: vi.fn(() => [{ user_id: 'telegram:1', role: 'owner', agent_group_id: null }]),
}));

import { completeCourseWebAction, listCourseActions } from './course-actions.js';
import { courseBoardRoute } from './course-board-route.js';
import { courseEvents } from './course-events.js';
import { prepareLearningHandoff } from './handoff.js';
import { handleLearningHandoffTelegramCallback, handleLearningTelegramCallback } from './index.js';
import { learningHost } from './host-context.js';
import { ensureLearningFrontier, prepareLearningActivity } from './store.js';
import type { LearningDomainAdapter } from './types.js';

const GROUP = 'course-agent';

function adapterFor(learnerKey: string): LearningDomainAdapter {
  return {
    schema_version: 1,
    id: 'economics',
    adapter_version: '1',
    label: 'Economics',
    learner_key: learnerKey,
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
}

const session: Session = {
  id: 'sess-1',
  agent_group_id: GROUP,
  messaging_group_id: null,
  thread_id: 'telegram:-100:11',
  logical_channel_id: 'economics-course',
  status: 'active',
  container_status: 'stopped',
  last_active: null,
  created_at: '2026-07-27T00:00:00.000Z',
};

const route = { platformId: 'telegram:-100', channelType: 'telegram', threadId: 'telegram:-100:11' } as const;

const notify = vi.fn(async (_group: string, _session: string, message: AgentNotifyMessage) => ({
  messageId: message.id,
  created: true,
}));

const editReplyMarkup = vi.fn(async (..._args: unknown[]) => 'edited' as const);

function setup(learnerKey = 'owner') {
  const db = initTestDb();
  for (const migration of [
    migration001CreateInitialSchema,
    migration014CreateLogicalChannels,
    migration070CreateLearningRuntimeTables,
    migration071AddLearningEpisodeState,
    migration072AddLearningHandoffs,
    migration073CreateLearningCourses,
  ]) {
    migration.up(db);
  }
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    GROUP,
    'Course agent',
    'course-agent',
    session.created_at,
  );
  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'economics-course',
    'Economics course',
    'front',
    GROUP,
    session.created_at,
  );
  db.prepare(
    `INSERT INTO sessions
       (id, agent_group_id, logical_channel_id, thread_id, status, container_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(session.id, GROUP, 'economics-course', session.thread_id, 'active', 'stopped', session.created_at);
  const adapter = adapterFor(learnerKey);
  ensureLearningFrontier('economics-course', learnerKey, adapter, db);
  notify.mockClear();
  editReplyMarkup.mockClear();
  learningHost.set({
    agent: { notify, wake: vi.fn(), settlePendingMessages: vi.fn() },
    messages: { send: vi.fn(), editReplyMarkup },
    logicalChannels: { injectInbound: vi.fn() },
    query: { inboundTurn: vi.fn(), processingClaimIds: vi.fn() },
  } as never);
  return { db, adapter };
}

function handoffSetup(learnerKey = 'owner') {
  const { db, adapter } = setup(learnerKey);
  prepareLearningHandoff({ session, adapter, messageOutId: 'out-handoff', ...route, autoTriggered: false, db });
  const tokens = Object.fromEntries(
    (
      db.prepare('SELECT action_key, token FROM learning_handoff_actions').all() as Array<{
        action_key: string;
        token: string;
      }>
    ).map((row) => [row.action_key, row.token]),
  );
  return { db, tokens };
}

function activitySetup(responseKind: 'prediction' | 'text_reply' = 'prediction') {
  const { db, adapter } = setup();
  prepareLearningActivity({
    session,
    messageOutId: 'out-activity',
    ...route,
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
      title: 'Real return',
      prompt: 'Rate 3%, inflation 5%.',
      response_kind: responseKind,
      actions:
        responseKind === 'prediction'
          ? [
              { key: 'up', label: 'Up', value: 'up', evidence_key: 'real-return-prediction' },
              { key: 'down', label: 'Down', value: 'down', evidence_key: 'real-return-prediction' },
            ]
          : [],
    },
  });
  const tokens = Object.fromEntries(
    (
      db.prepare('SELECT action_key, token FROM learning_actions').all() as Array<{
        action_key: string;
        token: string;
      }>
    ).map((row) => [row.action_key, row.token]),
  );
  return { db, tokens };
}

function telegramTap(prefix: 'lhn' | 'lui', token: string, id = `cb-${token}`) {
  return {
    id,
    data: `${prefix}:${token}`,
    from: { id: 1 },
    message: { message_id: 99, message_thread_id: 11, chat: { id: -100, type: 'supergroup' } },
  };
}

function telegramDeps() {
  return {
    answerCallbackQuery: vi.fn(async () => ({})),
    editMessageReplyMarkup: vi.fn(async () => ({})),
    canAccess: () => ({ allowed: true as const, reason: 'owner' as const }),
  };
}

afterEach(() => closeDb());

describe('web learning actions', () => {
  it('lists the pending next-step controls and the empty state', () => {
    const { db, tokens } = handoffSetup();
    const listed = listCourseActions(GROUP, db);
    expect(listed.status).toBe(200);
    if (listed.status !== 200) return;
    expect(listed.body.canSelect).toBe(true);
    expect(listed.body.practice).toBeNull();
    expect(listed.body.handoff?.actions.map((action) => action.key)).toEqual([
      'continue',
      'reexplain',
      'example',
      'practice',
      'enable_auto',
    ]);
    expect(listed.body.handoff?.actions[0].token).toBe(tokens.continue);
  });

  it('lists a practice card with its options, or marks a text card', () => {
    const choice = activitySetup();
    const listed = listCourseActions(GROUP, choice.db);
    expect(listed.status === 200 && listed.body.practice?.options.map((option) => option.key)).toEqual(['up', 'down']);
    expect(listed.status === 200 && listed.body.practice?.expectsText).toBe(false);
    expect(listed.status === 200 && listed.body.handoff).toBeNull();
    closeDb();

    const text = activitySetup('text_reply');
    const textCard = listCourseActions(GROUP, text.db);
    expect(textCard.status === 200 && textCard.body.practice).toMatchObject({ options: [], expectsText: true });
  });

  it('answers 404 for an unknown course', () => {
    const { db } = handoffSetup();
    expect(listCourseActions('missing', db).status).toBe(404);
  });

  it('accepts a web selection, then answers the same Telegram press as a duplicate', async () => {
    const { db, tokens } = handoffSetup();
    const done = await completeCourseWebAction(GROUP, tokens.continue, db);
    expect(done).toMatchObject({ status: 200, body: { status: 'accepted', selectedLabel: '继续下一讲' } });
    expect(notify).toHaveBeenCalledTimes(1);
    const written = notify.mock.calls[0][2];
    expect(written.id).toBe(
      `ln-${(db.prepare('SELECT id FROM learning_handoffs').get() as { id: string }).id}-${tokens.continue}`,
    );
    expect(written.authenticatedActorUserId).toBe('telegram:1');
    expect(JSON.parse(written.content)).toMatchObject({ type: 'learning_navigation', action_key: 'continue' });

    const deps = telegramDeps();
    await handleLearningHandoffTelegramCallback(telegramTap('lhn', tokens.continue), deps);
    expect(deps.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: '这个操作已经处理过了。' }));
    expect(notify).toHaveBeenCalledTimes(1);

    const other = await completeCourseWebAction(GROUP, tokens.example, db);
    expect(other).toMatchObject({
      status: 409,
      body: { status: 'stale', selectedLabel: '继续下一讲', selectedVia: 'web' },
    });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('reports a Telegram selection to a later web click', async () => {
    const { db, tokens } = handoffSetup();
    const deps = telegramDeps();
    await handleLearningHandoffTelegramCallback(telegramTap('lhn', tokens.example), deps);
    expect(deps.editMessageReplyMarkup).toHaveBeenCalledWith(
      expect.objectContaining({
        reply_markup: { inline_keyboard: [[{ text: '已选：举个例子', disabled: {} }]] },
      }),
    );
    expect(notify).toHaveBeenCalledTimes(1);

    const same = await completeCourseWebAction(GROUP, tokens.example, db);
    expect(same).toMatchObject({
      status: 200,
      body: { status: 'duplicate', selectedLabel: '举个例子', selectedVia: 'telegram' },
    });
    const other = await completeCourseWebAction(GROUP, tokens.practice, db);
    expect(other).toMatchObject({ status: 409, body: { status: 'stale', selectedVia: 'telegram' } });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('refuses a stale handoff without waking the tutor', async () => {
    const { db, tokens } = handoffSetup();
    db.prepare('UPDATE learning_frontiers SET version = version + 1').run();
    const done = await completeCourseWebAction(GROUP, tokens.continue, db);
    expect(done).toMatchObject({ status: 409, body: { status: 'stale', selectedLabel: null, selectedVia: null } });
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not resolve a token through another course', async () => {
    const { db, tokens } = handoffSetup();
    const done = await completeCourseWebAction('another-course', tokens.continue, db);
    expect(done).toMatchObject({ status: 404, body: { status: 'unknown' } });
    expect(
      (
        db.prepare('SELECT status FROM learning_handoff_actions WHERE token = ?').get(tokens.continue) as {
          status: string;
        }
      ).status,
    ).toBe('pending');
  });

  it('keeps another learner course read-only', async () => {
    const { db, tokens } = handoffSetup('telegram:2');
    const listed = listCourseActions(GROUP, db);
    expect(listed.status === 200 && listed.body.canSelect).toBe(false);
    const done = await completeCourseWebAction(GROUP, tokens.continue, db);
    expect(done).toMatchObject({ status: 403, body: { error: 'course_read_only' } });
    expect(notify).not.toHaveBeenCalled();
    expect(
      (
        db.prepare("SELECT COUNT(*) AS n FROM learning_handoff_actions WHERE status = 'completed'").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
  });

  it('records the same evidence for a practice option from the web as from Telegram', async () => {
    const snapshot = (db: ReturnType<typeof getDb>) => ({
      evidence: db
        .prepare(
          'SELECT course_key, learner_key, activity_id, move, concept_id, evidence_key, response_json, actor_user_id, frontier_version FROM learning_evidence',
        )
        .all(),
      frontier: db.prepare('SELECT version, episode_phase, active_activity_id FROM learning_frontiers').all(),
      activity: db.prepare('SELECT status, selected_action_key, selected_response_json FROM learning_activities').all(),
    });

    const viaWeb = activitySetup();
    const done = await completeCourseWebAction(GROUP, viaWeb.tokens.down, viaWeb.db);
    expect(done).toMatchObject({ status: 200, body: { status: 'accepted', selectedLabel: 'Down' } });
    const webState = snapshot(viaWeb.db);
    const webMessage = notify.mock.calls[0][2];
    closeDb();

    const viaTelegram = activitySetup();
    await handleLearningTelegramCallback(telegramTap('lui', viaTelegram.tokens.down), telegramDeps());
    const telegramMessage = notify.mock.calls[0][2];

    expect(webState.evidence).toHaveLength(1);
    expect(webState).toEqual(snapshot(viaTelegram.db));
    const web = JSON.parse(webMessage.content);
    const telegram = JSON.parse(telegramMessage.content);
    expect(web).toMatchObject({ type: 'learning_response', sender: 'Learner via web button' });
    expect({ ...web, sender: '' }).toEqual({ ...telegram, sender: '' });
    expect(webMessage.id).toBe(`lr-la-1-${viaWeb.tokens.down}`);
    expect(telegramMessage.id).toBe(`lr-la-1-${viaTelegram.tokens.down}`);
  });
});

describe('course events for a selection', () => {
  it('signals the open course page for an accepted selection and for no repeat of it', async () => {
    const { db, tokens } = handoffSetup();
    const writes: string[] = [];
    courseEvents.subscribe(
      GROUP,
      Object.assign(new EventEmitter(), {
        writeHead: () => undefined,
        write: (chunk: string) => writes.push(chunk),
        end: () => undefined,
      }) as unknown as ServerResponse,
    );
    const signals = () => writes.filter((chunk) => chunk.startsWith('data: ')).length;

    await completeCourseWebAction(GROUP, tokens.continue, db);
    expect(signals()).toBe(1);
    await completeCourseWebAction(GROUP, tokens.continue, db);
    await completeCourseWebAction(GROUP, tokens.example, db);
    expect(signals()).toBe(1);
    courseEvents.closeAll();
  });
});

describe('keyboard receipt after a web selection', () => {
  const delivered = { channelType: 'telegram', platformId: 'telegram:-100', threadId: 'telegram:-100:11' };

  it('greys the handoff keyboard down to the selected item, as a Telegram press does', async () => {
    const { db, tokens } = handoffSetup();
    db.prepare("UPDATE learning_handoffs SET platform_message_id = 'telegram:-100:555'").run();

    await completeCourseWebAction(GROUP, tokens.example, db);

    expect(editReplyMarkup).toHaveBeenCalledTimes(1);
    expect(editReplyMarkup).toHaveBeenCalledWith(delivered, 'telegram:-100:555', {
      buttons: [[{ text: '已选：举个例子', disabled: true }]],
    });
  });

  it('greys every option of the practice card and marks the selected one', async () => {
    const { db, tokens } = activitySetup();
    db.prepare("UPDATE learning_activities SET platform_message_id = 'telegram:-100:556'").run();

    await completeCourseWebAction(GROUP, tokens.down, db);

    expect(editReplyMarkup).toHaveBeenCalledWith(delivered, 'telegram:-100:556', {
      buttons: [[{ text: 'Up', disabled: true }], [{ text: '已选：Down', disabled: true }]],
    });
  });

  it('removes the buttons when the channel refuses greyed ones', async () => {
    const { db, tokens } = handoffSetup();
    db.prepare("UPDATE learning_handoffs SET platform_message_id = 'telegram:-100:555'").run();
    editReplyMarkup.mockRejectedValueOnce(new Error('unsupported button field'));

    await completeCourseWebAction(GROUP, tokens.example, db);

    expect(editReplyMarkup).toHaveBeenCalledTimes(2);
    expect(editReplyMarkup).toHaveBeenLastCalledWith(delivered, 'telegram:-100:555', { buttons: [] });
  });

  it('removes the keyboard of a stale handoff', async () => {
    const { db, tokens } = handoffSetup();
    db.prepare("UPDATE learning_handoffs SET platform_message_id = 'telegram:-100:555'").run();
    db.prepare('UPDATE learning_frontiers SET version = version + 1').run();

    await completeCourseWebAction(GROUP, tokens.continue, db);

    expect(editReplyMarkup).toHaveBeenCalledWith(delivered, 'telegram:-100:555', { buttons: [] });
    expect(notify).not.toHaveBeenCalled();
  });

  it('edits once: a repeated press and an unknown token leave the message alone', async () => {
    const { db, tokens } = handoffSetup();
    db.prepare("UPDATE learning_handoffs SET platform_message_id = 'telegram:-100:555'").run();

    await completeCourseWebAction(GROUP, tokens.continue, db);
    await completeCourseWebAction(GROUP, tokens.continue, db);
    await completeCourseWebAction(GROUP, 'unknown-token', db);

    expect(editReplyMarkup).toHaveBeenCalledTimes(1);
  });

  it('does not edit when the controls were never delivered, and still completes the selection', async () => {
    const { db, tokens } = handoffSetup();
    const done = await completeCourseWebAction(GROUP, tokens.continue, db);
    expect(done.status).toBe(200);
    expect(editReplyMarkup).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not fail the selection when the platform refuses the edit', async () => {
    const { db, tokens } = handoffSetup();
    db.prepare("UPDATE learning_handoffs SET platform_message_id = 'telegram:-100:555'").run();
    editReplyMarkup.mockRejectedValueOnce(new Error('message is not modified'));

    const done = await completeCourseWebAction(GROUP, tokens.continue, db);

    expect(done).toMatchObject({ status: 200, body: { status: 'accepted' } });
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('course actions route', () => {
  function request(
    method: 'GET' | 'POST',
    pathname: string,
    context: Partial<BoardRouteContext> & Pick<BoardRouteContext, 'listener'>,
  ) {
    let status = 0;
    let body = '';
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (text: string) => {
        body = text;
      },
    } as unknown as ServerResponse;
    const full: BoardRouteContext = {
      actorId: 'tester',
      recordAudit: vi.fn(),
      loopbackToken: null,
      websiteSession: null,
      ...context,
    };
    return courseBoardRoute.handle(method, pathname, {} as never, res, full).then((handled) => ({
      handled,
      status,
      json: body ? JSON.parse(body) : null,
    }));
  }

  it('serves actions only for GET and a selection only for POST', () => {
    const base = `/api/runtime-board/courses/${GROUP}/actions`;
    expect(courseBoardRoute.matches?.('GET', base)).toBe(true);
    expect(courseBoardRoute.matches?.('POST', base)).toBe(false);
    expect(courseBoardRoute.matches?.('POST', `${base}/token`)).toBe(true);
    expect(courseBoardRoute.matches?.('GET', `${base}/token`)).toBe(false);
  });

  it('refuses a selection from a public machine credential or an anonymous caller', async () => {
    const { tokens } = handoffSetup();
    const path = `/api/runtime-board/courses/${GROUP}/actions/${tokens.continue}`;
    for (const websiteSession of [null, { username: 'bot', provider: 'token', humanSession: false }]) {
      const result = await request('POST', path, { listener: 'public', websiteSession });
      expect(result).toMatchObject({ status: 403, json: { error: 'website_login_required' } });
    }
    expect(notify).not.toHaveBeenCalled();
  });

  it('accepts a selection from a signed-in person on the public listener and the local listener', async () => {
    const { tokens } = handoffSetup();
    const person = { username: 'owner', provider: 'passkey', humanSession: true };
    const first = await request('POST', `/api/runtime-board/courses/${GROUP}/actions/${tokens.continue}`, {
      listener: 'public',
      websiteSession: person,
    });
    expect(first).toMatchObject({ status: 200, json: { status: 'accepted' } });
    const second = await request('POST', `/api/runtime-board/courses/${GROUP}/actions/${tokens.continue}`, {
      listener: 'local',
    });
    expect(second).toMatchObject({ status: 200, json: { status: 'duplicate' } });
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
