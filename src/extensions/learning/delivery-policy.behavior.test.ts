import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../shared/log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-learning-delivery-policy',
    GROUPS_DIR: '/tmp/nanoclaw-test-learning-delivery-policy/groups',
  };
});

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import type {
  DeliveryAttemptCompletion,
  DeliveryAttemptOutcome,
  DeliveryPolicyMessage,
  DeliveryPolicyStageResult,
} from '../../shared/contracts/delivery-policy.js';
import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../../shared/db/index.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { insertMessage } from '../../shared/db/session-db.js';
import { inboundDbPath, openInboundDb, resolveSession } from '../../core/session/session-manager.js';
import type { Session } from '../../shared/types.js';
import { loadLearningDomainAdapter } from './adapter.js';
import { getLearningDelivery, markLearningDeliveryVisible } from './delivery-ledger.js';
import { createLearningDeliveryPolicy, STALE_RUNTIME_LEARNING_SUPPRESSION_ID } from './delivery-policy.js';
import { consumeLearningAction, ensureLearningFrontier, learningCourseKey, prepareLearningActivity } from './store.js';
import type { LearningDomainAdapter } from './types.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { learningHost, learningInstall } from './host-context.js';
import { createHostCapabilities, sessionWake } from '../../shared/extension-host/host-capabilities.js';
import { requestWake } from '../../core/container/request-wake.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

learningInstall.set(hostInstall);
const capabilities = createHostCapabilities({ wake: sessionWake(requestWake) });
learningHost.set({
  agent: capabilities.agent,
  messages: capabilities.messages,
  logicalChannels: capabilities.logicalChannels,
  query: capabilities.sessions.query,
});

const TEST_DIR = '/tmp/nanoclaw-test-learning-delivery-policy';
const AGENT_GROUP_ID = 'learning-policy-agent';
const AGENT_FOLDER = 'learning-policy-agent';
const LEARNER_ID = 'telegram:1';
const learningDeliveryPolicy = createLearningDeliveryPolicy({ recordRuntimeEvent });

interface Fixture {
  session: Session;
  adapter: LearningDomainAdapter;
  anchorId: string;
}

function now(): string {
  return new Date().toISOString();
}

function writeAdapter(): void {
  const directory = `${TEST_DIR}/groups/${AGENT_FOLDER}`;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    `${directory}/learning-domain.json`,
    JSON.stringify({
      schema_version: 1,
      id: AGENT_GROUP_ID,
      adapter_version: 'stage3b-test',
      label: 'Stage 3b learning delivery policy',
      learner_key: LEARNER_ID,
      learner_profile: {},
      anchor_goal: 'Verify learning delivery ownership.',
      competence_model: [{ id: 'goal-1', description: 'Explain the tested concept.' }],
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

function insertInbound(
  session: Session,
  input: { id: string; content: Record<string, unknown>; authenticated?: boolean },
): void {
  const db = openInboundDb(session.agent_group_id, session.id);
  insertMessage(db, {
    id: input.id,
    kind: 'chat',
    timestamp: now(),
    platformId: 'telegram:learning-policy',
    channelType: 'telegram',
    threadId: null,
    content: JSON.stringify(input.content),
    processAfter: null,
    recurrence: null,
    authenticatedActorUserId: input.authenticated === false ? null : LEARNER_ID,
  });
  db.close();
}

function setupFixture(): Fixture {
  writeAdapter();
  createAgentGroup({
    id: AGENT_GROUP_ID,
    name: 'Learning policy agent',
    folder: AGENT_FOLDER,
    created_at: now(),
  });
  createMessagingGroup({
    id: 'learning-policy-group',
    channel_type: 'telegram',
    platform_id: 'telegram:learning-policy',
    name: 'Learning policy group',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  const { session } = resolveSession(AGENT_GROUP_ID, 'learning-policy-group', null, 'shared');
  const adapter = loadLearningDomainAdapter({
    id: AGENT_GROUP_ID,
    name: 'Learning policy agent',
    folder: AGENT_FOLDER,
    created_at: now(),
  });
  if (!adapter) throw new Error('learning delivery behavior fixture did not load its adapter');
  ensureLearningFrontier(learningCourseKey(session), LEARNER_ID, adapter);
  const anchorId = 'learner-anchor';
  insertInbound(session, {
    id: anchorId,
    content: { sender: { user_id: LEARNER_ID }, text: 'continue' },
  });
  return { session, adapter, anchorId };
}

function message(
  fixture: Fixture,
  input: {
    id: string;
    content: Record<string, unknown>;
    inReplyTo?: string;
    channelType?: string | null;
    platformId?: string | null;
  },
): DeliveryPolicyMessage {
  return {
    id: input.id,
    kind: 'chat',
    platform_id: input.platformId === undefined ? 'telegram:learning-policy' : input.platformId,
    channel_type: input.channelType === undefined ? 'telegram' : input.channelType,
    thread_id: null,
    in_reply_to: input.inReplyTo ?? fixture.anchorId,
    content: input.content,
  };
}

function expectContinue(result: DeliveryPolicyStageResult) {
  expect(result.decision).toBe('continue');
  if (result.decision !== 'continue') throw new Error('expected delivery policy to continue');
  return result;
}

function attempt(
  outcome: DeliveryAttemptOutcome,
  overrides: Partial<DeliveryAttemptCompletion> = {},
): DeliveryAttemptCompletion {
  return {
    outcome,
    firstPlatformMessageId: null,
    finalPlatformMessageId: null,
    markDeliveredOnce: vi.fn(async () => undefined),
    sendFollowUp: vi.fn(async () => null),
    ...overrides,
  };
}

function frontier(fixture: Fixture): {
  episode_phase: string;
  episode_version: number;
  active_activity_id: string | null;
} {
  return getDb()
    .prepare(
      `SELECT episode_phase, episode_version, active_activity_id
         FROM learning_frontiers
        WHERE course_key = ? AND learner_key = ?`,
    )
    .get(learningCourseKey(fixture.session), LEARNER_ID) as {
    episode_phase: string;
    episode_version: number;
    active_activity_id: string | null;
  };
}

function practiceManifest(activityId: string, frontierVersion = 0): Record<string, unknown> {
  return {
    schema: 'nanoclaw.learning-ui.v1',
    activity_id: activityId,
    frontier_version: frontierVersion,
    move: 'predict',
    goal_ids: ['goal-1'],
    activity_reason: 'diagnostic',
    continuation_policy: 'stop_after_feedback',
    target_concepts: ['concept-1'],
    title: 'Purchasing power',
    prompt: 'What happens when inflation exceeds interest?',
    response_kind: 'prediction',
    actions: [{ key: 'falls', label: 'It falls', value: 'falls' }],
  };
}

async function prepareThroughDestination(outbound: DeliveryPolicyMessage, fixture: Fixture) {
  const parsed = expectContinue(
    await learningDeliveryPolicy.afterContentParsed({ message: outbound, session: fixture.session, state: undefined }),
  );
  return expectContinue(
    await learningDeliveryPolicy.afterDestinationAuthorized({
      message: parsed.message,
      session: fixture.session,
      state: parsed.state,
    }),
  );
}

function activityStatus(activityId: string): { status: string; actions: string[] } {
  const row = getDb().prepare('SELECT status FROM learning_activities WHERE id = ?').get(activityId) as {
    status: string;
  };
  const actions = getDb()
    .prepare('SELECT status FROM learning_actions WHERE activity_id = ? ORDER BY rowid')
    .all(activityId) as Array<{ status: string }>;
  return { status: row.status, actions: actions.map((action) => action.status) };
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('learning delivery policy behavior', () => {
  it('executes a host-only command and explicitly bypasses test capture', async () => {
    const fixture = setupFixture();
    const outbound = message(fixture, {
      id: 'learning-command',
      content: {
        type: 'update_learning_state',
        update: { event: 'enter_detour', detour_question: 'Why does this happen?' },
      },
    });
    outbound.kind = 'learning_command';

    const result = await learningDeliveryPolicy.afterContentParsed({
      message: outbound,
      session: fixture.session,
      state: undefined,
    });

    expect(result).toMatchObject({
      decision: 'skip',
      platformMessageId: null,
      visible: false,
      capture: 'bypass',
    });
    expect(frontier(fixture)).toMatchObject({ episode_phase: 'ready', episode_version: 1 });
    expect(
      JSON.parse(
        (
          getDb()
            .prepare('SELECT detour_stack_json FROM learning_frontiers WHERE course_key = ? AND learner_key = ?')
            .get(learningCourseKey(fixture.session), LEARNER_ID) as { detour_stack_json: string }
        ).detour_stack_json,
      ),
    ).toEqual([expect.objectContaining({ question: 'Why does this happen?' })]);
  });

  async function sendCard(responseKind: string, actions: unknown[], id: string) {
    const fixture = setupFixture();
    const outbound = message(fixture, {
      id: `out-${id}`,
      channelType: null,
      platformId: null,
      content: {
        type: 'learning_activity',
        text: 'model-authored text must be replaced',
        force_reply: true,
        learning_activity: {
          schema: 'nanoclaw.learning-ui.v1',
          activity_id: id,
          frontier_version: 0,
          move: 'predict',
          goal_ids: ['goal-1'],
          activity_reason: 'diagnostic',
          continuation_policy: 'stop_after_feedback',
          target_concepts: ['concept-1'],
          title: 'In your words',
          prompt: 'Why do old bonds lose value?',
          response_kind: responseKind,
          actions,
        },
      },
    });
    const parsed = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    return expectContinue(
      await learningDeliveryPolicy.afterDestinationAuthorized({
        message: parsed.message,
        session: fixture.session,
        state: parsed.state,
      }),
    ).message.content;
  }

  it('opens the reply box on a card answered in text or voice', async () => {
    const card = await sendCard('text_reply', [], 'activity-text');
    expect(card.force_reply).toBe(true);
    expect(card.inline_keyboard).toEqual([]);
  });

  it('does not open the reply box on a card answered with buttons, whatever the model wrote', async () => {
    const card = await sendCard('prediction', [{ key: 'falls', label: 'It falls', value: 'falls' }], 'activity-button');
    expect(card.force_reply).toBeUndefined();
  });

  it('replaces an activity exactly and materializes it before routing fields are validated', async () => {
    const fixture = setupFixture();
    const outbound = message(fixture, {
      id: 'activity-out',
      channelType: null,
      platformId: null,
      content: {
        type: 'learning_activity',
        text: 'model-authored text must be replaced',
        inline_keyboard: [[{ text: 'forged', callback_data: 'forged' }]],
        learning_activity: {
          schema: 'nanoclaw.learning-ui.v1',
          activity_id: 'activity-1',
          frontier_version: 0,
          move: 'predict',
          goal_ids: ['goal-1'],
          activity_reason: 'diagnostic',
          continuation_policy: 'stop_after_feedback',
          target_concepts: ['concept-1'],
          title: 'Purchasing power',
          prompt: 'What happens when inflation exceeds interest?',
          response_kind: 'prediction',
          actions: [{ key: 'falls', label: 'It falls', value: 'falls' }],
        },
      },
    });

    const parsed = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    const materialized = expectContinue(
      await learningDeliveryPolicy.afterDestinationAuthorized({
        message: parsed.message,
        session: fixture.session,
        state: parsed.state,
      }),
    );

    expect(materialized.presentation).toEqual({ textSplitting: 'disabled' });
    expect(materialized.message.content.text).toBe(
      '**Purchasing power**\n\nWhat happens when inflation exceeds interest?',
    );
    expect(materialized.message.content.inline_keyboard).toEqual([
      [{ text: 'It falls', callback_data: expect.stringMatching(/^lui:[A-Za-z0-9_-]{22}$/) }],
    ]);
    expect(frontier(fixture)).toEqual({
      episode_phase: 'awaiting_response',
      episode_version: 1,
      active_activity_id: 'activity-1',
    });

    const firstKeyboard = JSON.parse(JSON.stringify(materialized.message.content.inline_keyboard));
    const retryParsed = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    const retryMaterialized = expectContinue(
      await learningDeliveryPolicy.afterDestinationAuthorized({
        message: retryParsed.message,
        session: fixture.session,
        state: retryParsed.state,
      }),
    );
    expect(retryMaterialized.message.content.inline_keyboard).toEqual(firstKeyboard);
    expect(frontier(fixture)).toEqual({
      episode_phase: 'awaiting_response',
      episode_version: 1,
      active_activity_id: 'activity-1',
    });

    const markDeliveredOnce = vi.fn(async () => undefined);
    await learningDeliveryPolicy.completeAttempt({
      message: materialized.message,
      session: fixture.session,
      state: materialized.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: 'activity-body-first',
        finalPlatformMessageId: 'activity-body-final',
        markDeliveredOnce,
      }),
    });

    expect(markDeliveredOnce).toHaveBeenCalledOnce();
    expect(markDeliveredOnce).toHaveBeenCalledWith('activity-body-first');
    expect(
      getDb().prepare('SELECT platform_message_id FROM learning_activities WHERE message_out_id = ?').get(outbound.id),
    ).toEqual({ platform_message_id: 'activity-body-first' });
  });

  it('does not commit feedback on a failed attempt and commits it once after acceptance', async () => {
    const fixture = setupFixture();
    const preparedActivity = prepareLearningActivity({
      session: fixture.session,
      messageOutId: 'seed-activity-out',
      platformId: 'telegram:learning-policy',
      channelType: 'telegram',
      threadId: null,
      adapter: fixture.adapter,
      rawManifest: {
        schema: 'nanoclaw.learning-ui.v1',
        activity_id: 'feedback-activity',
        frontier_version: 0,
        move: 'predict',
        goal_ids: ['goal-1'],
        activity_reason: 'diagnostic',
        continuation_policy: 'stop_after_feedback',
        target_concepts: ['concept-1'],
        title: 'Prediction',
        prompt: 'Choose one.',
        response_kind: 'prediction',
        actions: [{ key: 'one', label: 'One' }],
      },
    });
    const token = preparedActivity.inlineKeyboard[0]![0]!.callback_data.slice(4);
    expect(consumeLearningAction({ token, callbackQueryId: 'feedback-answer', actorUserId: LEARNER_ID }).status).toBe(
      'accepted',
    );
    expect(frontier(fixture).episode_phase).toBe('feedback_due');

    const outbound = message(fixture, {
      id: 'feedback-out',
      content: {
        type: 'learning_feedback',
        text: 'Specific feedback.',
        learning_feedback: {
          activity_id: 'feedback-activity',
          delivery: { kind: 'feedback', summary: 'Specific feedback.', goal_ids: ['goal-1'] },
        },
      },
    });
    const failedPreparation = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    expect(failedPreparation.presentation).toEqual({ textSplitting: 'disabled' });
    const failedMark = vi.fn(async () => undefined);

    await learningDeliveryPolicy.completeAttempt({
      message: failedPreparation.message,
      session: fixture.session,
      state: failedPreparation.state,
      attempt: attempt('retrying', {
        error: new Error('temporary channel failure'),
        errorSummary: 'Error: temporary channel failure',
        markDeliveredOnce: failedMark,
      }),
    });

    expect(failedMark).not.toHaveBeenCalled();
    expect(frontier(fixture).episode_phase).toBe('feedback_due');

    const acceptedPreparation = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    const acceptedMark = vi.fn(async () => undefined);
    await learningDeliveryPolicy.completeAttempt({
      message: acceptedPreparation.message,
      session: fixture.session,
      state: acceptedPreparation.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: 'feedback-visible',
        finalPlatformMessageId: 'feedback-visible',
        markDeliveredOnce: acceptedMark,
      }),
    });

    expect(acceptedMark).toHaveBeenCalledOnce();
    expect(frontier(fixture)).toMatchObject({ episode_phase: 'ready', episode_version: 3, active_activity_id: null });
  });

  it('commits feedback that carries a stale declared episode version and records the mismatch', async () => {
    const fixture = setupFixture();
    const preparedActivity = prepareLearningActivity({
      session: fixture.session,
      messageOutId: 'seed-stale-version-activity-out',
      platformId: 'telegram:learning-policy',
      channelType: 'telegram',
      threadId: null,
      adapter: fixture.adapter,
      rawManifest: {
        schema: 'nanoclaw.learning-ui.v1',
        activity_id: 'stale-version-activity',
        frontier_version: 0,
        move: 'predict',
        goal_ids: ['goal-1'],
        activity_reason: 'diagnostic',
        continuation_policy: 'stop_after_feedback',
        target_concepts: ['concept-1'],
        title: 'Prediction',
        prompt: 'Choose one.',
        response_kind: 'prediction',
        actions: [{ key: 'one', label: 'One' }],
      },
    });
    const token = preparedActivity.inlineKeyboard[0]![0]!.callback_data.slice(4);
    expect(
      consumeLearningAction({ token, callbackQueryId: 'stale-version-answer', actorUserId: LEARNER_ID }).status,
    ).toBe('accepted');
    const due = frontier(fixture);
    expect(due).toMatchObject({ episode_phase: 'feedback_due', active_activity_id: 'stale-version-activity' });
    const staleDeclaredVersion = 0;
    expect(due.episode_version).toBeGreaterThan(staleDeclaredVersion);

    const wrongActivity = message(fixture, {
      id: 'wrong-activity-feedback-out',
      content: {
        type: 'learning_feedback',
        text: 'Feedback for something else.',
        learning_feedback: {
          activity_id: 'some-other-activity',
          expected_episode_version: due.episode_version,
          delivery: { kind: 'feedback', summary: 'Feedback for something else.', goal_ids: ['goal-1'] },
        },
      },
    });
    await expect(
      learningDeliveryPolicy.afterContentParsed({ message: wrongActivity, session: fixture.session, state: undefined }),
    ).rejects.toThrow(PermanentDeliveryError);
    expect(frontier(fixture)).toMatchObject({ episode_phase: 'feedback_due', episode_version: due.episode_version });

    const outbound = message(fixture, {
      id: 'stale-version-feedback-out',
      content: {
        type: 'learning_feedback',
        text: 'Specific feedback.',
        learning_feedback: {
          activity_id: 'stale-version-activity',
          expected_episode_version: staleDeclaredVersion,
          delivery: { kind: 'feedback', summary: 'Specific feedback.', goal_ids: ['goal-1'] },
        },
      },
    });
    const prepared = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    const mark = vi.fn(async () => undefined);
    await learningDeliveryPolicy.completeAttempt({
      message: prepared.message,
      session: fixture.session,
      state: prepared.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: 'stale-version-visible',
        finalPlatformMessageId: 'stale-version-visible',
        markDeliveredOnce: mark,
      }),
    });

    expect(mark).toHaveBeenCalledOnce();
    expect(frontier(fixture)).toMatchObject({
      episode_phase: 'ready',
      episode_version: due.episode_version + 1,
      active_activity_id: null,
    });
    const transition = getDb()
      .prepare(
        "SELECT metadata_json FROM learning_state_transitions WHERE event = 'feedback_delivered' AND activity_id = ?",
      )
      .get('stale-version-activity') as { metadata_json: string };
    expect(JSON.parse(transition.metadata_json)).toMatchObject({
      advisory_episode_version: { declared: staleDeclaredVersion, live: due.episode_version },
    });
  });

  it('skips a superseded automatic reply without a send receipt', async () => {
    const fixture = setupFixture();
    insertInbound(fixture.session, {
      id: 'auto-anchor',
      content: {
        type: 'learning_auto_advance',
        auto_advance: true,
        senderId: LEARNER_ID,
        text: 'continue automatically',
      },
    });
    insertInbound(fixture.session, {
      id: 'newer-anchor',
      content: { sender: { user_id: LEARNER_ID }, text: 'stop, I have a question' },
    });
    const outbound = message(fixture, {
      id: 'stale-auto-reply',
      inReplyTo: 'auto-anchor',
      content: { text: 'old automatic lesson' },
    });

    const result = await learningDeliveryPolicy.afterContentParsed({
      message: outbound,
      session: fixture.session,
      state: undefined,
    });

    expect(result).toMatchObject({
      decision: 'skip',
      platformMessageId: STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
      visible: false,
      capture: 'use',
    });
    if (result.decision !== 'skip') throw new Error('stale automatic reply was not skipped');
    const markDeliveredOnce = vi.fn(async () => undefined);
    await learningDeliveryPolicy.completeAttempt({
      message: result.message,
      session: fixture.session,
      state: result.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: result.platformMessageId,
        finalPlatformMessageId: result.platformMessageId,
        markDeliveredOnce,
      }),
    });
    expect(markDeliveredOnce).toHaveBeenCalledOnce();
    expect(markDeliveredOnce).toHaveBeenCalledWith(STALE_RUNTIME_LEARNING_SUPPRESSION_ID);
  });

  it('recovers a visible turn, commits its state, and skips the resend', async () => {
    const fixture = setupFixture();
    const outbound = message(fixture, {
      id: 'visible-turn',
      content: {
        type: 'learning_turn',
        text: 'A lesson that the learner already saw.',
        learning_turn: {
          state_update: {
            event: 'teaching_delivered',
            expected_episode_version: 0,
            delivery: { kind: 'teaching', summary: 'Visible lesson.', goal_ids: ['goal-1'] },
          },
        },
      },
    });
    const firstPreparation = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    expect(getLearningDelivery(outbound.id)?.visible_status).toBe('prepared');
    markLearningDeliveryVisible({ operationId: outbound.id, platformMessageId: 'telegram-visible-turn' });

    const recovered = await learningDeliveryPolicy.afterContentParsed({
      message: outbound,
      session: fixture.session,
      state: undefined,
    });

    expect(recovered).toMatchObject({
      decision: 'skip',
      platformMessageId: 'telegram-visible-turn',
      visible: true,
      capture: 'use',
    });
    expect(firstPreparation.message.content.text).toBe('A lesson that the learner already saw.');
    expect(getLearningDelivery(outbound.id)).toMatchObject({
      visible_status: 'delivered',
      state_status: 'committed',
      platform_message_id: 'telegram-visible-turn',
    });
    expect(frontier(fixture)).toMatchObject({ episode_phase: 'ready', episode_version: 1 });
    if (recovered.decision !== 'skip') throw new Error('visible learning turn was not skipped');
    const markDeliveredOnce = vi.fn(async () => undefined);
    const sendFollowUp = vi.fn(async () => null);
    await learningDeliveryPolicy.completeAttempt({
      message: recovered.message,
      session: fixture.session,
      state: recovered.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: recovered.platformMessageId,
        finalPlatformMessageId: recovered.platformMessageId,
        markDeliveredOnce,
        sendFollowUp,
      }),
    });
    expect(markDeliveredOnce).toHaveBeenCalledWith('telegram-visible-turn');
    expect(sendFollowUp).not.toHaveBeenCalled();
  });

  it('uses the final platform id for handoff controls and the first id for the generic receipt', async () => {
    const fixture = setupFixture();
    const outbound = message(fixture, {
      id: 'segmented-lesson',
      content: { text: 'An ordinary course explanation with navigation controls.' },
    });
    const parsed = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    const authorized = expectContinue(
      await learningDeliveryPolicy.afterDestinationAuthorized({
        message: parsed.message,
        session: fixture.session,
        state: parsed.state,
      }),
    );
    const ready = expectContinue(
      await learningDeliveryPolicy.beforeChannelSend({
        message: authorized.message,
        session: fixture.session,
        state: authorized.state,
      }),
    );
    expect(ready.message.content.inline_keyboard).toEqual(expect.any(Array));
    expect(ready.presentation).toEqual({ textSplitting: 'enabled-with-final-controls' });

    const markDeliveredOnce = vi.fn(async () => undefined);
    await learningDeliveryPolicy.completeAttempt({
      message: ready.message,
      session: fixture.session,
      state: ready.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: 'lesson-first',
        finalPlatformMessageId: 'lesson-final-with-controls',
        markDeliveredOnce,
      }),
    });

    expect(markDeliveredOnce).toHaveBeenCalledWith('lesson-first');
    expect(
      getDb().prepare('SELECT platform_message_id FROM learning_handoffs WHERE message_out_id = ?').get(outbound.id),
    ).toEqual({ platform_message_id: 'lesson-final-with-controls' });
  });

  it('writes one accumulated cancellation notice and never commits a receipt', async () => {
    const fixture = setupFixture();
    const outbound = message(fixture, {
      id: 'cancelled-activity',
      content: {
        type: 'learning_activity',
        learning_activity: { activity_id: 'not-materialized' },
      },
    });
    const parsed = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({
        message: outbound,
        session: fixture.session,
        state: undefined,
      }),
    );
    const markDeliveredOnce = vi.fn(async () => undefined);
    const cancellationAttempt = attempt('permanent-cancelled', {
      error: new Error('destination rejected the message'),
      errorSummary: 'Error: destination rejected the message',
      markDeliveredOnce,
    });

    await learningDeliveryPolicy.completeAttempt({
      message: parsed.message,
      session: fixture.session,
      state: parsed.state,
      attempt: cancellationAttempt,
    });
    await learningDeliveryPolicy.completeAttempt({
      message: parsed.message,
      session: fixture.session,
      state: parsed.state,
      attempt: cancellationAttempt,
    });

    expect(markDeliveredOnce).not.toHaveBeenCalled();
    const inDb = new Database(inboundDbPath(fixture.session.agent_group_id, fixture.session.id));
    expect(
      (
        inDb
          .prepare('SELECT COUNT(*) AS count FROM messages_in WHERE id = ?')
          .get(`learning-delivery-cancelled:${outbound.id}`) as { count: number }
      ).count,
    ).toBe(1);
    expect(
      inDb
        .prepare('SELECT trigger, content FROM messages_in WHERE id = ?')
        .get(`learning-delivery-cancelled:${outbound.id}`),
    ).toEqual({
      trigger: 0,
      content: expect.stringContaining('The learner never saw this reply'),
    });
    inDb.close();
  });

  it('releases the course for a new card when a materialized card is permanently cancelled', async () => {
    const fixture = setupFixture();
    const card = message(fixture, {
      id: 'activity-cancelled-by-channel',
      content: { type: 'learning_activity', learning_activity: practiceManifest('activity-cancelled') },
    });
    const materialized = await prepareThroughDestination(card, fixture);
    expect(frontier(fixture)).toMatchObject({
      episode_phase: 'awaiting_response',
      active_activity_id: 'activity-cancelled',
    });

    await learningDeliveryPolicy.completeAttempt({
      message: materialized.message,
      session: fixture.session,
      state: materialized.state,
      attempt: attempt('permanent-cancelled', {
        error: new Error('destination rejected the message'),
        errorSummary: 'Error: destination rejected the message',
      }),
    });

    expect(frontier(fixture)).toEqual({ episode_phase: 'ready', episode_version: 2, active_activity_id: null });
    expect(activityStatus('activity-cancelled')).toEqual({ status: 'stale', actions: ['stale'] });
    expect(
      getDb()
        .prepare(
          `SELECT from_phase, to_phase, event, activity_id FROM learning_state_transitions
            WHERE activity_id = ? ORDER BY episode_version`,
        )
        .all('activity-cancelled'),
    ).toEqual([
      { from_phase: 'ready', to_phase: 'awaiting_response', event: 'activity_sent', activity_id: 'activity-cancelled' },
      {
        from_phase: 'awaiting_response',
        to_phase: 'ready',
        event: 'stale_activity_released',
        activity_id: 'activity-cancelled',
      },
    ]);

    const next = message(fixture, {
      id: 'activity-after-cancel',
      content: { type: 'learning_activity', learning_activity: practiceManifest('activity-next') },
    });
    await prepareThroughDestination(next, fixture);
    expect(frontier(fixture)).toMatchObject({
      episode_phase: 'awaiting_response',
      active_activity_id: 'activity-next',
    });
  });

  it('leaves a newer card alone when an already superseded card is cancelled', async () => {
    const fixture = setupFixture();
    const card = message(fixture, {
      id: 'activity-old-out',
      content: { type: 'learning_activity', learning_activity: practiceManifest('activity-old') },
    });
    const materialized = await prepareThroughDestination(card, fixture);
    getDb().prepare("UPDATE learning_activities SET status = 'completed' WHERE id = 'activity-old'").run();
    getDb()
      .prepare("UPDATE learning_frontiers SET episode_phase = 'feedback_due' WHERE active_activity_id = 'activity-old'")
      .run();

    await learningDeliveryPolicy.completeAttempt({
      message: materialized.message,
      session: fixture.session,
      state: materialized.state,
      attempt: attempt('permanent-cancelled', { errorSummary: 'Error: destination rejected the message' }),
    });

    expect(frontier(fixture)).toEqual({
      episode_phase: 'feedback_due',
      episode_version: 1,
      active_activity_id: 'activity-old',
    });
    expect(activityStatus('activity-old').status).toBe('completed');
  });

  it('rejects the lead text when its paired card would be rejected', async () => {
    const fixture = setupFixture();
    const lead = message(fixture, {
      id: 'lead-stale',
      content: { text: 'Now try this one.', learning_activity_lead: practiceManifest('activity-stale', 5) },
    });
    const parsed = expectContinue(
      await learningDeliveryPolicy.afterContentParsed({ message: lead, session: fixture.session, state: undefined }),
    );
    const rejected = await learningDeliveryPolicy
      .afterDestinationAuthorized({ message: parsed.message, session: fixture.session, state: parsed.state })
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(rejected).toBeInstanceOf(PermanentDeliveryError);
    expect((rejected as PermanentDeliveryError).reason).toBe('learning-manifest-stale-frontier');
    expect(frontier(fixture)).toEqual({ episode_phase: 'ready', episode_version: 0, active_activity_id: null });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM learning_activities').get()).toEqual({ count: 0 });
  });

  it('rejects the lead text from an unauthorized anchor like its card', async () => {
    const fixture = setupFixture();
    insertInbound(fixture.session, { id: 'unauthenticated-anchor', content: { text: 'hi' }, authenticated: false });
    const lead = message(fixture, {
      id: 'lead-unauthorized',
      inReplyTo: 'unauthenticated-anchor',
      content: { text: 'Now try this one.', learning_activity_lead: practiceManifest('activity-unauthorized') },
    });
    await expect(
      learningDeliveryPolicy.afterContentParsed({ message: lead, session: fixture.session, state: undefined }),
    ).rejects.toThrow();
  });

  it('sends a valid lead text unchanged, without navigation controls and without touching course state', async () => {
    const fixture = setupFixture();
    const lead = message(fixture, {
      id: 'lead-valid',
      content: { text: 'Now try this one.', learning_activity_lead: practiceManifest('activity-paired') },
    });
    const authorized = await prepareThroughDestination(lead, fixture);
    const ready = expectContinue(
      await learningDeliveryPolicy.beforeChannelSend({
        message: authorized.message,
        session: fixture.session,
        state: authorized.state,
      }),
    );
    expect(ready.message.content.text).toBe('Now try this one.');
    expect(ready.message.content.inline_keyboard).toBeUndefined();
    expect(ready.presentation).toBeUndefined();
    expect(frontier(fixture)).toEqual({ episode_phase: 'ready', episode_version: 0, active_activity_id: null });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM learning_handoffs').get()).toEqual({ count: 0 });

    await learningDeliveryPolicy.completeAttempt({
      message: ready.message,
      session: fixture.session,
      state: ready.state,
      attempt: attempt('accepted', {
        firstPlatformMessageId: 'lead-platform',
        finalPlatformMessageId: 'lead-platform',
      }),
    });
    const card = message(fixture, {
      id: 'activity-paired-out',
      content: { type: 'learning_activity', learning_activity: practiceManifest('activity-paired') },
    });
    await prepareThroughDestination(card, fixture);
    expect(frontier(fixture)).toMatchObject({
      episode_phase: 'awaiting_response',
      active_activity_id: 'activity-paired',
    });
  });

  it('still sends a retried lead text after its card has already gone out', async () => {
    const fixture = setupFixture();
    const card = message(fixture, {
      id: 'activity-first-out',
      content: { type: 'learning_activity', learning_activity: practiceManifest('activity-first') },
    });
    await prepareThroughDestination(card, fixture);
    const lead = message(fixture, {
      id: 'lead-retried',
      content: { text: 'Now try this one.', learning_activity_lead: practiceManifest('activity-first') },
    });
    const authorized = await prepareThroughDestination(lead, fixture);
    expect(authorized.message.content.text).toBe('Now try this one.');
  });
});
