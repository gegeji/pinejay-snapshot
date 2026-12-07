import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BeforeWakeContext } from '../../shared/contracts/host-hooks.js';
import { closeDb, getDb } from '../../shared/db/connection.js';

const mocks = vi.hoisted(() => ({ adapter: vi.fn() }));
vi.mock('./adapter.js', () => ({ loadLearningDomainAdapter: mocks.adapter }));

import { learningContextHook } from './context.js';
import { courseEvents } from './course-events.js';
import { learningHost } from './host-context.js';
import { LEARNING_COMPOSING_NOTICE } from './index.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const GROUP = 'course-agent';
const CHANNEL = 'economics-course';
const topic = { platformId: 'telegram:-100', channelType: 'telegram', threadId: 'telegram:-100:11' };
const send = vi.fn((_g: string, _s: string, message: { id: string }) => ({ messageId: message.id, created: true }));
const processingClaimIds = vi.fn((): string[] => []);

function stream() {
  const writes: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    writeHead: () => undefined,
    write: (chunk: string) => writes.push(chunk),
    end: () => undefined,
  }) as unknown as ServerResponse;
  courseEvents.subscribe(GROUP, res);
  return { writes, signals: () => writes.filter((chunk) => chunk.startsWith('data: ')).length };
}

function wake(reason: BeforeWakeContext['reason'], messageId: string): BeforeWakeContext {
  return {
    agentGroupId: GROUP,
    sessionId: 'sess-1',
    reason,
    messageIds: [messageId],
    target: {
      messageId,
      kind: 'chat',
      recurrence: null,
      content: JSON.stringify({ text: 'from the web', origin: 'web' }),
      route: topic,
      turnText: () => 'from the web',
    },
  } as unknown as BeforeWakeContext;
}

beforeEach(() => {
  initMigratedTestDb();
  const db = getDb();
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    GROUP,
    'Course',
    GROUP,
    'x',
  );
  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    CHANNEL,
    'Economics',
    'front',
    GROUP,
    'x',
  );
  db.prepare(
    `INSERT INTO sessions (id, agent_group_id, logical_channel_id, status, container_status, created_at)
     VALUES ('sess-1', ?, ?, 'active', 'stopped', 'x')`,
  ).run(GROUP, CHANNEL);
  mocks.adapter.mockImplementation((group: { id: string }) =>
    group.id === GROUP
      ? {
          schema_version: 1,
          id: 'economics',
          adapter_version: '1',
          label: 'Economics',
          course_plan_mode: 'runtime',
          learner_key: 'owner',
          learner_profile: {},
          anchor_goal: 'goal',
          competence_model: [],
          concept_graph: {},
          knowledge_types: [],
          misconception_library: [],
          activity_generators: [],
          representation_rules: [],
          evidence_rules: [],
          epistemic_rules: [],
          safety_boundaries: [],
        }
      : null,
  );
  send.mockClear();
  processingClaimIds.mockReset().mockReturnValue([]);
  learningHost.set({
    agent: { notify: vi.fn(), wake: vi.fn(), settlePendingMessages: vi.fn() },
    messages: { send, editReplyMarkup: vi.fn() },
    logicalChannels: { injectInbound: vi.fn() },
    query: { inboundTurn: vi.fn(), processingClaimIds },
  } as never);
});

afterEach(() => {
  courseEvents.closeAll();
  closeDb();
});

describe('learning before_wake for a course', () => {
  it('signals the course page on a wake, for any reason', async () => {
    const page = stream();
    await learningContextHook.handle([], wake('inbound', 'm1'));
    await learningContextHook.handle([], wake('notify', 'm2'));
    expect(page.signals()).toBe(2);
  });

  it('answers a web message that arrives mid-lecture once per turn, in the topic', async () => {
    processingClaimIds.mockReturnValue(['claim-1']);

    await learningContextHook.handle([], wake('inbound', 'web-1:course-agent'));
    await learningContextHook.handle([], wake('inbound', 'web-2:course-agent'));

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![2]).toMatchObject({
      kind: 'chat',
      ...topic,
      inReplyTo: 'web-1:course-agent',
      content: JSON.stringify({ text: LEARNING_COMPOSING_NOTICE }),
    });
  });

  it('stays silent for a group that is not a course', async () => {
    mocks.adapter.mockReturnValue(null);
    const page = stream();
    const entries = await learningContextHook.handle([], wake('inbound', 'm1'));
    expect(entries).toBeUndefined();
    expect(page.signals()).toBe(0);
  });
});
