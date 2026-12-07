import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../preview/preview-presenter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../preview/preview-presenter.js')>();
  return { ...actual, sealPreview: vi.fn(actual.sealPreview), endPreview: vi.fn(actual.endPreview) };
});

vi.mock('../../shared/log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-delivery',
    GROUPS_DIR: '/tmp/nanoclaw-test-delivery/groups',
  };
});

const TEST_DIR = '/tmp/nanoclaw-test-delivery';

import {
  closeDb,
  getDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
} from '../../shared/db/index.js';
import { getCachedMessage } from '../../shared/db/message-cache.js';
import * as messageCache from '../../shared/db/message-cache.js';
import { getDeliveredIds } from '../../shared/db/session-db.js';
import { insertMessage } from '../../shared/db/session-db.js';
import { getDeadTarget, isDeadTarget, markDeadTarget } from '../../shared/db/dead-targets.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { saveGroupConfig } from '../../shared/groups-host/group-config-save.js';
import {
  createPendingApproval,
  getPendingQuestion,
  getSession,
  getSessionsByAgentGroup,
} from '../../shared/db/sessions.js';
import {
  hostOutboundPendingDir,
  inboundDbPath,
  resolveLogicalChannelSession,
  resolveSession,
  outboundDbPath,
  writeOutboundDirect,
  openInboundDb,
} from '../session/session-manager.js';
import {
  deliverSessionMessages as deliverSessionMessagesWithPolicy,
  installChannelOutboundKinds,
  installOutboundKinds,
  setDeliveryAdapter,
} from './delivery.js';
import type { OutboundKindContext } from '../../shared/contracts/host-service.js';
import { registerChannelAdapter } from '../../shared/channels/channel-registry.js';
import { log } from '../../shared/log.js';
import { endPreview, sealPreview } from '../preview/preview-presenter.js';
import {
  cancelDelivery,
  getDeliveryStates,
  markDeliveryRetrying,
  markLegacyDeliveryFailed,
  retryDeliveryNow,
} from '../../shared/db/session-db.js';
import { EFFECTS_TABLE_DDL } from '../../shared/contracts/shared/effects.js';
import { DeadTargetDeliveryError, PermanentDeliveryError, RetryAfterDeliveryError } from './delivery-errors.js';
import * as runtimeEventsModule from '../../shared/db/runtime-events.js';
import { MAX_DELIVERY_ATTEMPTS, startActiveDeliveryPoll, stopDeliveryPolls } from './delivery.js';
import { requestPromptDelivery } from './delivery-prompt.js';
import { retrospectiveReportKind } from '../../extensions/retrospective/report.js';
import {
  clearTestDeliveryCaptures,
  registerTestDeliveryCapture,
  STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
  testDeliveryCaptureAddress,
  TEST_DELIVERY_CAPTURE_TTL_MS,
} from './test-delivery-capture.js';
import { loadLearningDomainAdapter } from '../../extensions/learning/adapter.js';
import {
  consumeLearningAction,
  ensureLearningFrontier,
  learningCourseKey,
  prepareLearningActivity,
} from '../../extensions/learning/store.js';
import { LearningPreconditionError } from '../../extensions/learning/errors.js';
import * as learningStoreModule from '../../extensions/learning/store.js';
import { getLearningCourse } from '../../extensions/learning/course.js';
import { wakeContainer } from '../container/container-runner.js';
import type { DeliveryActionHandler } from '../../shared/contracts/delivery-action.js';
import { builtInHostRegistrations } from '../extension-runtime/built-in-registrations.js';
import { publishDeliveryActionContributions } from '../extension-runtime/hooks/delivery-actions.js';
import { composeDeliveryPolicy } from '../extension-runtime/hooks/delivery-policies.js';
import { createHostCapabilities, sessionWake } from '../../shared/extension-host/host-capabilities.js';
import { installHostCapabilities } from '../extension-runtime/delegated-capabilities.js';
import { requestWake } from '../container/request-wake.js';
import { sendPlatformCallWithReceipt } from '../../shared/channels/adapter.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const builtInDeliveryPolicy = composeDeliveryPolicy(builtInHostRegistrations, {
  recordRuntimeEvent: runtimeEventsModule.recordRuntimeEvent,
});

function deliverSessionMessages(session: Parameters<typeof deliverSessionMessagesWithPolicy>[0]): Promise<void> {
  return deliverSessionMessagesWithPolicy(session, builtInDeliveryPolicy);
}

const systemActionHandler = vi.fn<DeliveryActionHandler>();
publishDeliveryActionContributions([
  {
    componentId: 'test:delivery',
    actions: [
      {
        action: 'test_delivery_action',
        handler: (...args) => systemActionHandler(...args),
      },
      { action: 'schedule_task', handler: (...args) => systemActionHandler(...args) },
    ],
  },
]);

function now(): string {
  return new Date().toISOString();
}

function seedAgentAndChannel(): void {
  createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:123',
    name: 'Test Chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

const LEARNING_FIXTURE_AGENT_GROUP_ID = 'learning-fixture-topic';
const LEARNING_FIXTURE_FOLDER = 'learning-fixture';

function writeLearningFixtureAdapter(): void {
  const dir = `${TEST_DIR}/groups/${LEARNING_FIXTURE_FOLDER}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    `${dir}/learning-domain.json`,
    JSON.stringify({
      schema_version: 1,
      id: LEARNING_FIXTURE_AGENT_GROUP_ID,
      adapter_version: 'test-fixture-1',
      label: 'Learning delivery test fixture',
      learner_key: 'owner',
      learner_profile: {},
      anchor_goal: 'Exercise learning delivery mechanics in tests.',
      competence_model: [{ id: 'O3-distinctions', description: 'Fixture goal for delivery tests.' }],
      concept_graph: {},
      knowledge_types: [],
      misconception_library: [],
      activity_generators: [],
      representation_rules: [],
      evidence_rules: [],
      epistemic_rules: [],
      safety_boundaries: [],
    }),
    'utf8',
  );
}

function seedFeedbackDueLearningEpisode(): {
  session: ReturnType<typeof resolveSession>['session'];
  inboundId: string;
} {
  writeLearningFixtureAdapter();
  createAgentGroup({
    id: LEARNING_FIXTURE_AGENT_GROUP_ID,
    name: 'Economics learning test',
    folder: LEARNING_FIXTURE_FOLDER,
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-learning',
    channel_type: 'telegram',
    platform_id: 'telegram:456',
    name: 'Learning test chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-learning',
    messaging_group_id: 'mg-learning',
    agent_group_id: LEARNING_FIXTURE_AGENT_GROUP_ID,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
  getDb()
    .prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES ('telegram:1', 'telegram', 'Owner', ?)")
    .run(now());
  getDb()
    .prepare(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at)
       VALUES ('telegram:1', 'owner', NULL, NULL, ?)`,
    )
    .run(now());
  const { session } = resolveSession(LEARNING_FIXTURE_AGENT_GROUP_ID, 'mg-learning', null, 'shared');
  const group = getAgentGroup(LEARNING_FIXTURE_AGENT_GROUP_ID);
  if (!group) throw new Error('missing learning test group');
  const adapter = loadLearningDomainAdapter(group);
  if (!adapter) throw new Error('missing learning test adapter');
  const courseKey = learningCourseKey(session);
  const frontier = ensureLearningFrontier(courseKey, 'owner', adapter);
  const prepared = prepareLearningActivity({
    session,
    messageOutId: 'activity-out',
    platformId: 'telegram:456',
    channelType: 'telegram',
    threadId: null,
    adapter,
    rawManifest: {
      schema: 'nanoclaw.learning-ui.v1',
      activity_id: 'activity-one',
      frontier_version: frontier.version,
      move: 'predict',
      goal_ids: ['O3-distinctions'],
      activity_reason: 'diagnostic',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      title: 'Purchasing power',
      prompt: 'What changes?',
      response_kind: 'prediction',
      actions: [{ key: 'down', label: 'Down' }],
    },
  });
  const token = prepared.inlineKeyboard[0]![0]!.callback_data.slice(4);
  const response = consumeLearningAction({
    token,
    callbackQueryId: 'callback-one',
    actorUserId: 'telegram:1',
  });
  if (response.status !== 'accepted') throw new Error('failed to seed feedback-due episode');

  const inboundId = 'learning-inbound-one';
  const inDb = openInboundDb(session.agent_group_id, session.id);
  insertMessage(inDb, {
    id: inboundId,
    kind: 'chat',
    timestamp: now(),
    platformId: 'telegram:456',
    channelType: 'telegram',
    threadId: null,
    content: JSON.stringify({ sender: { user_id: 'telegram:1' }, text: 'my answer' }),
    processAfter: null,
    recurrence: null,
    authenticatedActorUserId: 'telegram:1',
  });
  inDb.close();

  const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
  outDb
    .prepare(
      `INSERT INTO messages_out
         (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
       VALUES ('feedback-out', ?, datetime('now'), 'chat', 'telegram:456', 'telegram', ?)`,
    )
    .run(
      inboundId,
      JSON.stringify({
        type: 'learning_feedback',
        text: 'Specific learner-visible feedback.',
        learning_feedback: {
          activity_id: 'activity-one',
          delivery: { kind: 'feedback', summary: 'Specific feedback.', goal_ids: ['O3-distinctions'] },
        },
      }),
    );
  outDb.close();
  return { session, inboundId };
}

function seedReadyLearningReply(text: string): {
  session: ReturnType<typeof resolveSession>['session'];
  inboundId: string;
} {
  writeLearningFixtureAdapter();
  createAgentGroup({
    id: LEARNING_FIXTURE_AGENT_GROUP_ID,
    name: 'Economics learning test',
    folder: LEARNING_FIXTURE_FOLDER,
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-learning-ready',
    channel_type: 'telegram',
    platform_id: 'telegram:789',
    name: 'Learning ready chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-learning-ready',
    messaging_group_id: 'mg-learning-ready',
    agent_group_id: LEARNING_FIXTURE_AGENT_GROUP_ID,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
  getDb()
    .prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES ('telegram:1', 'telegram', 'Owner', ?)")
    .run(now());
  getDb()
    .prepare(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at)
       VALUES ('telegram:1', 'owner', NULL, NULL, ?)`,
    )
    .run(now());
  const { session } = resolveSession(LEARNING_FIXTURE_AGENT_GROUP_ID, 'mg-learning-ready', null, 'shared');
  const group = getAgentGroup(LEARNING_FIXTURE_AGENT_GROUP_ID);
  if (!group) throw new Error('missing learning test group');
  const adapter = loadLearningDomainAdapter(group);
  if (!adapter) throw new Error('missing learning test adapter');
  ensureLearningFrontier(learningCourseKey(session), 'owner', adapter);

  const inboundId = 'learning-ready-inbound';
  const inDb = openInboundDb(session.agent_group_id, session.id);
  insertMessage(inDb, {
    id: inboundId,
    kind: 'chat',
    timestamp: now(),
    platformId: 'telegram:789',
    channelType: 'telegram',
    threadId: null,
    content: JSON.stringify({ sender: { user_id: 'telegram:1' }, text: 'continue' }),
    processAfter: null,
    recurrence: null,
    authenticatedActorUserId: 'telegram:1',
  });
  inDb.close();

  const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
  outDb
    .prepare(
      `INSERT INTO messages_out
         (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
       VALUES ('ready-reply-out', ?, datetime('now'), 'chat', 'telegram:789', 'telegram', ?)`,
    )
    .run(inboundId, JSON.stringify({ text }));
  outDb.close();
  return { session, inboundId };
}

function insertOutbound(agentGroupId: string, sessionId: string, msgId: string): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
  ).run(msgId, JSON.stringify({ text: 'hello' }));
  db.close();
}

function insertOutboundMissingRouting(agentGroupId: string, sessionId: string, msgId: string): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', NULL, NULL, ?)`,
  ).run(msgId, JSON.stringify({ text: 'hello' }));
  db.close();
}

function insertSystemOutbound(
  agentGroupId: string,
  sessionId: string,
  msgId: string,
  action: string,
  extra: Record<string, unknown> = {},
): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'system', NULL, NULL, ?)`,
  ).run(msgId, JSON.stringify({ action, ...extra }));
  db.close();
}

function insertOutboundCrashError(agentGroupId: string, sessionId: string, msgId: string): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', NULL, NULL, ?)`,
  ).run(msgId, JSON.stringify({ text: 'Error: SIGKILL: container OOM', agent_error: true }));
  db.close();
}

function insertOutboundWithTimestamp(
  agentGroupId: string,
  sessionId: string,
  msgId: string,
  timestamp: string,
  text: string,
): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, ?, 'chat', 'telegram:123', 'telegram', ?)`,
  ).run(msgId, timestamp, JSON.stringify({ text }));
  db.close();
}

function insertAskQuestionOutbound(agentGroupId: string, sessionId: string, msgId: string, questionId: string): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
  ).run(
    msgId,
    JSON.stringify({
      type: 'ask_question',
      questionId,
      title: 'Pick one',
      question: 'Pick one',
      options: ['Yes', 'No'],
    }),
  );
  db.close();
}

beforeEach(() => {
  clearTestDeliveryCaptures();
  installHostCapabilities(createHostCapabilities({ wake: sessionWake(requestWake) }));
  systemActionHandler.mockReset().mockResolvedValue(undefined);
  vi.mocked(wakeContainer).mockReset().mockResolvedValue(true);
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
});

describe('deliverSessionMessages — delivery action resolver', () => {
  it('passes trusted message context to a known action without calling a channel adapter', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertSystemOutbound('ag-1', session.id, 'system-known', 'test_delivery_action', {
      messageId: 'payload-forgery',
      value: 42,
    });
    const deliver = vi.fn();
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session);

    expect(systemActionHandler).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'test_delivery_action', value: 42, messageId: 'payload-forgery' }),
      session,
      { messageId: 'system-known' },
    );
    expect(deliver).not.toHaveBeenCalled();
    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('system-known')).toMatchObject({ status: 'delivered' });
    inDb.close();
  });

  it('acknowledges an unknown action without retrying or calling an adapter', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertSystemOutbound('ag-1', session.id, 'system-unknown', 'not_registered');
    const deliver = vi.fn();
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session);

    expect(systemActionHandler).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Unknown system action',
      expect.objectContaining({ action: 'not_registered', messageId: 'system-unknown' }),
    );
    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('system-unknown')).toMatchObject({ status: 'delivered' });
    inDb.close();
  });

  it('retries an ordinary action error with the same trusted message id', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertSystemOutbound('ag-1', session.id, 'system-retry', 'test_delivery_action');
    systemActionHandler.mockRejectedValueOnce(new Error('transient action failure')).mockResolvedValueOnce(undefined);

    await deliverSessionMessages(session);

    let inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('system-retry')).toMatchObject({ status: 'retrying', attempts: 1 });
    inDb
      .prepare(`UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?`)
      .run('system-retry');
    inDb.close();

    await deliverSessionMessages(session);

    expect(systemActionHandler).toHaveBeenCalledTimes(2);
    expect(systemActionHandler.mock.calls.map((call) => call[2])).toEqual([
      { messageId: 'system-retry' },
      { messageId: 'system-retry' },
    ]);
    inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('system-retry')).toMatchObject({ status: 'delivered' });
    inDb.close();
  });

  it('permanently cancels a deterministic action error', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertSystemOutbound('ag-1', session.id, 'system-permanent', 'test_delivery_action');
    systemActionHandler.mockRejectedValueOnce(
      new PermanentDeliveryError('invalid action payload', {
        reason: 'invalid-action-payload',
        throwSite: 'src/core/delivery/delivery.test.ts:system-action',
        errorClass: 'ValidationError',
      }),
    );

    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('system-permanent')).toMatchObject({ status: 'cancelled' });
    inDb.close();
  });
});

describe('deliverSessionMessages — inspection isolation', () => {
  it('cancels system, extension and channel rows before any handler even with an authorized origin', async () => {
    seedAgentAndChannel();
    createAgentGroup({
      id: 'problem_inspector',
      name: 'Synthetic inspector',
      folder: 'synthetic-inspector',
      created_at: now(),
    });
    const { session } = resolveSession('problem_inspector', 'mg-1', null, 'shared');
    const handle = vi.fn();
    const deliver = vi.fn(async () => 'unexpected-delivery');
    installOutboundKinds([{ kind: 'inspection_probe', handle }]);
    setDeliveryAdapter({ deliver });
    try {
      insertSystemOutbound('problem_inspector', session.id, 'inspection-schedule', 'schedule_task', {
        taskId: 'unapproved-recurrence',
        prompt: 'Synthetic work',
        recurrence: 'daily',
        processAfter: now(),
      });
      insertOutbound('problem_inspector', session.id, 'inspection-channel');
      const out = new Database(outboundDbPath('problem_inspector', session.id));
      out
        .prepare(
          `INSERT INTO messages_out (id, timestamp, kind, content)
        VALUES ('inspection-extension', datetime('now'), 'inspection_probe', '{}')`,
        )
        .run();
      out.close();

      await deliverSessionMessages(session);
      await deliverSessionMessages(session);

      expect(systemActionHandler).not.toHaveBeenCalled();
      expect(handle).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
      const inDb = openInboundDb('problem_inspector', session.id);
      try {
        const states = getDeliveryStates(inDb);
        for (const id of ['inspection-schedule', 'inspection-extension', 'inspection-channel']) {
          expect(states.get(id)).toMatchObject({ status: 'cancelled' });
        }
      } finally {
        inDb.close();
      }
    } finally {
      installOutboundKinds([]);
    }
  });
});

describe('deliverSessionMessages — extension outbound kinds', () => {
  afterEach(() => {
    installOutboundKinds([]);
    installChannelOutboundKinds([]);
  });

  function queueChannelRow(sessionId: string, id: string, kind: string): void {
    const out = new Database(outboundDbPath('ag-1', sessionId));
    out
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, datetime('now'), ?, 'telegram:123', 'telegram', ?)`,
      )
      .run(id, kind, JSON.stringify({ picture: 'p1' }));
    out.close();
  }

  it('sends an extension-rendered kind through the channel with its files and caches the text', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const render = vi.fn(async (content: Readonly<Record<string, unknown>>) => ({
      text: `see ${String(content.picture)}`,
      files: [{ filename: 'p.png', data: Buffer.from('png'), mimeType: 'image/png' }],
    }));
    installChannelOutboundKinds([{ kind: 'picture', render }]);
    const sent: Array<{ content: string; files?: Array<{ filename: string }> }> = [];
    setDeliveryAdapter({
      async deliver(_channel, _platform, _thread, _kind, content, files) {
        sent.push({ content, files });
        return 'tg-picture-1';
      },
    });
    queueChannelRow(session.id, 'out-picture', 'picture');
    await deliverSessionMessages(session);

    expect(render).toHaveBeenCalledWith(
      { picture: 'p1' },
      { agentGroupId: 'ag-1', sessionId: session.id, messageId: 'out-picture' },
    );
    expect(JSON.parse(sent[0].content)).toEqual({ text: 'see p1' });
    expect(sent[0].files?.map((file) => file.filename)).toEqual(['p.png']);
    const inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(inDb).get('out-picture')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'tg-picture-1',
    });
    inDb.close();
    expect(
      getCachedMessage({
        channel_type: 'telegram',
        platform_id: 'telegram:123',
        thread_id: null,
        platform_message_id: 'tg-picture-1',
      })?.text,
    ).toBe('see p1');
  });

  it('settles a skipped channel type without rendering, and retries when rendering fails', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const deliver = vi.fn(async () => 'never');
    setDeliveryAdapter({ deliver });
    const skippedRender = vi.fn(async () => ({ text: 'x', files: [] }));
    installChannelOutboundKinds([
      { kind: 'inline_picture', skipChannelTypes: ['telegram'], render: skippedRender },
      {
        kind: 'broken_picture',
        render: async () => {
          throw new Error('picture unavailable');
        },
      },
    ]);
    queueChannelRow(session.id, 'out-inline', 'inline_picture');
    queueChannelRow(session.id, 'out-broken', 'broken_picture');
    await deliverSessionMessages(session);

    expect(skippedRender).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    const inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(inDb).get('out-inline')).toMatchObject({ status: 'delivered' });
    expect(getDeliveryStates(inDb).get('out-broken')).toMatchObject({ status: 'retrying' });
    inDb.close();
  });

  it('lets the handler put the row back with the engine backoff and offers it again with the attempt count', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const seen: number[] = [];
    installOutboundKinds([
      {
        kind: 'probe_command',
        handle: async (row, context: OutboundKindContext, withInboundDb) => {
          seen.push(context.attempts);
          if (context.attempts === 0) {
            const retry = await context.scheduleRetry('probe locked');
            expect(retry.attempts).toBe(1);
            return;
          }
          await withInboundDb((db) =>
            db
              .prepare(`UPDATE delivered SET status = 'delivered', next_attempt_at = NULL WHERE message_out_id = ?`)
              .run(row.id),
          );
        },
      },
    ]);
    const out = new Database(outboundDbPath('ag-1', session.id));
    out
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES ('probe-1', datetime('now'), 'probe_command', NULL, NULL, '{}')`,
      )
      .run();
    out.close();

    const before = Date.now();
    await deliverSessionMessages(session);
    let inDb = new Database(inboundDbPath('ag-1', session.id));
    const state = getDeliveryStates(inDb).get('probe-1');
    expect(state).toMatchObject({ status: 'retrying', attempts: 1, last_error: 'probe locked' });
    const delay = Date.parse(state!.next_attempt_at!) - before;
    expect(delay).toBeGreaterThanOrEqual(7_900);
    expect(delay).toBeLessThanOrEqual(13_000);
    inDb.close();

    await deliverSessionMessages(session);
    expect(seen).toEqual([0]);

    inDb = new Database(inboundDbPath('ag-1', session.id));
    inDb
      .prepare(`UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?`)
      .run('probe-1');
    inDb.close();
    await deliverSessionMessages(session);
    expect(seen).toEqual([0, 1]);
    inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('probe-1')).toMatchObject({ status: 'delivered' });
    inDb.close();
  });
});

afterEach(() => {
  clearTestDeliveryCaptures();
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('deliverSessionMessages — reply preview', () => {
  it('waits for the preview seal before the first final message is sent', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-1');

    const order: string[] = [];
    vi.mocked(sealPreview).mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push('sealed');
    });
    setDeliveryAdapter({
      async deliver() {
        order.push('sent');
        return 'plat-msg-1';
      },
    });

    await deliverSessionMessages(session);
    expect(order).toEqual(['sealed', 'sent']);
  });

  it('tells the presenter once the reply was delivered', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-1');
    vi.mocked(endPreview).mockClear();
    const order: string[] = [];
    vi.mocked(endPreview).mockImplementationOnce(() => void order.push('finished'));
    setDeliveryAdapter({
      async deliver() {
        order.push('sent');
        return 'plat-msg-1';
      },
    });
    await deliverSessionMessages(session);
    expect(order).toEqual(['sent', 'finished']);
  });
});

describe('deliverSessionMessages — concurrent invocations', () => {
  it('delivers a message exactly once when active and sweep polls overlap', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-1');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        await new Promise((r) => setTimeout(r, 100));
        return 'plat-msg-1';
      },
    });

    await Promise.all([deliverSessionMessages(session), deliverSessionMessages(session)]);

    expect(calls).toHaveLength(1);
  });

  it('still delivers on a subsequent call after the first finishes', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-first');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);

    insertOutbound('ag-1', session.id, 'out-second');
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
  });

  it('delivers host-synthesized queued messages without writing outbound.db', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    writeOutboundDirect('ag-1', session.id, {
      id: 'host-out-queued',
      kind: 'chat',
      platformId: 'telegram:123',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'host says hello' }),
    });

    const outDb = new Database(outboundDbPath('ag-1', session.id), { readonly: true });
    const dbRow = outDb.prepare('SELECT id FROM messages_out WHERE id = ?').get('host-out-queued');
    outDb.close();
    expect(dbRow).toBeUndefined();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(JSON.parse(content).text);
        return 'plat-host-out';
      },
    });

    await deliverSessionMessages(session);

    expect(calls).toEqual(['host says hello']);
    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('host-out-queued')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'plat-host-out',
      channel_type: 'telegram',
      platform_id: 'telegram:123',
      thread_id: null,
    });
    inDb.close();
    expect(fs.readdirSync(hostOutboundPendingDir('ag-1', session.id)).filter((name) => name.endsWith('.json'))).toEqual(
      [],
    );
  });

  it('keeps the text of a delivered host-queued message for the chat export, and only of that one', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    writeOutboundDirect('ag-1', session.id, {
      id: 'host-review',
      kind: 'chat',
      platformId: 'telegram:123',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'weekly review' }),
    });
    insertOutbound('ag-1', session.id, 'out-agent-reply');
    setDeliveryAdapter({
      async deliver() {
        return 'plat-msg';
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    const rows = inDb.prepare('SELECT id, content, channel_type FROM host_sent_messages').all();
    inDb.close();
    expect(rows).toEqual([
      { id: 'host-review', content: JSON.stringify({ text: 'weekly review' }), channel_type: 'telegram' },
    ]);
  });

  it('delivers a queued host reply for a session without a container only after prompt delivery is requested', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    writeOutboundDirect('ag-1', session.id, {
      id: 'host-out-prompt',
      kind: 'chat',
      platformId: 'telegram:123',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'switched', host_command_reply: true }),
    });
    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(JSON.parse(content).text);
        return 'plat-prompt';
      },
    });

    startActiveDeliveryPoll(builtInDeliveryPolicy);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(calls).toEqual([]);

      requestPromptDelivery(session.id);
      requestPromptDelivery(session.id);
      await vi.waitFor(() => expect(calls).toEqual(['switched']), { timeout: 3_000 });
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(calls).toEqual(['switched']);
    } finally {
      await stopDeliveryPolls();
    }
  });

  it('keeps a host-synthesized queued message for retry when delivery fails', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    writeOutboundDirect('ag-1', session.id, {
      id: 'host-out-retry',
      kind: 'chat',
      platformId: 'telegram:123',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'retry me' }),
    });

    setDeliveryAdapter(null);

    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('host-out-retry')).toMatchObject({
      status: 'retrying',
      attempts: 1,
    });
    expect(inDb.prepare('SELECT COUNT(*) AS n FROM host_sent_messages').get()).toEqual({ n: 0 });
    inDb.close();
    expect(
      fs.readdirSync(hostOutboundPendingDir('ag-1', session.id)).filter((name) => name.endsWith('.json')),
    ).toHaveLength(1);
  });

  it('marks a channel message as retrying when no delivery adapter is configured', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-no-adapter');

    setDeliveryAdapter(null);

    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('out-no-adapter')).toMatchObject({
      status: 'retrying',
      attempts: 1,
    });
    inDb.close();
  });

  it('cancels (permanent) a channel message when routing fields are missing', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundMissingRouting('ag-1', session.id, 'out-missing-routing');

    let calls = 0;
    setDeliveryAdapter({
      async deliver() {
        calls += 1;
        return 'platform-msg';
      },
    });

    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    const state = getDeliveryStates(inDb).get('out-missing-routing');
    expect(state).toMatchObject({
      status: 'cancelled',
      next_attempt_at: null,
    });
    expect(state?.last_error).toContain('permanent:');
    expect(state?.last_error).toContain('missing routing fields');
    inDb.close();
    expect(calls).toBe(0);
  });

  it('records a runtime error event for a null-routed agent_error chat before cancelling it', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundCrashError('ag-1', session.id, 'out-crash-error');

    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt-test');
    try {
      await deliverSessionMessages(session);

      const inDb = new Database(inboundDbPath('ag-1', session.id));
      const state = getDeliveryStates(inDb).get('out-crash-error');
      expect(state).toMatchObject({ status: 'cancelled', next_attempt_at: null });
      inDb.close();

      const crashEvent = recordSpy.mock.calls
        .map((c) => c[0])
        .find(
          (arg) =>
            arg.detail.kind === 'observability.event-write-failed' &&
            arg.detail.originalKind === 'agent-scheduled-turn-crash',
        );
      expect(crashEvent).toBeDefined();
      expect(crashEvent!.severity).toBe('error');
      if (crashEvent!.detail.kind === 'observability.event-write-failed') {
        expect(crashEvent!.detail.error).toContain('SIGKILL: container OOM');
      }
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('records no crash event for an ordinary null-routed chat', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundMissingRouting('ag-1', session.id, 'out-plain-missing');

    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt-test');
    try {
      await deliverSessionMessages(session);

      const crashEvent = recordSpy.mock.calls
        .map((c) => c[0])
        .find(
          (arg) =>
            arg.detail.kind === 'observability.event-write-failed' &&
            arg.detail.originalKind === 'agent-scheduled-turn-crash',
        );
      expect(crashEvent).toBeUndefined();
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('does not retry after platform send succeeds but local cache write fails', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-cache-fails');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount += 1;
        return 'platform-msg-after-cache-failure';
      },
    });
    const cacheSpy = vi.spyOn(messageCache, 'upsertCachedMessage').mockImplementation(() => {
      throw new Error('cache unavailable');
    });

    try {
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
    } finally {
      cacheSpy.mockRestore();
    }

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('out-cache-fails')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'platform-msg-after-cache-failure',
    });
    inDb.close();
    expect(callCount).toBe(1);
  });

  it('caches outbound platform message id after successful delivery', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-cache');

    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        expect(content).toBe(JSON.stringify({ text: 'hello' }));
        return 'platform-msg-1';
      },
    });

    await deliverSessionMessages(session);

    expect(
      getCachedMessage({
        channel_type: 'telegram',
        platform_id: 'telegram:123',
        thread_id: null,
        platform_message_id: 'platform-msg-1',
      }),
    ).toMatchObject({
      sender: 'Claw',
      text: 'hello',
      direction: 'outbound',
    });
  });
});

describe('deliverSessionMessages — review-report through the retrospective kind', () => {
  afterEach(() => {
    installOutboundKinds([]);
  });

  it('settles a report without a known run as delivered and never calls the channel adapter', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    installOutboundKinds([retrospectiveReportKind()]);
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('rr-untracked', datetime('now'), 'review-report', NULL, NULL, ?)`,
    ).run(JSON.stringify({ reviewRunId: 'review-run-unknown', ok: true }));
    db.close();
    let calls = 0;
    setDeliveryAdapter({
      async deliver() {
        calls += 1;
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(inDb).get('rr-untracked')).toMatchObject({ status: 'delivered' });
    inDb.close();
    expect(calls).toBe(0);
  });
});

describe('deliverSessionMessages — persistent retry state', () => {
  it.each([
    ['honors a platform retry_after later than the backoff', 120_000, 120_000, Infinity],
    ['uses the ordinary backoff when retry_after has no valid delay', null, 8_000, 13_000],
  ])('%s', async (_label, retryAfterMs, minDelayMs, maxDelayMs) => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-telegram-rate-limited');

    setDeliveryAdapter({
      async deliver() {
        throw new RetryAfterDeliveryError('Telegram sendMessage transient 429', retryAfterMs);
      },
    });

    const before = Date.now();
    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    const row = inDb
      .prepare('SELECT next_attempt_at FROM delivered WHERE message_out_id = ?')
      .get('out-telegram-rate-limited') as {
      next_attempt_at: string;
    };
    expect(Date.parse(row.next_attempt_at)).toBeGreaterThanOrEqual(before + minDelayMs);
    expect(Date.parse(row.next_attempt_at)).toBeLessThan(before + maxDelayMs);
    inDb.close();
  });

  it('marks transient channel failures as retrying instead of terminal failed', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-retrying');

    setDeliveryAdapter({
      async deliver() {
        throw new Error('Network error calling Telegram sendMessage');
      },
    });

    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt-test');
    try {
      await deliverSessionMessages(session);

      const inDb = new Database(inboundDbPath('ag-1', session.id));
      const row = inDb
        .prepare('SELECT status, attempts, next_attempt_at, last_error FROM delivered WHERE message_out_id = ?')
        .get('out-retrying') as {
        status: string;
        attempts: number;
        next_attempt_at: string | null;
        last_error: string;
      };
      expect(row.status).toBe('retrying');
      expect(row.attempts).toBe(1);
      expect(row.next_attempt_at).toBeTruthy();
      expect(Date.parse(row.next_attempt_at as string)).toBeGreaterThan(Date.now());
      expect(row.last_error).toContain('Network error calling Telegram sendMessage');
      inDb.close();
      const permanentCalls = recordSpy.mock.calls.filter(
        (c) => (c[0] as { detail: { kind: string } }).detail.kind === 'delivery.permanent-cancelled',
      );
      expect(permanentCalls).toHaveLength(0);
    } finally {
      recordSpy.mockRestore();
    }
  });

  it.each([
    [
      'skips a retrying row before next_attempt_at',
      (inDb: Database.Database) =>
        markDeliveryRetrying(inDb, {
          messageOutId: 'out-state',
          attempts: 1,
          nextAttemptAt: '2999-01-01T00:00:00.000Z',
          lastError: 'NetworkError',
        }),
      0,
    ],
    [
      'retries a legacy failed row instead of filtering it forever',
      (inDb: Database.Database) => markLegacyDeliveryFailed(inDb, 'out-state'),
      1,
    ],
    [
      'does not retry a cancelled row',
      (inDb: Database.Database) => cancelDelivery(inDb, 'out-state', 'operator cancelled'),
      0,
    ],
  ])('%s', async (_label, seedState, expectedCalls) => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-state');

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    seedState(inDb);
    inDb.close();

    let calls = 0;
    setDeliveryAdapter({
      async deliver() {
        calls += 1;
        return 'platform-msg';
      },
    });

    await deliverSessionMessages(session);

    expect(calls).toBe(expectedCalls);
  });

  it('retries a due retrying message, marks it delivered and does not send it again', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-due');

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    markDeliveryRetrying(inDb, {
      messageOutId: 'out-due',
      attempts: 1,
      nextAttemptAt: '2000-01-01T00:00:00.000Z',
      lastError: 'NetworkError',
    });
    inDb.close();

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        return 'platform-msg';
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    expect(callCount).toBe(1);
    const verify = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(verify).get('out-due')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'platform-msg',
      next_attempt_at: null,
      last_error: null,
    });
    expect(getDeliveredIds(verify).has('out-due')).toBe(true);
    verify.close();
  });

  it.each([
    ['prefixes an old plain-text reply on retry', true, 'late hello'],
    ['prefixes a stale user-visible outbox row without retry state', false, 'legacy hello'],
  ])('%s', async (_label, withRetryState, text) => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundWithTimestamp('ag-1', session.id, 'out-delayed-prefix', '2000-01-01 00:00:00', text);

    if (withRetryState) {
      const inDb = new Database(inboundDbPath('ag-1', session.id));
      markDeliveryRetrying(inDb, {
        messageOutId: 'out-delayed-prefix',
        attempts: 1,
        nextAttemptAt: '2000-01-01T00:00:00.000Z',
        lastError: 'NetworkError',
      });
      inDb.close();
    }

    let deliveredContent = '';
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        deliveredContent = content;
        return 'platform-msg';
      },
    });

    await deliverSessionMessages(session);

    expect(JSON.parse(deliveredContent).text).toBe(
      `[延迟送达：这条回复生成于 2000-01-01 08:00，因频道投递失败现在补发]\n\n${text}`,
    );
  });

  it('does not block ask_question retry on duplicate pending question persistence', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertAskQuestionOutbound('ag-1', session.id, 'out-ask-retry', 'question-stable-1');

    let calls = 0;
    setDeliveryAdapter({
      async deliver() {
        calls += 1;
        if (calls === 1) {
          throw new Error('Network error after pending question was persisted');
        }
        return 'platform-question-card';
      },
    });

    await deliverSessionMessages(session);

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    markDeliveryRetrying(inDb, {
      messageOutId: 'out-ask-retry',
      attempts: 1,
      nextAttemptAt: '2000-01-01T00:00:00.000Z',
      lastError: 'Network error after pending question was persisted',
    });
    inDb.close();

    await deliverSessionMessages(session);

    const verify = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(verify).get('out-ask-retry')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'platform-question-card',
    });
    verify.close();
    expect(calls).toBe(2);
  });

  it('does not register an approval-owned card as a pending question', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    createPendingApproval({
      approval_id: 'appr-owned-1',
      session_id: session.id,
      request_id: 'appr-owned-1',
      action: 'ops_alert_silence',
      payload: '{}',
      created_at: new Date().toISOString(),
      agent_group_id: 'ag-1',
      channel_type: 'telegram',
      platform_id: 'telegram:123',
      title: 'Pick one',
      options_json: JSON.stringify([]),
    });
    insertAskQuestionOutbound('ag-1', session.id, 'out-appr-card', 'appr-owned-1');

    setDeliveryAdapter({
      async deliver() {
        return 'platform-approval-card';
      },
    });

    await deliverSessionMessages(session);

    const verify = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveryStates(verify).get('out-appr-card')).toMatchObject({ status: 'delivered' });
    verify.close();
    expect(getPendingQuestion('appr-owned-1')).toBeUndefined();
    insertAskQuestionOutbound('ag-1', session.id, 'out-plain-card', 'question-unowned-1');
    await deliverSessionMessages(session);
    expect(getPendingQuestion('question-unowned-1')).toBeDefined();
  });
});

describe('deliverSessionMessages — PermanentDeliveryError classification', () => {
  it('cancels and emits delivery.permanent-cancelled when adapter throws PermanentDeliveryError', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-perm');

    setDeliveryAdapter({
      async deliver() {
        throw new PermanentDeliveryError('unknown messaging group for telegram/foo (message out-perm)', {
          reason: 'unknown-messaging-group',
          throwSite: 'src/core/delivery/delivery.ts:deliverMessage:unknown-messaging-group',
          errorClass: 'ConfigError',
        });
      },
    });

    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt-test');

    try {
      await deliverSessionMessages(session);

      const inDb = new Database(inboundDbPath('ag-1', session.id));
      const state = getDeliveryStates(inDb).get('out-perm');
      expect(state).toMatchObject({ status: 'cancelled', next_attempt_at: null });
      expect(state?.last_error).toMatch(/^permanent: /);
      inDb.close();

      expect(recordSpy).toHaveBeenCalledTimes(1);
      const arg = recordSpy.mock.calls[0]![0];
      expect(arg.severity).toBe('error');
      expect(arg.detail.kind).toBe('delivery.permanent-cancelled');
      if (arg.detail.kind === 'delivery.permanent-cancelled') {
        expect(arg.detail.reason).toBe('unknown-messaging-group');
        expect(arg.detail.errorClass).toBe('ConfigError');
        expect(arg.detail.throwSite).toBe('src/core/delivery/delivery.ts:deliverMessage:unknown-messaging-group');
        expect(arg.detail.messageId).toBe('out-perm');
        expect(arg.detail.attempts).toBe(1);
      }
    } finally {
      recordSpy.mockRestore();
    }

    let secondCallCount = 0;
    setDeliveryAdapter({
      async deliver() {
        secondCallCount++;
        return 'plat';
      },
    });
    await deliverSessionMessages(session);
    expect(secondCallCount).toBe(0);
  });

  it('cancels with an attempts-exceeded event once a transient failure passes MAX_DELIVERY_ATTEMPTS', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-max');

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    markDeliveryRetrying(inDb, {
      messageOutId: 'out-max',
      attempts: MAX_DELIVERY_ATTEMPTS,
      nextAttemptAt: '2000-01-01T00:00:00.000Z',
      lastError: 'flaky',
    });
    inDb.close();

    setDeliveryAdapter({
      async deliver() {
        throw new Error('still flaky');
      },
    });

    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt-test');
    try {
      await deliverSessionMessages(session);

      const verify = new Database(inboundDbPath('ag-1', session.id));
      const state = getDeliveryStates(verify).get('out-max');
      expect(state?.status).toBe('cancelled');
      expect(state?.next_attempt_at).toBeNull();
      expect(state?.last_error).toMatch(/^attempts-exceeded: /);
      verify.close();

      expect(recordSpy).toHaveBeenCalledTimes(1);
      const arg = recordSpy.mock.calls[0]![0];
      expect(arg.severity).toBe('error');
      if (arg.detail.kind === 'delivery.permanent-cancelled') {
        expect(arg.detail.reason).toBe('attempts-exceeded');
        expect(arg.detail.throwSite).toBe('src/core/delivery/delivery.ts:catch-MAX');
        expect(arg.detail.attempts).toBe(MAX_DELIVERY_ATTEMPTS + 1);
      } else {
        throw new Error('expected delivery.permanent-cancelled kind');
      }
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('still schedules a retry when a failure brings attempts exactly to MAX_DELIVERY_ATTEMPTS', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-boundary');

    const inDb = new Database(inboundDbPath('ag-1', session.id));
    markDeliveryRetrying(inDb, {
      messageOutId: 'out-boundary',
      attempts: MAX_DELIVERY_ATTEMPTS - 1,
      nextAttemptAt: '2000-01-01T00:00:00.000Z',
      lastError: 'flaky',
    });
    inDb.close();

    setDeliveryAdapter({
      async deliver() {
        throw new Error('still flaky');
      },
    });

    await deliverSessionMessages(session);

    const verify = new Database(inboundDbPath('ag-1', session.id));
    const state = getDeliveryStates(verify).get('out-boundary');
    expect(state?.attempts).toBe(MAX_DELIVERY_ATTEMPTS);
    expect(state?.status).toBe('retrying');
    verify.close();
  });
});

describe('deliverSessionMessages — dead-target short-circuit and self-heal', () => {
  it('marks the target dead and cancels (does not retry) when the adapter throws DeadTargetDeliveryError', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-dead-1');

    setDeliveryAdapter({
      async deliver() {
        throw new DeadTargetDeliveryError('Forbidden: bot was blocked by the user', {
          reason: 'telegram-dead-target',
          throwSite: 'src/core/channels/telegram.ts:test',
          errorClass: 'DeadTargetError',
        });
      },
    });

    await deliverSessionMessages(session);

    expect(isDeadTarget('telegram', 'telegram:123')).toBe(true);
    const inDb = new Database(inboundDbPath('ag-1', session.id));
    const state = getDeliveryStates(inDb).get('out-dead-1');
    expect(state?.status).toBe('cancelled');
    inDb.close();
  });

  it('short-circuits a later message to an already-dead target without calling the adapter', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    markDeadTarget('telegram', 'telegram:123', 'pre-marked in test');
    insertOutbound('ag-1', session.id, 'out-dead-2');

    let adapterCalls = 0;
    setDeliveryAdapter({
      async deliver() {
        adapterCalls++;
        return 'plat-should-not-happen';
      },
    });

    await deliverSessionMessages(session);

    expect(adapterCalls).toBe(0);
    const inDb = new Database(inboundDbPath('ag-1', session.id));
    const state = getDeliveryStates(inDb).get('out-dead-2');
    expect(state?.status).toBe('cancelled');
    inDb.close();
  });

  it('still short-circuits well within the 24h probe cooldown (no adapter call)', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    markDeadTarget('telegram', 'telegram:123', 'outage 1h ago');
    getDb()
      .prepare(`UPDATE dead_delivery_targets SET marked_at = ? WHERE channel_type = ? AND platform_id = ?`)
      .run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), 'telegram', 'telegram:123');
    insertOutbound('ag-1', session.id, 'out-dead-cooldown');

    let adapterCalls = 0;
    setDeliveryAdapter({
      async deliver() {
        adapterCalls++;
        return 'plat-should-not-happen';
      },
    });

    await deliverSessionMessages(session);

    expect(adapterCalls).toBe(0);
    expect(isDeadTarget('telegram', 'telegram:123')).toBe(true);
  });

  it('lets a probe attempt through once the 24h cooldown elapses, and self-heals on success', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    markDeadTarget('telegram', 'telegram:123', 'outage 25h ago (resolved since)');
    getDb()
      .prepare(`UPDATE dead_delivery_targets SET marked_at = ? WHERE channel_type = ? AND platform_id = ?`)
      .run(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), 'telegram', 'telegram:123');
    insertOutbound('ag-1', session.id, 'out-dead-probe');

    let adapterCalls = 0;
    setDeliveryAdapter({
      async deliver() {
        adapterCalls++;
        return 'plat-ok';
      },
    });

    await deliverSessionMessages(session);

    expect(adapterCalls).toBe(1);
    expect(isDeadTarget('telegram', 'telegram:123')).toBe(false);
  });
  it('keeps the original mark while messages keep arriving, so the probe still goes out after 24h', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const start = Date.parse('2026-10-26T00:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      markDeadTarget('telegram', 'telegram:123', 'Forbidden: bot was blocked by the user');
      const marked = getDeadTarget('telegram', 'telegram:123');

      let adapterCalls = 0;
      setDeliveryAdapter({
        async deliver() {
          adapterCalls++;
          return 'plat-ok';
        },
      });

      for (let hour = 1; hour < 24; hour++) {
        vi.setSystemTime(start + hour * 60 * 60 * 1000);
        insertOutbound('ag-1', session.id, `out-dead-hourly-${hour}`);
        await deliverSessionMessages(session);
      }
      expect(adapterCalls).toBe(0);
      expect(getDeadTarget('telegram', 'telegram:123')).toEqual(marked);

      vi.setSystemTime(start + 24 * 60 * 60 * 1000);
      insertOutbound('ag-1', session.id, 'out-dead-hourly-probe');
      await deliverSessionMessages(session);

      expect(adapterCalls).toBe(1);
      expect(isDeadTarget('telegram', 'telegram:123')).toBe(false);
      const inDb = new Database(inboundDbPath('ag-1', session.id));
      const states = getDeliveryStates(inDb);
      expect(states.get('out-dead-hourly-1')?.status).toBe('cancelled');
      expect(states.get('out-dead-hourly-probe')?.status).toBe('delivered');
      inDb.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts the cooldown when the probe fails, and sends only one probe per drain', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    markDeadTarget('telegram', 'telegram:123', 'outage 25h ago');
    const staleMark = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    getDb()
      .prepare(`UPDATE dead_delivery_targets SET marked_at = ? WHERE channel_type = ? AND platform_id = ?`)
      .run(staleMark, 'telegram', 'telegram:123');
    insertOutbound('ag-1', session.id, 'out-dead-probe-fail-1');
    insertOutbound('ag-1', session.id, 'out-dead-probe-fail-2');

    let adapterCalls = 0;
    setDeliveryAdapter({
      async deliver() {
        adapterCalls++;
        throw new DeadTargetDeliveryError('Forbidden: bot was kicked from the group chat', {
          reason: 'telegram-dead-target',
          throwSite: 'src/core/channels/telegram.ts:test',
          errorClass: 'DeadTargetError',
        });
      },
    });

    await deliverSessionMessages(session);

    expect(adapterCalls).toBe(1);
    const row = getDeadTarget('telegram', 'telegram:123');
    expect(row?.marked_at).not.toBe(staleMark);
    expect(Date.now() - Date.parse(row!.marked_at)).toBeLessThan(60 * 1000);
    expect(row?.reason).toContain('kicked');
    const inDb = new Database(inboundDbPath('ag-1', session.id));
    const states = getDeliveryStates(inDb);
    expect(states.get('out-dead-probe-fail-1')?.status).toBe('cancelled');
    expect(states.get('out-dead-probe-fail-2')?.status).toBe('cancelled');
    inDb.close();
  });
});

describe('deliverSessionMessages — channel segmentation and part receipts', () => {
  it('lets an adapter resume its real platform calls after the second call fails', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-adapter-subcalls');

    const actualCalls: string[] = [];
    let failSecond = true;
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, _content, _files, receiptController) {
        const send = (body: string) =>
          sendPlatformCallWithReceipt(
            receiptController,
            { kind: 'test-platform.sendMessage', content: JSON.stringify({ body }) },
            async () => {
              actualCalls.push(body);
              if (body === 'second' && failSecond) {
                failSecond = false;
                throw new Error('second real platform call failed');
              }
              return `platform-${body}`;
            },
          );
        const firstId = await send('first');
        await send('second');
        return firstId;
      },
    });

    await deliverSessionMessages(session);
    const retryDb = new Database(inboundDbPath('ag-1', session.id));
    retryDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('out-adapter-subcalls');
    retryDb.close();

    await deliverSessionMessages(session);

    expect(actualCalls).toEqual(['first', 'second', 'second']);
    const verifyDb = new Database(inboundDbPath('ag-1', session.id));
    expect(getDeliveredIds(verifyDb).has('out-adapter-subcalls')).toBe(true);
    verifyDb.close();
  });

  it('does not skip new content when an adapter changes its platform-call presentation plan', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-adapter-plan-change');

    let plan = ['stable-prefix', 'tail'];
    let failTail = true;
    const actualCalls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, _content, _files, receiptController) {
        let firstId: string | undefined;
        for (const body of plan) {
          const id = await sendPlatformCallWithReceipt(
            receiptController,
            { kind: 'test-platform.sendMessage', content: JSON.stringify({ body }) },
            async () => {
              actualCalls.push(body);
              if (body === 'tail' && failTail) {
                failTail = false;
                throw new Error('tail failed after stable prefix');
              }
              return `platform-${body}`;
            },
          );
          firstId ??= id;
        }
        return firstId;
      },
    });

    await deliverSessionMessages(session);
    plan = ['new-prefix', 'stable-prefix', 'tail'];
    const retryDb = new Database(inboundDbPath('ag-1', session.id));
    retryDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('out-adapter-plan-change');
    retryDb.close();

    await deliverSessionMessages(session);

    expect(actualCalls).toEqual(['stable-prefix', 'tail', 'new-prefix', 'tail']);
  });

  it('resumes after the last accepted chunk instead of resending the successful prefix', async () => {
    registerChannelAdapter('cap-resume-channel', {
      factory: () => null,
      capabilities: { maxMessageLength: 50, lengthUnit: 'utf16' },
    });
    createAgentGroup({
      id: 'ag-cap-resume',
      name: 'Cap Resume Agent',
      folder: 'cap-resume-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-cap-resume',
      channel_type: 'cap-resume-channel',
      platform_id: 'cap-resume-chat',
      name: 'Cap Resume Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    const { session } = resolveSession('ag-cap-resume', 'mg-cap-resume', null, 'shared');
    const longText = Array.from({ length: 6 }, (_, i) => `Resume ${i}: ${'z'.repeat(20)}`).join('\n\n');
    const outDb = new Database(outboundDbPath('ag-cap-resume', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, datetime('now'), 'chat', 'cap-resume-chat', 'cap-resume-channel', ?)`,
      )
      .run('out-cap-resume', JSON.stringify({ text: longText }));
    outDb.close();

    const actualPlatformCalls: string[] = [];
    let failSecondCall = true;
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        actualPlatformCalls.push((JSON.parse(content) as { text: string }).text);
        if (failSecondCall && actualPlatformCalls.length === 2) {
          failSecondCall = false;
          throw new Error('second chunk transport failed');
        }
        return `platform-${actualPlatformCalls.length}`;
      },
    });

    await deliverSessionMessages(session);
    const acceptedFirstChunk = actualPlatformCalls[0];
    const retryDb = new Database(inboundDbPath('ag-cap-resume', session.id));
    retryDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('out-cap-resume');
    retryDb.close();

    await deliverSessionMessages(session);
    expect(actualPlatformCalls.filter((text) => text === acceptedFirstChunk)).toHaveLength(1);
    const verifyDb = new Database(inboundDbPath('ag-cap-resume', session.id));
    expect(getDeliveredIds(verifyDb).has('out-cap-resume')).toBe(true);
    verifyDb.close();
  });

  it('does not confuse an accepted optional prefix with different content on retry', async () => {
    registerChannelAdapter('cap-changing-plan-channel', {
      factory: () => null,
      capabilities: { maxMessageLength: 50, lengthUnit: 'utf16' },
    });
    createAgentGroup({
      id: 'ag-cap-changing',
      name: 'Changing Plan Agent',
      folder: 'cap-changing-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-cap-changing',
      channel_type: 'cap-changing-plan-channel',
      platform_id: 'cap-changing-chat',
      name: 'Changing Plan Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    const { session } = resolveSession('ag-cap-changing', 'mg-cap-changing', null, 'shared');
    const firstPlan = Array.from({ length: 6 }, (_, i) => `Original ${i}: ${'a'.repeat(20)}`).join('\n\n');
    const secondPlan = Array.from({ length: 6 }, (_, i) => `Replacement ${i}: ${'b'.repeat(20)}`).join('\n\n');
    const outDbPath = outboundDbPath('ag-cap-changing', session.id);
    const outDb = new Database(outDbPath);
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, datetime('now'), 'chat', 'cap-changing-chat', 'cap-changing-plan-channel', ?)`,
      )
      .run('out-cap-changing', JSON.stringify({ text: firstPlan }));
    outDb.close();

    const calls: string[] = [];
    let failSecond = true;
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        const text = (JSON.parse(content) as { text: string }).text;
        calls.push(text);
        if (failSecond && calls.length === 2) {
          failSecond = false;
          throw new Error('later call failed after optional prefix');
        }
        return `platform-changing-${calls.length}`;
      },
    });

    await deliverSessionMessages(session);
    const changedOutDb = new Database(outDbPath);
    changedOutDb
      .prepare('UPDATE messages_out SET content = ? WHERE id = ?')
      .run(JSON.stringify({ text: secondPlan }), 'out-cap-changing');
    changedOutDb.close();
    const retryDb = new Database(inboundDbPath('ag-cap-changing', session.id));
    retryDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('out-cap-changing');
    retryDb.close();

    await deliverSessionMessages(session);

    expect(calls.slice(2).join('\n')).toContain('Replacement 0');
  });

  it('splits an over-length chat text into multiple deliver() calls when the channel declares capabilities', async () => {
    registerChannelAdapter('cap-test-channel', {
      factory: () => null,
      capabilities: { maxMessageLength: 50, lengthUnit: 'utf16' },
    });

    createAgentGroup({ id: 'ag-cap', name: 'Cap Agent', folder: 'cap-agent', created_at: now() });
    createMessagingGroup({
      id: 'mg-cap',
      channel_type: 'cap-test-channel',
      platform_id: 'cap-chan-1',
      name: 'Cap Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    const { session } = resolveSession('ag-cap', 'mg-cap', null, 'shared');

    const longText = Array.from({ length: 6 }, (_, i) => `Paragraph ${i}: ${'x'.repeat(20)}`).join('\n\n');
    const db = new Database(outboundDbPath('ag-cap', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'cap-chan-1', 'cap-test-channel', ?)`,
    ).run('out-cap-1', JSON.stringify({ text: longText }));
    db.close();

    const deliveredChunks: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        deliveredChunks.push((JSON.parse(content) as { text: string }).text);
        return `plat-${deliveredChunks.length}`;
      },
    });

    await deliverSessionMessages(session);

    expect(deliveredChunks.length).toBeGreaterThan(1);
    for (const chunk of deliveredChunks) expect(chunk.length).toBeLessThanOrEqual(50);
    expect(deliveredChunks.join('')).toContain('Paragraph 0');
    expect(deliveredChunks.join('')).toContain('Paragraph 5');

    const inDb = new Database(inboundDbPath('ag-cap', session.id));
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-cap-1')).toBe(true);
  });

  it('does not split when the channel has no registered capabilities', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const longText = 'y'.repeat(5000);
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
    ).run('out-nocap-1', JSON.stringify({ text: longText }));
    db.close();

    let callCount = 0;
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        callCount++;
        expect((JSON.parse(content) as { text: string }).text).toBe(longText);
        return 'plat-1';
      },
    });

    await deliverSessionMessages(session);
    expect(callCount).toBe(1);
  });
});

describe('deliverSessionMessages — learning delivery', () => {
  it('resumes state commit from a visible delivery receipt without sending the lesson again', async () => {
    const { session, inboundId } = seedReadyLearningReply('Atomic lesson text.');
    const frontier = getDb()
      .prepare('SELECT episode_version FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(learningCourseKey(session), 'owner') as { episode_version: number };
    const update = {
      event: 'teaching_delivered',
      expected_episode_version: frontier.episode_version,
      delivery: { kind: 'teaching', summary: 'Atomic lesson.', goal_ids: ['O3-distinctions'] },
    };
    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb
      .prepare('UPDATE messages_out SET content = ? WHERE id = ?')
      .run(
        JSON.stringify({ type: 'learning_turn', text: 'Atomic lesson text.', learning_turn: { state_update: update } }),
        'ready-reply-out',
      );
    outDb.close();
    getDb()
      .prepare(
        `INSERT INTO learning_delivery_ledger
           (operation_id, visible_message_out_id, course_key, learner_key, actor_user_id,
            session_id, in_reply_to, state_event, delivery_json, visible_status,
            state_status, platform_message_id, provenance, prepared_at, delivered_at, created_at)
         VALUES (?, ?, ?, 'owner', 'telegram:1', ?, ?, 'teaching_delivered', ?,
                 'delivered', 'pending', 'telegram-already-accepted', 'runtime', ?, ?, ?)`,
      )
      .run(
        'ready-reply-out',
        'ready-reply-out',
        learningCourseKey(session),
        session.id,
        inboundId,
        JSON.stringify({ update, delivery: update.delivery }),
        now(),
        now(),
        now(),
      );
    const deliver = vi.fn(async () => 'must-not-send');
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session);

    expect(deliver).not.toHaveBeenCalled();
    expect(
      getDb()
        .prepare('SELECT visible_status, state_status FROM learning_delivery_ledger WHERE operation_id = ?')
        .get('ready-reply-out'),
    ).toEqual({ visible_status: 'delivered', state_status: 'committed' });
    expect(
      getDb()
        .prepare('SELECT episode_version, last_delivery_json FROM learning_frontiers WHERE course_key = ?')
        .get(learningCourseKey(session)),
    ).toMatchObject({ episode_version: frontier.episode_version + 1 });
    const inDb = openInboundDb(session.agent_group_id, session.id);
    expect(getDeliveryStates(inDb).get('ready-reply-out')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'telegram-already-accepted',
    });
    inDb.close();
  });

  it('commits a learning turn in one preflight attempt despite a stale advisory episode_version', async () => {
    const { session } = seedReadyLearningReply('Atomic lesson text.');
    const frontier = getDb()
      .prepare('SELECT episode_version FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(learningCourseKey(session), 'owner') as { episode_version: number };
    const update = {
      event: 'teaching_delivered',
      expected_episode_version: frontier.episode_version + 5,
      delivery: { kind: 'teaching', summary: 'Atomic lesson.', goal_ids: ['O3-distinctions'] },
    };
    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb
      .prepare('UPDATE messages_out SET content = ? WHERE id = ?')
      .run(
        JSON.stringify({ type: 'learning_turn', text: 'Atomic lesson text.', learning_turn: { state_update: update } }),
        'ready-reply-out',
      );
    outDb.close();

    const preflightSpy = vi.spyOn(learningStoreModule, 'prepareLearningStateCompletion');
    const deliver = vi.fn(
      async (_channelType: string, _platformId: string, _threadId: string | null, _kind: string, _content: string) =>
        'tg-learning-turn-1',
    );
    setDeliveryAdapter({ deliver });

    try {
      await deliverSessionMessages(session);

      expect(preflightSpy).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0]?.[4]).toContain('Atomic lesson text.');
      expect(
        getDb()
          .prepare('SELECT visible_status, state_status FROM learning_delivery_ledger WHERE operation_id = ?')
          .get('ready-reply-out'),
      ).toEqual({ visible_status: 'delivered', state_status: 'committed' });
      expect(
        getDb()
          .prepare('SELECT episode_version FROM learning_frontiers WHERE course_key = ?')
          .get(learningCourseKey(session)),
      ).toMatchObject({ episode_version: frontier.episode_version + 1 });
      const inDb = openInboundDb(session.agent_group_id, session.id);
      expect(getDeliveryStates(inDb).get('ready-reply-out')).toMatchObject({ status: 'delivered' });
      inDb.close();
    } finally {
      preflightSpy.mockRestore();
    }
  });

  it('permanently cancels an invalid internal learning command instead of retrying it', async () => {
    const { session, inboundId } = seedFeedbackDueLearningEpisode();
    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out
           (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'learning_command', 'telegram:456', 'telegram', ?)`,
      )
      .run(
        'invalid-learning-command',
        inboundId,
        JSON.stringify({
          type: 'update_learning_state',
          update: {
            event: 'teaching_delivered',
            expected_episode_version: 2,
            delivery: { kind: 'teaching', summary: '' },
          },
        }),
      );
    outDb.close();

    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt-test');
    try {
      await deliverSessionMessages(session);

      const inDb = openInboundDb(session.agent_group_id, session.id);
      expect(getDeliveryStates(inDb).get('invalid-learning-command')).toMatchObject({
        status: 'cancelled',
        attempts: 0,
        next_attempt_at: null,
      });

      const permanentCall = recordSpy.mock.calls.find(
        (c) => (c[0] as { detail: { kind: string } }).detail.kind === 'delivery.permanent-cancelled',
      );
      expect(permanentCall).toBeDefined();
      const detail = permanentCall![0].detail as Record<string, unknown>;
      expect(detail).toMatchObject({
        reason: 'learning-command-rejected',
        underlyingReason: 'learning-state-update-invalid',
        operationType: 'update_learning_state',
        operationId: 'invalid-learning-command',
        courseKey: learningCourseKey(session),
      });
      expect(detail.preconditionObserved).toBeUndefined();
      expect(detail.preconditionRequired).toBeUndefined();

      const notice = inDb
        .prepare('SELECT content, trigger FROM messages_in WHERE id = ?')
        .get('learning-delivery-cancelled:invalid-learning-command') as
        { content: string; trigger: number } | undefined;
      expect(notice).toBeDefined();
      expect(notice?.trigger).toBe(0);
      expect(JSON.parse(notice!.content)).toMatchObject({
        type: 'learning_delivery_cancelled',
        operation_id: 'invalid-learning-command',
        content_type: 'update_learning_state',
      });
      inDb.close();
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('starts a runtime course once and routes the synthetic wake from the authenticated inbound turn', async () => {
    createAgentGroup({
      id: 'course-delivery',
      name: 'Course delivery',
      folder: 'course-delivery',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-course-delivery',
      channel_type: 'telegram',
      platform_id: 'telegram:321',
      name: 'Course delivery chat',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    getDb()
      .prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('course-delivery', 'Course delivery', 'front', 'course-delivery', now());
    getDb()
      .prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES ('telegram:1', 'telegram', 'Owner', ?)")
      .run(now());
    getDb()
      .prepare(
        `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at)
         VALUES ('telegram:1', 'owner', NULL, NULL, ?)`,
      )
      .run(now());

    const groupDir = `${TEST_DIR}/groups/course-delivery`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/learning-domain.json`,
      JSON.stringify({
        schema_version: 1,
        id: 'course-delivery',
        adapter_version: 'runtime-v1',
        label: 'Course delivery',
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
      }),
      'utf8',
    );

    const { session } = resolveLogicalChannelSession(
      'course-delivery',
      'course-delivery',
      'mg-course-delivery',
      'telegram:321:44',
    );
    const inboundId = 'course-confirmation-turn';
    const inDb = openInboundDb(session.agent_group_id, session.id);
    insertMessage(inDb, {
      id: inboundId,
      kind: 'chat',
      timestamp: now(),
      platformId: 'telegram:321',
      channelType: 'telegram',
      threadId: 'telegram:321:44',
      content: JSON.stringify({ sender: { user_id: 'telegram:1' }, text: 'Yes, start the course.' }),
      processAfter: null,
      recurrence: null,
      authenticatedActorUserId: 'telegram:1',
    });
    inDb.close();

    const enqueue = (id: string, update: Record<string, unknown>) => {
      const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
      outDb
        .prepare(
          `INSERT INTO messages_out
             (id, in_reply_to, timestamp, kind, platform_id, channel_type, thread_id, content)
           VALUES (?, ?, ?, 'learning_command', 'telegram:forged', 'telegram', 'telegram:forged:999', ?)`,
        )
        .run(
          id,
          inboundId,
          new Date(Date.now() + Number(id.at(-1)) * 1000).toISOString(),
          JSON.stringify({ type: 'update_learning_course', update }),
        );
      outDb.close();
    };

    enqueue('course-command-1', {
      action: 'save_draft',
      expected_course_version: 0,
      purpose: 'Understand vector-index trade-offs',
      outcomes: [{ id: 'compare-indexes', description: 'Compare graph and partition indexes.' }],
      main_path: [{ id: 'foundations', label: 'Foundations' }],
    });
    await deliverSessionMessages(session);
    enqueue('course-command-2', { action: 'request_start', expected_course_version: 1 });
    await deliverSessionMessages(session);
    vi.mocked(wakeContainer)
      .mockRejectedValueOnce(new Error('simulated first wake interruption'))
      .mockRejectedValueOnce(new Error('simulated recovery wake interruption'));
    enqueue('course-command-3', { action: 'start', expected_course_version: 2 });
    await deliverSessionMessages(session);

    expect(getLearningCourse('course-delivery', 'owner')).toMatchObject({ status: 'active', version: 3 });
    const startedDb = openInboundDb(session.agent_group_id, session.id);
    const startRows = startedDb
      .prepare(
        `SELECT id, platform_id, channel_type, thread_id, content
           FROM messages_in WHERE id = 'learning-course-start:course-command-3'`,
      )
      .all() as Array<{
      id: string;
      platform_id: string;
      channel_type: string;
      thread_id: string;
      content: string;
    }>;
    startedDb.close();
    expect(startRows).toHaveLength(1);
    expect(startRows[0]).toMatchObject({
      platform_id: 'telegram:321',
      channel_type: 'telegram',
      thread_id: 'telegram:321:44',
    });
    expect(JSON.parse(startRows[0].content)).toMatchObject({
      type: 'learning_course_start',
      course_key: 'course-delivery',
      course_version: 3,
    });

    const interruptedDb = openInboundDb(session.agent_group_id, session.id);
    expect(getDeliveryStates(interruptedDb).get('course-command-3')).toMatchObject({
      status: 'retrying',
      attempts: 1,
    });
    interruptedDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('course-command-3');
    interruptedDb.close();

    await deliverSessionMessages(session);
    const secondInterruptedDb = openInboundDb(session.agent_group_id, session.id);
    expect(getDeliveryStates(secondInterruptedDb).get('course-command-3')).toMatchObject({
      status: 'retrying',
      attempts: 2,
    });
    secondInterruptedDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('course-command-3');
    secondInterruptedDb.close();

    await deliverSessionMessages(session);
    expect(getLearningCourse('course-delivery', 'owner')).toMatchObject({ status: 'active', version: 3 });
    const replayDb = openInboundDb(session.agent_group_id, session.id);
    expect(
      replayDb
        .prepare("SELECT COUNT(*) AS count FROM messages_in WHERE id = 'learning-course-start:course-command-3'")
        .get(),
    ).toEqual({ count: 1 });
    expect(getDeliveryStates(replayDb).get('course-command-3')).toMatchObject({ status: 'delivered', attempts: 2 });
    replayDb.close();
    expect(wakeContainer).toHaveBeenCalledTimes(3);
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM learning_course_revisions WHERE action = 'start'").get(),
    ).toEqual({ count: 1 });

    const staleInboundDb = openInboundDb(session.agent_group_id, session.id);
    insertMessage(staleInboundDb, {
      id: 'course-old-plan-turn',
      kind: 'chat',
      timestamp: now(),
      platformId: 'telegram:321',
      channelType: 'telegram',
      threadId: 'telegram:321:44',
      content: JSON.stringify({ sender: { user_id: 'telegram:1' }, text: 'Continue the old plan.' }),
      processAfter: null,
      recurrence: null,
      authenticatedActorUserId: 'telegram:1',
    });
    insertMessage(staleInboundDb, {
      id: 'course-new-plan-direction',
      kind: 'chat',
      timestamp: now(),
      platformId: 'telegram:321',
      channelType: 'telegram',
      threadId: 'telegram:321:44',
      content: JSON.stringify({ sender: { user_id: 'telegram:1' }, text: 'Change the course emphasis now.' }),
      processAfter: null,
      recurrence: null,
      authenticatedActorUserId: 'telegram:1',
    });
    staleInboundDb.close();

    const captureAddress = testDeliveryCaptureAddress('123e4567-e89b-42d3-a456-426614174000');
    registerTestDeliveryCapture(captureAddress, 'course-old-plan-turn');
    const staleOutDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    staleOutDb
      .prepare(
        `INSERT INTO messages_out
           (id, in_reply_to, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES (?, 'course-old-plan-turn', datetime('now'), 'chat', ?, ?, ?, ?)`,
      )
      .run(
        'course-stale-live',
        'telegram:321',
        'telegram',
        'telegram:321:44',
        JSON.stringify({ text: 'Old-plan teaching must not arrive.' }),
      );
    staleOutDb
      .prepare(
        `INSERT INTO messages_out
           (id, in_reply_to, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES (?, 'course-old-plan-turn', datetime('now'), 'chat', ?, ?, NULL, ?)`,
      )
      .run(
        'course-stale-capture',
        captureAddress.platformId,
        captureAddress.channelType,
        JSON.stringify({ markdown: 'Old-plan captured teaching must not count as a reply.' }),
      );
    staleOutDb.close();

    markDeadTarget('telegram', 'telegram:321', 'known dead target must not self-heal without a real send');
    const staleAdapter = vi.fn(async () => 'must-not-send');
    setDeliveryAdapter({ deliver: staleAdapter });
    await deliverSessionMessages(session);

    expect(staleAdapter).not.toHaveBeenCalled();
    expect(isDeadTarget('telegram', 'telegram:321')).toBe(true);
    const suppressedDb = openInboundDb(session.agent_group_id, session.id);
    expect(getDeliveryStates(suppressedDb).get('course-stale-live')).toMatchObject({
      status: 'delivered',
      platform_message_id: STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
    });
    expect(getDeliveryStates(suppressedDb).get('course-stale-capture')).toMatchObject({
      status: 'delivered',
      platform_message_id: STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
    });
    suppressedDb.close();
    expect(
      getDb()
        .prepare('SELECT COUNT(*) AS count FROM learning_handoffs WHERE message_out_id IN (?, ?)')
        .get('course-stale-live', 'course-stale-capture'),
    ).toEqual({ count: 0 });
    expect(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS count FROM runtime_events
            WHERE kind = 'delivery.test-captured'
              AND json_extract(detail_json, '$.messageId') = 'course-stale-capture'`,
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS count FROM runtime_events
            WHERE kind = 'delivery.delivered'
              AND json_extract(detail_json, '$.messageId') IN ('course-stale-live', 'course-stale-capture')`,
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('still delivers a reply the learner interrupted with another message of their own', async () => {
    const { session } = seedFeedbackDueLearningEpisode();
    const inDb = openInboundDb(session.agent_group_id, session.id);
    insertMessage(inDb, {
      id: 'learner-nudge',
      kind: 'chat',
      timestamp: now(),
      platformId: 'telegram:456',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ sender: { user_id: 'telegram:1' }, text: '继续下一讲' }),
      processAfter: null,
      recurrence: null,
      authenticatedActorUserId: 'telegram:1',
    });
    inDb.close();
    let sends = 0;
    setDeliveryAdapter({
      async deliver() {
        sends += 1;
        return 'telegram-msg-1';
      },
    });

    await deliverSessionMessages(session);

    expect(sends).toBe(1);
    const deliveredDb = openInboundDb(session.agent_group_id, session.id);
    expect(getDeliveryStates(deliveredDb).get('feedback-out')).toMatchObject({ status: 'delivered' });
    deliveredDb.close();
  });

  it('rejects a forged in-reply-to that points at an older authorized learner turn', async () => {
    const { session } = seedFeedbackDueLearningEpisode();
    const inDb = openInboundDb(session.agent_group_id, session.id);
    insertMessage(inDb, {
      id: 'newer-non-owner-turn',
      kind: 'chat',
      timestamp: now(),
      platformId: 'telegram:456',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ sender: { user_id: 'telegram:2' }, text: 'newer turn' }),
      processAfter: null,
      recurrence: null,
      authenticatedActorUserId: 'telegram:2',
    });
    inDb.close();
    let sends = 0;
    setDeliveryAdapter({
      async deliver() {
        sends += 1;
        return 'must-not-send';
      },
    });

    await deliverSessionMessages(session);

    expect(sends).toBe(0);
    expect(
      getDb()
        .prepare('SELECT episode_phase, active_activity_id FROM learning_frontiers WHERE learner_key = ?')
        .get('owner'),
    ).toEqual({ episode_phase: 'feedback_due', active_activity_id: 'activity-one' });
  });

  it('keeps feedback_due on delivery failure and completes only after the same feedback is accepted', async () => {
    const { session } = seedFeedbackDueLearningEpisode();
    let attempts = 0;
    let acceptedContent: Record<string, unknown> | null = null;
    setDeliveryAdapter({
      async deliver() {
        attempts += 1;
        throw new Error('simulated Telegram outage');
      },
    });

    await deliverSessionMessages(session);
    expect(attempts).toBe(1);
    expect(
      getDb()
        .prepare('SELECT episode_phase, active_activity_id FROM learning_frontiers WHERE learner_key = ?')
        .get('owner'),
    ).toEqual({ episode_phase: 'feedback_due', active_activity_id: 'activity-one' });

    const retryDb = openInboundDb(session.agent_group_id, session.id);
    retryDb
      .prepare("UPDATE delivered SET next_attempt_at = datetime('now', '-1 second') WHERE message_out_id = ?")
      .run('feedback-out');
    retryDb.close();
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, rawContent) {
        attempts += 1;
        acceptedContent = JSON.parse(rawContent) as Record<string, unknown>;
        return 'telegram-feedback-1';
      },
    });

    await deliverSessionMessages(session);
    expect(attempts).toBe(2);
    expect(
      getDb()
        .prepare('SELECT episode_phase, active_activity_id FROM learning_frontiers WHERE learner_key = ?')
        .get('owner'),
    ).toEqual({ episode_phase: 'ready', active_activity_id: null });
    const transition = getDb()
      .prepare(
        "SELECT metadata_json FROM learning_state_transitions WHERE event = 'feedback_delivered' AND activity_id = ?",
      )
      .get('activity-one') as { metadata_json: string };
    expect(JSON.parse(transition.metadata_json)).toMatchObject({
      actor_user_id: 'telegram:1',
      feedback_message_id: 'feedback-out',
    });
    expect(acceptedContent).toMatchObject({
      text: 'Specific learner-visible feedback.',
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ text: '懂了，下一讲' })]),
      ]),
    });
    expect(
      getDb()
        .prepare(
          `SELECT h.status, h.episode_version, h.platform_message_id,
                  f.episode_version AS current_episode_version
             FROM learning_handoffs h
             JOIN learning_frontiers f
               ON f.course_key = h.course_key AND f.learner_key = h.learner_key
            WHERE h.message_out_id = ?`,
        )
        .get('feedback-out'),
    ).toEqual({
      status: 'pending',
      episode_version: 3,
      current_episode_version: 3,
      platform_message_id: 'telegram-feedback-1',
    });
  });
});

describe('deliverSessionMessages — destination authorization and test capture', () => {
  it('captures a trusted inject-test reply without calling a channel adapter', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const address = testDeliveryCaptureAddress('123e4567-e89b-42d3-a456-426614174000');
    registerTestDeliveryCapture(address, 'cli-inbound-1');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out
           (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'chat', ?, ?, ?)`,
      )
      .run(
        'out-captured',
        'cli-inbound-1:ag-1',
        address.platformId,
        address.channelType,
        JSON.stringify({ text: 'probe reply' }),
      );
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'must-not-send';
      },
    });

    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0);
    const inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(inDb).get('out-captured')?.status).toBe('delivered');
    inDb.close();
    const event = getDb()
      .prepare("SELECT detail_json FROM runtime_events WHERE kind = 'delivery.test-captured' LIMIT 1")
      .get() as { detail_json: string } | undefined;
    expect(event).toBeDefined();
  });

  it('cancels a reserved-address reply whose capture grant has expired', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const address = testDeliveryCaptureAddress('123e4567-e89b-42d3-a456-426614174000');
    registerTestDeliveryCapture(address, 'cli-inbound-1', Date.now() - TEST_DELIVERY_CAPTURE_TTL_MS - 1);

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out
           (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'chat', ?, ?, ?)`,
      )
      .run(
        'out-capture-expired',
        'cli-inbound-1:ag-1',
        address.platformId,
        address.channelType,
        JSON.stringify({ text: 'reply after the grant expired' }),
      );
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'must-not-send';
      },
    });

    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0);
    const inDb = openInboundDb('ag-1', session.id);
    const state = getDeliveryStates(inDb).get('out-capture-expired');
    inDb.close();
    expect(state?.status).toBe('cancelled');
    expect(state?.attempts ?? 0).toBeLessThanOrEqual(1);
  });

  it('does not capture a reserved address whose inbound binding does not match', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const address = testDeliveryCaptureAddress('123e4567-e89b-42d3-a456-426614174000');
    registerTestDeliveryCapture(address, 'cli-inbound-1');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out
           (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'chat', ?, ?, ?)`,
      )
      .run(
        'out-capture-mismatch',
        'other-inbound',
        address.platformId,
        address.channelType,
        JSON.stringify({ text: 'must not disappear silently' }),
      );
    outDb.close();

    setDeliveryAdapter({
      async deliver() {
        return 'must-not-send';
      },
    });
    await deliverSessionMessages(session);

    const inDb = openInboundDb('ag-1', session.id);
    const state = getDeliveryStates(inDb).get('out-capture-mismatch');
    inDb.close();
    expect(state?.status).toBe('cancelled');
    expect(state?.last_error).toContain('unknown messaging group');
  });

  it('cancels delivery to an unauthorized channel destination without calling the adapter', async () => {
    seedAgentAndChannel();

    createMessagingGroup({
      id: 'mg-2',
      channel_type: 'discord',
      platform_id: 'discord:456',
      name: 'Unauthorized Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, datetime('now'), 'chat', 'discord:456', 'discord', ?)`,
      )
      .run('out-unauth', JSON.stringify({ text: 'sneaky' }));
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0);
    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    const state = getDeliveryStates(inDb).get('out-unauth');
    inDb.close();
    expect(delivered.has('out-unauth')).toBe(true);
    expect(state).toMatchObject({ status: 'cancelled' });
    expect(state?.last_error).toContain('unauthorized channel destination');
  });

  function queueRowToSecondWiredChat(): ReturnType<typeof resolveSession>['session'] {
    seedAgentAndChannel();
    createMessagingGroup({
      id: 'mg-2',
      channel_type: 'telegram',
      platform_id: 'telegram:456',
      name: 'Second Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    getDb()
      .prepare(
        `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
         VALUES ('ag-1', 'second', 'channel', 'mg-2', ?)`,
      )
      .run(now());
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES ('out-second', datetime('now'), 'chat', 'telegram:456', 'telegram', ?)`,
      )
      .run(JSON.stringify({ text: 'to the second chat' }));
    outDb.close();
    return session;
  }

  it('delivers to another chat the group has a destination for when the group has no destination scope', async () => {
    const session = queueRowToSecondWiredChat();
    const deliver = vi.fn().mockResolvedValue('plat-msg');
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session);

    expect(deliver.mock.calls.map((call) => call[1])).toEqual(['telegram:456']);
    const inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(inDb).get('out-second')?.status).toBe('delivered');
    inDb.close();
  });

  it('cancels a queued row to another chat once the group may answer only its origin chat', async () => {
    const session = queueRowToSecondWiredChat();
    saveGroupConfig({
      agentGroupId: 'ag-1',
      patch: { destinationScope: 'origin' },
      actor: 'test',
      source: 'test',
      reason: 'answer only the origin chat',
      operationId: 'scope-origin-1',
      expectedRevisionId: getCurrentGroupConfigRevisionId('ag-1'),
    });
    const deliver = vi.fn().mockResolvedValue('plat-msg');
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session);

    expect(deliver).not.toHaveBeenCalled();
    const inDb = openInboundDb('ag-1', session.id);
    const state = getDeliveryStates(inDb).get('out-second');
    inDb.close();
    expect(state).toMatchObject({ status: 'cancelled' });
    expect(state?.last_error).toContain('unauthorized channel destination');
  });
});

describe('deliverSessionMessages — rows owned by extension delivery policies', () => {
  it('routes an agent-channel row to the target agent without a channel adapter', async () => {
    seedAgentAndChannel();
    createAgentGroup({ id: 'ag-peer', name: 'Peer', folder: 'peer-agent', created_at: now() });
    getDb()
      .prepare(
        `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
         VALUES ('ag-1', 'peer', 'agent', 'ag-peer', ?)`,
      )
      .run(now());
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES ('out-a2a', datetime('now'), 'chat', 'ag-peer', 'agent', ?)`,
      )
      .run(JSON.stringify({ text: 'hello peer' }));
    outDb.close();
    const deliver = vi.fn();
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session);

    expect(deliver).not.toHaveBeenCalled();
    const inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(inDb).get('out-a2a')?.status).toBe('delivered');
    inDb.close();
    const [target] = getSessionsByAgentGroup('ag-peer');
    const targetDb = new Database(inboundDbPath('ag-peer', target.id), { readonly: true });
    const rows = targetDb
      .prepare('SELECT channel_type, platform_id, source_session_id, content FROM messages_in')
      .all();
    targetDb.close();
    expect(rows).toEqual([
      {
        channel_type: 'agent',
        platform_id: 'ag-1',
        source_session_id: session.id,
        content: JSON.stringify({ text: 'hello peer' }),
      },
    ]);
    expect(wakeContainer).toHaveBeenCalledWith(expect.objectContaining({ id: target.id }));
  });

  it('registers no pending question for a question card captured by inject-test', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const address = testDeliveryCaptureAddress('123e4567-e89b-42d3-a456-426614174000');
    registerTestDeliveryCapture(address, 'cli-inbound-q');
    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES ('out-captured-q', 'cli-inbound-q:ag-1', datetime('now'), 'chat', ?, ?, ?)`,
      )
      .run(
        address.platformId,
        address.channelType,
        JSON.stringify({ type: 'ask_question', questionId: 'captured-q', title: 'Pick', options: ['A', 'B'] }),
      );
    outDb.close();
    setDeliveryAdapter({ deliver: vi.fn() });

    await deliverSessionMessages(session);

    const inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(inDb).get('out-captured-q')?.status).toBe('delivered');
    inDb.close();
    expect(getPendingQuestion('captured-q')).toBeUndefined();
  });
});

describe('deliverSessionMessages — learning delivery preflight', () => {
  it('cancels an unanchored learning_activity on the first attempt instead of retrying', async () => {
    writeLearningFixtureAdapter();
    createAgentGroup({
      id: LEARNING_FIXTURE_AGENT_GROUP_ID,
      name: 'Economics learning test',
      folder: LEARNING_FIXTURE_FOLDER,
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-learning-unanchored',
      channel_type: 'telegram',
      platform_id: 'telegram:999',
      name: 'Learning unanchored chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-learning-unanchored',
      messaging_group_id: 'mg-learning-unanchored',
      agent_group_id: LEARNING_FIXTURE_AGENT_GROUP_ID,
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
    const { session } = resolveSession(LEARNING_FIXTURE_AGENT_GROUP_ID, 'mg-learning-unanchored', null, 'shared');

    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, NULL, datetime('now'), 'chat', 'telegram:999', 'telegram', ?)`,
      )
      .run(
        'out-learning-unanchored',
        JSON.stringify({
          type: 'learning_activity',
          text: 'Quiz time',
          learning_activity: { schema: 'nanoclaw.learning-ui.v1', activity_id: 'la-unanchored' },
        }),
      );
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'must-not-send';
      },
    });

    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0);

    const inDb = openInboundDb(session.agent_group_id, session.id);
    const state = getDeliveryStates(inDb).get('out-learning-unanchored');
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-learning-unanchored')).toBe(true);
    expect(state?.status).toBe('cancelled');
    expect(state?.attempts ?? 0).toBeLessThanOrEqual(1);
    expect(state?.last_error).toContain('not authorized for learner');
  });

  it('cancels a stale-manifest learning_activity at the first attempt and records the manifest cause', async () => {
    const { session, inboundId } = seedReadyLearningReply('lead text that is not the card');
    const courseKey = learningCourseKey(session);
    getDb()
      .prepare('UPDATE learning_frontiers SET version = version + 1 WHERE course_key = ? AND learner_key = ?')
      .run(courseKey, 'owner');
    const staleVersion =
      (
        getDb()
          .prepare('SELECT version FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
          .get(courseKey, 'owner') as { version: number }
      ).version - 1;

    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES ('out-stale-manifest', ?, datetime('now'), 'chat', 'telegram:789', 'telegram', ?)`,
      )
      .run(
        inboundId,
        JSON.stringify({
          type: 'learning_activity',
          text: 'Quiz time',
          learning_activity: {
            schema: 'nanoclaw.learning-ui.v1',
            activity_id: 'la-stale-manifest',
            frontier_version: staleVersion,
            move: 'predict',
            goal_ids: ['O3-distinctions'],
            activity_reason: 'learner_request',
            continuation_policy: 'stop_after_feedback',
            target_concepts: ['real-return'],
            title: 'Purchasing power',
            prompt: 'What changes?',
            response_kind: 'prediction',
            actions: [{ key: 'down', label: 'Down' }],
          },
        }),
      );
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'telegram-msg';
      },
    });

    await deliverSessionMessages(session);

    expect(calls.some((content) => content.includes('la-stale-manifest'))).toBe(false);

    const inDb = openInboundDb(session.agent_group_id, session.id);
    const state = getDeliveryStates(inDb).get('out-stale-manifest');
    inDb.close();
    expect(state?.status).toBe('cancelled');
    expect(state?.attempts ?? 0).toBeLessThanOrEqual(1);
    expect(state?.last_error).toContain('stale learning manifest');
    expect(state?.last_error).not.toContain('not authorized');

    const event = getDb()
      .prepare("SELECT detail_json FROM runtime_events WHERE kind = 'learning.preflight-rejected' LIMIT 1")
      .get() as { detail_json: string } | undefined;
    expect(event).toBeDefined();
    expect(JSON.parse(event!.detail_json)).toMatchObject({
      messageId: 'out-stale-manifest',
      contentType: 'learning_activity',
      courseKey,
      reason: 'learning-manifest-stale-frontier',
    });
  });

  it('cancels a rejected learning_turn after one preflight attempt with a notice and precondition evidence', async () => {
    const { session } = seedReadyLearningReply('teaching text');
    const courseKey = learningCourseKey(session);
    let attempts = 0;
    const spy = vi.spyOn(learningStoreModule, 'prepareLearningStateCompletion').mockImplementation(() => {
      attempts += 1;
      throw new LearningPreconditionError('learning state event teaching_delivered requires a ready episode', {
        reason: 'learning-episode-phase-conflict',
        throwSite: 'src/extensions/learning/store.ts:assertLearningStatePreconditions',
        observed: 'feedback_due',
        required: 'ready',
        operationType: 'teaching_delivered',
        courseKey,
      });
    });
    try {
      const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
      outDb
        .prepare(
          `INSERT INTO messages_out (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
           VALUES ('out-turn-notice', 'learning-ready-inbound', datetime('now'), 'chat', 'telegram:789', 'telegram', ?)`,
        )
        .run(
          JSON.stringify({
            type: 'learning_turn',
            text: 'A taught segment.',
            learning_turn: {
              state_update: {
                event: 'teaching_delivered',
                delivery: { kind: 'teaching', summary: 'One idea.', goal_ids: ['O3-distinctions'] },
              },
            },
          }),
        );
      outDb.close();
      setDeliveryAdapter({
        async deliver() {
          return 'telegram-msg';
        },
      });

      await deliverSessionMessages(session);

      expect(attempts).toBe(1);
      const inDb = openInboundDb(session.agent_group_id, session.id);
      const state = getDeliveryStates(inDb).get('out-turn-notice');
      expect(state?.status).toBe('cancelled');
      expect(state?.last_error).toContain('requires a ready episode');

      const event = getDb()
        .prepare("SELECT detail_json FROM runtime_events WHERE kind = 'delivery.permanent-cancelled' LIMIT 1")
        .get() as { detail_json: string } | undefined;
      expect(event).toBeDefined();
      expect(JSON.parse(event!.detail_json)).toMatchObject({
        reason: 'learning-episode-phase-conflict',
        underlyingReason: 'learning-episode-phase-conflict',
        operationType: 'teaching_delivered',
        operationId: 'out-turn-notice',
        courseKey,
        preconditionObserved: 'feedback_due',
        preconditionRequired: 'ready',
      });

      const notice = inDb
        .prepare('SELECT content, trigger FROM messages_in WHERE id = ?')
        .get('learning-delivery-cancelled:out-turn-notice') as { content: string; trigger: number } | undefined;
      inDb.close();
      expect(notice).toBeDefined();
      expect(notice?.trigger).toBe(0);
      expect(JSON.parse(notice!.content)).toMatchObject({
        type: 'learning_delivery_cancelled',
        operation_id: 'out-turn-notice',
        content_type: 'learning_turn',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('judges each of 5 sequential learning commands independently after one precondition rejection', async () => {
    const { session, inboundId } = seedReadyLearningReply('unused lead text');
    const courseKey = learningCourseKey(session);
    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb.prepare(`DELETE FROM messages_out WHERE id = 'ready-reply-out'`).run();
    getDb()
      .prepare(`UPDATE learning_frontiers SET main_path_position = 'm2' WHERE course_key = ? AND learner_key = 'owner'`)
      .run(courseKey);

    const insertCommand = (id: string, seq: number, update: Record<string, unknown>): void => {
      outDb
        .prepare(
          `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, platform_id, channel_type, content)
           VALUES (?, ?, ?, ?, 'learning_command', 'telegram:789', 'telegram', ?)`,
        )
        .run(
          id,
          seq,
          inboundId,
          `2026-08-06T00:00:0${seq}.000Z`,
          JSON.stringify({ type: 'update_learning_state', update }),
        );
    };

    insertCommand('cmd-1-return', 1, { event: 'return_to_main' });
    insertCommand('cmd-2-advance-stale', 2, {
      event: 'advance_main_path',
      main_path_position: 'm3',
      from_position: 'm1',
    });
    insertCommand('cmd-3-teach', 3, {
      event: 'teaching_delivered',
      delivery: { kind: 'teaching', summary: 'Independent teaching.', goal_ids: ['O3-distinctions'] },
    });
    insertCommand('cmd-4-detour', 4, { event: 'enter_detour', detour_question: 'Why does this matter?' });
    insertCommand('cmd-5-advance', 5, { event: 'advance_main_path', main_path_position: 'm4', from_position: 'm2' });
    outDb.close();

    await deliverSessionMessages(session);

    const inDb = openInboundDb(session.agent_group_id, session.id);
    const states = getDeliveryStates(inDb);
    inDb.close();
    expect(states.get('cmd-1-return')?.status).toBe('cancelled');
    expect(states.get('cmd-2-advance-stale')?.status).toBe('cancelled');
    expect(states.get('cmd-3-teach')?.status).toBe('delivered');
    expect(states.get('cmd-4-detour')?.status).toBe('delivered');
    expect(states.get('cmd-5-advance')?.status).toBe('delivered');

    const cancelledEvents = getDb()
      .prepare(
        "SELECT detail_json FROM runtime_events WHERE kind = 'delivery.permanent-cancelled' ORDER BY created_at ASC",
      )
      .all() as Array<{ detail_json: string }>;
    const details = cancelledEvents.map((row) => JSON.parse(row.detail_json) as Record<string, unknown>);
    expect(details).toHaveLength(2);

    const cmd1Detail = details.find((d) => d.operationId === 'cmd-1-return')!;
    expect(cmd1Detail).toMatchObject({
      reason: 'learning-command-rejected',
      underlyingReason: 'learning-episode-phase-conflict',
      operationType: 'update_learning_state',
      courseKey,
    });

    const cmd2Detail = details.find((d) => d.operationId === 'cmd-2-advance-stale')!;
    expect(cmd2Detail).toMatchObject({
      underlyingReason: 'learning-advance-origin-stale',
      preconditionObserved: 'm2',
      preconditionRequired: 'm1',
    });

    const transitions = getDb()
      .prepare(
        `SELECT event FROM learning_state_transitions
           WHERE course_key = ? AND learner_key = 'owner' ORDER BY episode_version ASC`,
      )
      .all(courseKey) as Array<{ event: string }>;
    expect(transitions.map((t) => t.event)).toEqual(['teaching_delivered', 'enter_detour', 'advance_main_path']);

    expect(
      getDb()
        .prepare('SELECT episode_version, main_path_position FROM learning_frontiers WHERE course_key = ?')
        .get(courseKey),
    ).toMatchObject({ episode_version: 3, main_path_position: 'm4' });
  });

  it('commits a teaching_delivered command despite a version a concurrent feedback commit already advanced past', async () => {
    const { session, inboundId } = seedFeedbackDueLearningEpisode();
    const courseKey = learningCourseKey(session);
    const before = getDb()
      .prepare('SELECT episode_version FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
      .get(courseKey, 'owner') as { episode_version: number };

    const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
    outDb
      .prepare(`UPDATE messages_out SET seq = 1, timestamp = '2026-08-06T00:00:01.000Z' WHERE id = 'feedback-out'`)
      .run();
    outDb
      .prepare(
        `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, platform_id, channel_type, content)
         VALUES ('teaching-after-feedback', 2, ?, '2026-08-06T00:00:02.000Z', 'learning_command', 'telegram:456', 'telegram', ?)`,
      )
      .run(
        inboundId,
        JSON.stringify({
          type: 'update_learning_state',
          update: {
            event: 'teaching_delivered',
            expected_episode_version: before.episode_version,
            delivery: { kind: 'teaching', summary: 'Next segment.', goal_ids: ['O3-distinctions'] },
          },
        }),
      );
    outDb.close();

    setDeliveryAdapter({
      async deliver() {
        return 'telegram-feedback-concurrent';
      },
    });

    await deliverSessionMessages(session);

    const inDb = openInboundDb(session.agent_group_id, session.id);
    const states = getDeliveryStates(inDb);
    inDb.close();
    expect(states.get('feedback-out')?.status).toBe('delivered');
    expect(states.get('teaching-after-feedback')?.status).toBe('delivered');

    const cancelled = getDb()
      .prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE kind = 'delivery.permanent-cancelled'")
      .get() as { n: number };
    expect(cancelled.n).toBe(0);

    const transitions = getDb()
      .prepare(
        `SELECT event, episode_version, metadata_json FROM learning_state_transitions
           WHERE course_key = ? AND learner_key = 'owner' ORDER BY episode_version ASC`,
      )
      .all(courseKey) as Array<{ event: string; episode_version: number; metadata_json: string }>;
    const feedbackTransition = transitions.find((t) => t.event === 'feedback_delivered')!;
    const teachingTransition = transitions.find((t) => t.event === 'teaching_delivered')!;
    expect(teachingTransition.episode_version).toBe(feedbackTransition.episode_version + 1);
    expect(JSON.parse(teachingTransition.metadata_json)).toMatchObject({
      advisory_episode_version: { declared: before.episode_version, live: feedbackTransition.episode_version },
    });
  });
});

describe('deliverSessionMessages — learning handoff projection', () => {
  it('attaches controls only to the last Telegram chunk and persists that message id', async () => {
    registerChannelAdapter('telegram', {
      factory: () => null,
      capabilities: { maxMessageLength: 80, lengthUnit: 'utf16' },
    });
    const text = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 段：${'经济学解释'.repeat(8)}`).join('\n\n');
    const { session } = seedReadyLearningReply(text);
    const delivered: Array<{ id: string; content: Record<string, unknown> }> = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, rawContent) {
        const id = `telegram-chunk-${delivered.length + 1}`;
        delivered.push({ id, content: JSON.parse(rawContent) as Record<string, unknown> });
        return id;
      },
    });

    await deliverSessionMessages(session);

    expect(delivered.length).toBeGreaterThan(1);
    expect(delivered.slice(0, -1).every((item) => item.content.inline_keyboard === undefined)).toBe(true);
    expect(delivered.at(-1)?.content).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ text: '懂了，下一讲' })]),
      ]),
    });
    expect(
      getDb()
        .prepare('SELECT platform_message_id, status FROM learning_handoffs WHERE message_out_id = ?')
        .get('ready-reply-out'),
    ).toEqual({ platform_message_id: delivered.at(-1)?.id, status: 'pending' });
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(0);
  });
});

describe('deliverSessionMessages — channel-send intents', () => {
  function effectRows(sessionId: string) {
    const db = openInboundDb('ag-1', sessionId);
    try {
      return db
        .prepare("SELECT name, status, message_id FROM effects WHERE source = 'channel-send' ORDER BY started_at")
        .all() as Array<{ name: string; status: string; message_id: string }>;
    } finally {
      db.close();
    }
  }

  function leaveOpenIntent(sessionId: string, messageId: string, name: 'deliver' | 'part', partKey: string) {
    const db = openInboundDb('ag-1', sessionId);
    try {
      db.exec(EFFECTS_TABLE_DDL);
      db.prepare(
        `INSERT INTO effects (id, source, name, owner, turn_id, message_id, args_digest, status, started_at)
         VALUES (?, 'channel-send', ?, NULL, NULL, ?, ?, 'started', '2020-01-01T00:00:00.000Z')`,
      ).run(`old-${name}-${partKey}`, name, messageId, partKey);
    } finally {
      db.close();
    }
  }

  it('writes an intent before the platform call and closes it with the receipt', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-intent');
    let openDuringCall: Array<{ status: string }> = [];
    setDeliveryAdapter({
      async deliver() {
        openDuringCall = effectRows(session.id);
        return 'plat-1';
      },
    });
    await deliverSessionMessages(session);
    expect(openDuringCall).toEqual([{ name: 'deliver', status: 'started', message_id: 'out-intent' }]);
    expect(effectRows(session.id)).toEqual([{ name: 'deliver', status: 'finished', message_id: 'out-intent' }]);
  });

  it('holds a message whose platform call an earlier Host left without a receipt, and sends it only after a retry', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-unknown');
    leaveOpenIntent(session.id, 'out-unknown', 'deliver', 'some-part-key:0');
    const deliver = vi.fn(async () => 'plat-2');
    setDeliveryAdapter({ deliver });
    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent');

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    expect(deliver).not.toHaveBeenCalled();
    const db = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(db).get('out-unknown')).toMatchObject({ status: 'blocked' });
    db.close();
    expect(effectRows(session.id)).toEqual([{ name: 'deliver', status: 'outcome_unknown', message_id: 'out-unknown' }]);
    const reported = recordSpy.mock.calls.filter(([event]) => event.detail.kind === 'delivery.outcome-unknown');
    expect(reported).toHaveLength(1);
    expect(reported[0][0].detail).toMatchObject({ messageId: 'out-unknown' });
    recordSpy.mockRestore();

    const retryDb = openInboundDb('ag-1', session.id);
    expect(retryDeliveryNow(retryDb, 'out-unknown')).toBe(true);
    retryDb.close();
    await deliverSessionMessages(session);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('settles an open intent whose receipt was already written, and sends nothing twice', async () => {
    seedAgentAndChannel();
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-receipted');
    setDeliveryAdapter({
      async deliver() {
        throw new Error('first attempt fails after its intent');
      },
    });
    await deliverSessionMessages(session);
    const db = openInboundDb('ag-1', session.id);
    const partKey = (
      db.prepare("SELECT args_digest FROM effects WHERE message_id = 'out-receipted'").get() as {
        args_digest: string;
      }
    ).args_digest;
    expect(db.prepare("SELECT status FROM effects WHERE message_id = 'out-receipted'").get()).toEqual({
      status: 'failed',
    });
    db.prepare("DELETE FROM effects WHERE message_id = 'out-receipted'").run();
    db.prepare(
      "INSERT INTO delivery_parts (message_out_id, part_key, platform_message_id, sent_at) VALUES ('out-receipted', ?, 'plat-old', datetime('now'))",
    ).run(partKey);
    db.prepare("UPDATE delivered SET next_attempt_at = NULL WHERE message_out_id = 'out-receipted'").run();
    db.close();
    leaveOpenIntent(session.id, 'out-receipted', 'deliver', partKey);

    const deliver = vi.fn(async () => 'plat-new');
    setDeliveryAdapter({ deliver });
    await deliverSessionMessages(session);
    expect(deliver).not.toHaveBeenCalled();
    const after = openInboundDb('ag-1', session.id);
    expect(getDeliveryStates(after).get('out-receipted')).toMatchObject({ status: 'delivered' });
    after.close();
    expect(effectRows(session.id)).toEqual([{ name: 'deliver', status: 'finished', message_id: 'out-receipted' }]);
  });
});
