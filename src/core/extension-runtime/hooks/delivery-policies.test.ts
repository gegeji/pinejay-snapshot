import fs from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import type {
  DeliveryPolicy,
  DeliveryPolicyCompletionInput,
  DeliveryPolicyStageInput,
  DeliveryPolicyStageResult,
} from '../../../shared/contracts/delivery-policy.js';
import { builtInHostRegistrations } from '../built-in-registrations.js';
import { composeDeliveryPolicy, composeDeliveryPolicyChain } from './delivery-policies.js';

const POLICY_METHODS = [
  'afterContentParsed',
  'afterDestinationAuthorized',
  'beforeChannelSend',
  'completeAttempt',
] as const;

describe('built-in delivery policy composition', () => {
  it('chains every extension policy in registration order, then the core policy, behind one frozen policy', () => {
    const policy = composeDeliveryPolicy(builtInHostRegistrations, { recordRuntimeEvent: vi.fn() });
    const components = builtInHostRegistrations.deliveryPolicyEntries.map((entry) =>
      'factory' in entry ? entry.factory({ recordRuntimeEvent: vi.fn() }).componentId : entry.policy.componentId,
    );

    expect(components).toContain('module:learning');
    expect(policy.componentId).toBe([...components, 'core:interactive'].join('+'));
    expect(Object.isFrozen(policy)).toBe(true);
    for (const method of POLICY_METHODS) expect(policy[method]).toBeTypeOf('function');
  });

  it('uses component ids owned by the architecture declaration', () => {
    const ownership = JSON.parse(fs.readFileSync('architecture/ownership.json', 'utf8')) as {
      components: Array<{ id: string }>;
    };
    expect(ownership.components.some((component) => component.id === 'module:learning')).toBe(true);
  });

  it('imports the learning policy as data without changing existing host registries', async () => {
    vi.resetModules();
    const deliveryRegistry = await import('./delivery-actions.js');
    const approvalRegistry = await import('../../approvals/primitive.js');

    expect(() => deliveryRegistry.getDeliveryActionCatalog()).toThrow('registry is not published');

    await import('../../../extensions/learning/delivery-policy.js');

    expect(() => deliveryRegistry.getDeliveryActionCatalog()).toThrow('registry is not published');
    expect(approvalRegistry.getApprovalHandler('cli_command')).toBeUndefined();
  });
});

const session = {
  id: 's',
  agent_group_id: 'g',
  messaging_group_id: null,
  thread_id: null,
  status: 'active' as const,
  container_status: 'running' as const,
  last_active: null,
  created_at: '2026-10-30T00:00:00Z',
};
const message = {
  id: 'o1',
  kind: 'chat',
  platform_id: null,
  channel_type: null,
  thread_id: null,
  in_reply_to: null,
  content: { text: 'hi' },
};

function recordingPolicy(
  id: string,
  calls: string[],
  stage: (input: DeliveryPolicyStageInput, method: string) => DeliveryPolicyStageResult = (input) => ({
    decision: 'continue',
    message: input.message,
    state: input.state,
  }),
): DeliveryPolicy {
  const run = (method: string) => async (input: DeliveryPolicyStageInput) => {
    calls.push(`${id}:${method}:${JSON.stringify(input.state ?? null)}`);
    return stage(input, method);
  };
  return {
    componentId: id,
    cancelBeforeAttempt: id === 'b' ? () => 'b-cancel' : () => null,
    afterContentParsed: run('parsed'),
    afterDestinationAuthorized: run('authorized'),
    beforeChannelSend: run('send'),
    completeAttempt: async (input: DeliveryPolicyCompletionInput) => {
      calls.push(`${id}:complete:${JSON.stringify(input.state ?? null)}`);
    },
  };
}

describe('delivery policy chain', () => {
  it('returns a single policy as a plain delegate with its own state', async () => {
    const only = recordingPolicy('a', [], (input) => ({ decision: 'continue', message: input.message, state: 'mine' }));
    const chain = composeDeliveryPolicyChain([only]);
    expect(chain.componentId).toBe('a');
    const result = await chain.afterContentParsed({ message, session, state: undefined });
    expect(result.state).toBe('mine');
  });

  it('passes the rewritten message along, keeps each policy state apart and gives each its completion', async () => {
    const calls: string[] = [];
    const a = recordingPolicy('a', calls, (input, method) => ({
      decision: 'continue',
      message: { ...input.message, content: { text: `${String(input.message.content.text)}+a` } },
      state: `a-${method}`,
    }));
    const b = recordingPolicy('b', calls, (input, method) => ({
      decision: 'continue',
      message: input.message,
      state: `b-${method}`,
      presentation: { textSplitting: 'disabled' },
    }));
    const chain = composeDeliveryPolicyChain([a, b]);
    const parsed = await chain.afterContentParsed({ message, session, state: undefined });
    expect(parsed.message.content.text).toBe('hi+a');
    expect(parsed.decision === 'continue' && parsed.presentation).toEqual({ textSplitting: 'disabled' });
    const authorized = await chain.afterDestinationAuthorized({
      message: parsed.message,
      session,
      state: parsed.state,
    });
    await chain.completeAttempt({
      message: authorized.message,
      session,
      state: authorized.state,
      attempt: {} as DeliveryPolicyCompletionInput['attempt'],
    });
    expect(calls).toEqual([
      'a:parsed:null',
      'b:parsed:null',
      'a:authorized:"a-parsed"',
      'b:authorized:"b-parsed"',
      'a:complete:"a-authorized"',
      'b:complete:"b-authorized"',
    ]);
    expect(chain.cancelBeforeAttempt?.('o1', session)).toBe('b-cancel');
  });

  it('lets the first skip end the stage for later policies', async () => {
    const calls: string[] = [];
    const a = recordingPolicy('a', calls, (input) => ({
      decision: 'skip',
      message: input.message,
      state: 'skipped',
      platformMessageId: null,
      visible: false,
      capture: 'bypass',
    }));
    const b = recordingPolicy('b', calls);
    const result = await composeDeliveryPolicyChain([a, b]).beforeChannelSend({ message, session, state: undefined });
    expect(result.decision).toBe('skip');
    expect(calls).toEqual(['a:send:null']);
  });

  it('lets every message through unchanged when there are no policies', async () => {
    const chain = composeDeliveryPolicyChain([]);
    expect(chain.cancelBeforeAttempt?.('o1', session)).toBeNull();
    for (const stage of ['afterContentParsed', 'afterDestinationAuthorized', 'beforeChannelSend'] as const) {
      await expect(chain[stage]({ message, session, state: 'kept' })).resolves.toEqual({
        decision: 'continue',
        message,
        state: 'kept',
      });
    }
    await expect(
      chain.completeAttempt({
        message,
        session,
        state: undefined,
        attempt: {} as DeliveryPolicyCompletionInput['attempt'],
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects a policy missing a stage', () => {
    const broken = { ...recordingPolicy('x', []), beforeChannelSend: undefined } as unknown as DeliveryPolicy;
    expect(() => composeDeliveryPolicyChain([broken])).toThrow('delivery policy x is missing beforeChannelSend');
  });
});
