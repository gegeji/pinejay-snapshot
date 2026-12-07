import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-request-wake-test-${process.pid}` };
});
const mocks = vi.hoisted(() => ({ wakeContainer: vi.fn(async () => true) }));
vi.mock('./container-runner.js', async () => {
  const actual = await vi.importActual<typeof import('./container-runner.js')>('./container-runner.js');
  return { ...actual, wakeContainer: mocks.wakeContainer };
});
vi.mock('../permissions/db/user-roles.js', async () => {
  const actual = await vi.importActual<typeof import('../permissions/db/user-roles.js')>(
    '../permissions/db/user-roles.js',
  );
  return { ...actual, isOwner: (userId: string) => userId === 'telegram:1' };
});

import { closeDb, getDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { getSession } from '../../shared/db/sessions.js';
import { defineHostExtension, type HostExtension } from '../../shared/contracts/host-extension.js';
import type { BeforeWakeContext, WakeObservation } from '../../shared/contracts/host-hooks.js';
import { composeHostExtensions } from '../extension-runtime/compose.js';
import { createHostCapabilities, sessionWake } from '../../shared/extension-host/host-capabilities.js';
import { installHostHooks } from '../extension-runtime/hooks/host-hooks.js';
import { handleLearningHandoffTelegramCallback } from '../../extensions/learning/index.js';
import type { LearningHandoffActionContext } from '../../extensions/learning/handoff.js';
import { openInboundDb, writeSessionMessage } from '../session/session-manager.js';
import { _testOnly_resetWakeHooks, requestWake } from './request-wake.js';
import { writeSystemChat } from '../../shared/host-ops/system-chat.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = `/tmp/nanoclaw-request-wake-test-${process.pid}`;
const GROUP = 'wake_group';

interface Seen {
  contexts: BeforeWakeContext[];
  observations: WakeObservation[];
  events: unknown[];
}

function installHooks(extensions: HostExtension[]): Seen {
  const seen: Seen = { contexts: [], observations: [], events: [] };
  const runtime = composeHostExtensions(extensions, { recordEvent: (event) => (seen.events.push(event), 'event') });
  installHostHooks((event) => (seen.events.push(event), 'event'), runtime);
  return seen;
}

function recordingExtensions(seen: () => Seen): HostExtension[] {
  return [
    defineHostExtension({
      id: 'first',
      setup(api) {
        api.on('before_wake', {
          name: 'context',
          handle: (_entries, context) => {
            seen().contexts.push(context);
            return context.target ? [{ label: 'first', text: `<first>${context.target.turnText()}</first>` }] : [];
          },
        });
      },
    }),
    defineHostExtension({
      id: 'second',
      setup(api) {
        api.on('before_wake', {
          name: 'trace',
          handle: (_entries, context) => {
            context.claimTurnId();
            return [{ label: 'second', text: '<second/>', data: { facts: 1 } }];
          },
        });
        api.on('wake', { name: 'observer', handle: (observation) => void seen().observations.push(observation) });
      },
    }),
  ];
}

function sessionId(): string {
  return createHostCapabilities().sessions.resolve(GROUP, { kind: 'backend' }).sessionId;
}

function write(
  session: string,
  id: string,
  content: object,
  extra: { trigger?: 0 | 1; processAfter?: string; kind?: string } = {},
) {
  const { kind = 'chat', ...rest } = extra;
  writeSessionMessage(GROUP, session, {
    id,
    kind,
    timestamp: new Date().toISOString(),
    content: JSON.stringify(content),
    ...rest,
  });
}

function row(session: string, id: string) {
  const db = openInboundDb(GROUP, session);
  try {
    return db.prepare('SELECT system_prompt_addendum, turn_id FROM messages_in WHERE id = ?').get(id) as {
      system_prompt_addendum: string | null;
      turn_id: string | null;
    };
  } finally {
    db.close();
  }
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  createAgentGroup({ id: GROUP, name: 'wake', folder: GROUP, created_at: '2026-10-30' });
  mocks.wakeContainer.mockClear();
});

afterEach(() => {
  _testOnly_resetWakeHooks();
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('requestWake', () => {
  it('writes the entries of every before_wake handler as the turn context, in extension order, then wakes', async () => {
    const seen: Seen = installHooks(recordingExtensions(() => seen));
    const id = sessionId();
    write(id, 'm-1', { text: 'hello there' });

    const woke = await requestWake(getSession(id)!, 'inbound', {
      messageId: 'm-1',
      turnText: () => 'what the router saw',
    });

    expect(woke).toBe(true);
    expect(mocks.wakeContainer).toHaveBeenCalledTimes(1);
    expect(seen.contexts[0]).toMatchObject({ reason: 'inbound', messageIds: ['m-1'] });
    const stored = row(id, 'm-1');
    expect(stored.system_prompt_addendum).toBe('<first>what the router saw</first>\n\n<second/>');
    expect(stored.turn_id).toBeTruthy();
    expect(seen.observations[0]).toMatchObject({ turnId: stored.turn_id, turnIdAssigned: true });
    expect(seen.observations[0].entries.map((entry) => entry.label)).toEqual(['first', 'second']);
  });

  it('targets the newest due waking row on a sweep wake, and a rerun keeps the turn id without assigning it again', async () => {
    const seen: Seen = installHooks(recordingExtensions(() => seen));
    const id = sessionId();
    write(id, 'older', { text: 'older' });
    write(id, 'newest', { text: 'newest' });
    write(id, 'context-only', { text: 'context' }, { trigger: 0 });
    write(id, 'later', { text: 'later' }, { processAfter: new Date(Date.now() + 3_600_000).toISOString() });

    await requestWake(getSession(id)!, 'sweep');
    const first = row(id, 'newest');
    await requestWake(getSession(id)!, 'sweep');

    expect(seen.contexts.map((context) => context.target?.messageId)).toEqual(['newest', 'newest']);
    expect(row(id, 'newest')).toEqual(first);
    expect(first.system_prompt_addendum).toBe('<first>newest</first>\n\n<second/>');
    expect(seen.observations.map((observation) => observation.turnIdAssigned)).toEqual([true, false]);
  });

  it('records a failing handler, keeps the others, and still wakes', async () => {
    const seen: Seen = installHooks([
      defineHostExtension({
        id: 'broken',
        setup(api) {
          api.on('before_wake', {
            name: 'throws',
            handle: () => {
              throw new Error('context source down');
            },
          });
        },
      }),
      ...recordingExtensions(() => seen),
    ]);
    const id = sessionId();
    write(id, 'm-2', { text: 'still answered' });

    await requestWake(getSession(id)!, 'inbound', { messageId: 'm-2' });

    expect(mocks.wakeContainer).toHaveBeenCalledTimes(1);
    expect(row(id, 'm-2').system_prompt_addendum).toBe('<first>still answered</first>\n\n<second/>');
    expect(seen.events).toContainEqual(
      expect.objectContaining({ detail: expect.objectContaining({ componentId: 'broken' }) }),
    );
  });

  it('clears the turn context an earlier run wrote when a rerun adds nothing', async () => {
    let give = true;
    installHooks([
      defineHostExtension({
        id: 'fading',
        setup(api) {
          api.on('before_wake', {
            name: 'context',
            handle: () => (give ? [{ label: 'fading', text: '<stale/>' }] : []),
          });
        },
      }),
    ]);
    const id = sessionId();
    write(id, 'm-3', { text: 'hello' });

    await requestWake(getSession(id)!, 'inbound', { messageId: 'm-3' });
    expect(row(id, 'm-3').system_prompt_addendum).toBe('<stale/>');
    give = false;
    await requestWake(getSession(id)!, 'sweep');

    expect(row(id, 'm-3').system_prompt_addendum).toBeNull();
  });

  it('prepares a system note through before_wake before it wakes', async () => {
    const seen: Seen = installHooks(recordingExtensions(() => seen));
    const id = sessionId();

    writeSystemChat(getSession(id)!, 'approval granted', { idPrefix: 'sys', wake: true });

    await vi.waitFor(() => expect(mocks.wakeContainer).toHaveBeenCalledTimes(1));
    expect(seen.contexts.map((context) => context.reason)).toEqual(['notify']);
    const noteId = seen.contexts[0].target!.messageId;
    expect(noteId).toMatch(/^sys/);
    expect(row(id, noteId).system_prompt_addendum).toBe('<first>approval granted</first>\n\n<second/>');
  });

  it('stamps a turn id on a chat row and a scheduled-task row when no handler claims one', async () => {
    const seen: Seen = installHooks([]);
    const id = sessionId();
    write(id, 'chat-1', { text: 'hello' });
    write(id, 'task-1', { prompt: 'run the report' }, { kind: 'task' });

    await requestWake(getSession(id)!, 'inbound', { messageId: 'chat-1' });
    await requestWake(getSession(id)!, 'sweep', { messageId: 'task-1' });

    const chat = row(id, 'chat-1').turn_id;
    const task = row(id, 'task-1').turn_id;
    expect(chat).toBeTruthy();
    expect(task).toBeTruthy();
    expect(chat).not.toBe(task);
    await requestWake(getSession(id)!, 'sweep', { messageId: 'task-1' });
    expect(row(id, 'task-1').turn_id).toBe(task);
    expect(seen.observations).toEqual([]);
  });

  it('wakes with nothing written when no row is due', async () => {
    const seen: Seen = installHooks(recordingExtensions(() => seen));
    const id = sessionId();

    await requestWake(getSession(id)!, 'sweep');

    expect(seen.contexts[0].target).toBeNull();
    expect(seen.contexts[0].claimTurnId()).toBeNull();
    expect(mocks.wakeContainer).toHaveBeenCalledTimes(1);
  });
});

describe('agent.notify through the wake layer', () => {
  it('runs before_wake for the notified row and wakes once; a repeated id neither prepares nor wakes again', async () => {
    const seen: Seen = installHooks(recordingExtensions(() => seen));
    const host = createHostCapabilities({ wake: sessionWake(requestWake) });
    const id = sessionId();
    write(id, 'earlier', { text: 'earlier message' });

    const message = { id: 'notified', kind: 'chat', content: JSON.stringify({ text: 'from an extension' }) };
    await host.agent.notify(GROUP, id, message);
    await host.agent.notify(GROUP, id, message);

    expect(seen.contexts).toHaveLength(1);
    expect(seen.contexts[0]).toMatchObject({ reason: 'notify', messageIds: ['notified'] });
    expect(row(id, 'notified').system_prompt_addendum).toContain('<first>from an extension</first>');
    expect(mocks.wakeContainer).toHaveBeenCalledTimes(1);
  });
});

describe('learning next-lesson button', () => {
  const handoffContext: LearningHandoffActionContext = {
    action: {
      token: 'next-token',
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
      course_key: 'course',
      learner_key: 'telegram:1',
      agent_group_id: GROUP,
      session_id: 'unused',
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
      created_at: '2026-10-30T00:00:00.000Z',
      completed_at: null,
    },
  };
  const press = {
    id: 'cb-1',
    data: 'lhn:next-token',
    from: { id: 1 },
    message: { message_id: 100, message_thread_id: 11, chat: { id: -100, type: 'supergroup' } },
  };

  it('writes an authenticated learner row through notify, runs before_wake for it, and wakes once per press', async () => {
    const seen: Seen = installHooks(recordingExtensions(() => seen));
    const host = createHostCapabilities({ wake: sessionWake(requestWake) });
    const id = sessionId();
    const deps = {
      answerCallbackQuery: vi.fn(async () => ({})),
      editMessageReplyMarkup: vi.fn(async () => ({})),
      getActionContext: () => handoffContext,
      canAccess: () => ({ allowed: true, reason: 'owner' }) as const,
      resolveSession: () => getSession(id)!,
      notify: host.agent.notify,
      cancelAuto: (agentGroupId: string, sessionId: string) =>
        host.agent.settlePendingMessages(agentGroupId, sessionId, { contentType: 'learning_auto_advance' }),
    };

    await handleLearningHandoffTelegramCallback(press, {
      ...deps,
      consumeAction: () => ({ status: 'accepted', context: handoffContext }),
    });
    await handleLearningHandoffTelegramCallback(press, {
      ...deps,
      consumeAction: () => ({ status: 'accepted', context: handoffContext }),
    });

    expect(seen.contexts).toHaveLength(1);
    expect(seen.contexts[0]).toMatchObject({ reason: 'notify', messageIds: ['ln-lh-1-next-token'] });
    expect(mocks.wakeContainer).toHaveBeenCalledTimes(1);
    const db = openInboundDb(GROUP, id);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM messages_in WHERE id LIKE 'ln-%'").get()).toEqual({ n: 1 });
      expect(
        db
          .prepare("SELECT actor_user_id FROM learning_turn_authority WHERE inbound_message_id = 'ln-lh-1-next-token'")
          .get(),
      ).toEqual({ actor_user_id: 'telegram:1' });
    } finally {
      db.close();
    }
    expect(getDb()).toBeTruthy();
  });
});
