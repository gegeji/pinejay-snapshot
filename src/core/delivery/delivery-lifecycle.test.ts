import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  DeliveryPolicy,
  DeliveryPolicyStageInput,
  DeliveryPolicyStageResult,
} from '../../shared/contracts/delivery-policy.js';
import type { Session } from '../../shared/types.js';

const fixtures = vi.hoisted(() => ({
  runningSessions: [] as Session[],
  activeSessions: [] as Session[],
}));

vi.mock('../../shared/db/sessions.js', () => ({
  getRunningSessions: () => fixtures.runningSessions,
  getActiveSessions: () => fixtures.activeSessions,
  createPendingQuestion: vi.fn(),
  getPendingQuestion: vi.fn(),
}));

vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (agentGroupId: string) => ({ id: agentGroupId }),
}));

vi.mock('../../shared/db/session-db.js', () => ({
  getDueOutboundMessages: (outDb: { sessionId: string }) => [
    {
      id: `message-${outDb.sessionId}`,
      kind: 'message',
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: JSON.stringify({ text: 'pending delivery lifecycle probe' }),
      in_reply_to: null,
    },
  ],
  getCompletedDeliveryIds: () => new Set<string>(),
  getDeliveryPartProgress: () => new Map(),
  getDeliveryStates: () => new Map(),
  markDelivered: vi.fn(),
  markDeliveryPart: vi.fn(),
  markDeliveryRetrying: vi.fn(),
  migrateDeliveredTable: vi.fn(),
  cancelDelivery: vi.fn(),
}));

vi.mock('../session/session-manager.js', () => ({
  clearOutbox: vi.fn(),
  clearHostOutboundPendingFile: vi.fn(),
  openInboundDb: () => ({ close: vi.fn() }),
  openOutboundDb: (_agentGroupId: string, sessionId: string) => ({ sessionId, close: vi.fn() }),
  readHostOutboundPending: () => [],
  readOutboxFiles: () => [],
  runtimeEventsPendingDir: () => '/tmp/delivery-lifecycle-events',
}));

vi.mock('./delivery-effects.js', () => ({
  sealInterruptedChannelSends: () => [],
  reportUnknownChannelSends: vi.fn(),
  channelSendLedger: () => ({
    begin: async () => 'effect',
    fail: async () => undefined,
    complete: async () => undefined,
    finish: async () => undefined,
  }),
}));

vi.mock('../../shared/db/runtime-events.js', () => ({
  harvestRuntimeEventsPendingDir: () => ({ harvested: 0, skippedDuplicate: 0 }),
  recordRuntimeEvent: vi.fn(),
}));

vi.mock('../extension-runtime/hooks/delivery-actions.js', () => ({
  assertDeliveryActionRegistryPublished: vi.fn(),
  resolveDeliveryAction: vi.fn(),
}));

import { startDeliveryPolls, stopDeliveryPolls } from './delivery.js';

function session(id: string): Session {
  return {
    id,
    agent_group_id: `agent-${id}`,
    messaging_group_id: null,
    thread_id: null,
    logical_channel_id: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at: new Date(0).toISOString(),
  };
}

function deferredPolicy() {
  const releases: Array<() => void> = [];
  const afterContentParsed = vi.fn(
    (input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult> =>
      new Promise((resolve) => {
        releases.push(() => {
          resolve({
            decision: 'skip',
            message: input.message,
            state: input.state,
            platformMessageId: null,
            visible: false,
            capture: 'bypass',
          });
        });
      }),
  );
  const continueStage = async (input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult> => ({
    decision: 'continue',
    message: input.message,
    state: input.state,
  });
  const policy = {
    componentId: 'test:delivery-lifecycle',
    afterContentParsed,
    afterDestinationAuthorized: continueStage,
    beforeChannelSend: continueStage,
    async completeAttempt({ attempt }) {
      await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
    },
  } satisfies DeliveryPolicy;
  return { policy, afterContentParsed, releases };
}

function immediateSkipPolicy(onParsed?: () => void): DeliveryPolicy {
  const continueStage = async (input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult> => ({
    decision: 'continue',
    message: input.message,
    state: input.state,
  });
  return {
    componentId: 'test:delivery-final-drain',
    async afterContentParsed(input) {
      onParsed?.();
      return {
        decision: 'skip',
        message: input.message,
        state: input.state,
        platformMessageId: null,
        visible: false,
        capture: 'bypass',
      };
    },
    afterDestinationAuthorized: continueStage,
    beforeChannelSend: continueStage,
    async completeAttempt({ attempt }) {
      await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
    },
  };
}

async function flushPendingWork(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe('delivery poll lifecycle', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await stopDeliveryPolls();
    fixtures.runningSessions = [session('active')];
    fixtures.activeSessions = [session('sweep')];
  });

  afterEach(async () => {
    await stopDeliveryPolls();
    vi.useRealTimers();
  });

  it('waits for both in-flight polls, cancels their next ticks, and can restart', async () => {
    const { policy, afterContentParsed, releases } = deferredPolicy();
    const handle = startDeliveryPolls(policy);
    await flushPendingWork();
    expect(afterContentParsed).toHaveBeenCalledTimes(2);

    const stoppedByHandle = handle.stop();
    const stoppedDirectly = stopDeliveryPolls();
    expect(stoppedDirectly).toBe(stoppedByHandle);
    expect(() => startDeliveryPolls(policy)).toThrow(/previous stop is still pending/);

    let stopped = false;
    void stoppedByHandle.then(() => {
      stopped = true;
    });
    await flushPendingWork();
    expect(stopped).toBe(false);

    releases[0]();
    await flushPendingWork();
    expect(stopped).toBe(false);

    releases[1]();
    await stoppedByHandle;
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(afterContentParsed).toHaveBeenCalledTimes(2);

    const restartedHandle = startDeliveryPolls(policy);
    expect(restartedHandle).toBe(handle);
    await flushPendingWork();
    expect(afterContentParsed).toHaveBeenCalledTimes(4);

    releases[2]();
    releases[3]();
    await flushPendingWork();
    await restartedHandle.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops scheduling synchronously, waits for current ticks, then makes one final pass', async () => {
    let parsed = 0;
    const handle = startDeliveryPolls(
      immediateSkipPolicy(() => {
        parsed += 1;
      }),
    );
    await flushPendingWork();
    expect(parsed).toBe(2);

    handle.stopScheduling();
    expect(vi.getTimerCount()).toBe(0);
    await handle.waitForCurrent();

    fixtures.activeSessions = [session('final-a'), session('final-b')];
    const result = await handle.finalDrain({ deadlineAt: Date.now() + 1_000 });
    expect(result).toEqual({ sessionsVisited: 2, deadlineReached: false });
    expect(parsed).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a final-drain message at or after the cutoff', async () => {
    let parsed = 0;
    const handle = startDeliveryPolls(
      immediateSkipPolicy(() => {
        parsed += 1;
      }),
    );
    await flushPendingWork();
    await handle.stop();
    expect(parsed).toBe(2);

    fixtures.activeSessions = [session('expired')];
    const result = await handle.finalDrain({ deadlineAt: Date.now() });
    expect(result).toEqual({ sessionsVisited: 0, deadlineReached: true });
    expect(parsed).toBe(2);
  });
});
