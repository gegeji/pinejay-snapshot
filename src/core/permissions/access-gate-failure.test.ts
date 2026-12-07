import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('../../shared/db/runtime-events.js', () => ({
  recordRuntimeEvent: (event: Record<string, unknown>) => {
    recorded.push(event);
    return 'event-1';
  },
}));
vi.mock('../../shared/db/connection.js', () => ({ getDb: () => ({}) }));
vi.mock('../../shared/db/dropped-messages.js', () => ({ recordDroppedMessage: vi.fn() }));
vi.mock('./access.js', () => ({
  canAccessAgentGroup: () => {
    throw new Error('access lookup exploded');
  },
}));
vi.mock('./sender-approval.js', () => ({ requestSenderApproval: vi.fn() }));
vi.mock('./user-roles-presence.js', () => ({ assertUserRolesTablePresent: () => true }));
vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import type { InboundEvent } from '../../shared/channels/adapter.js';
import type { MessagingGroup, MessagingGroupAgent } from '../../shared/types.js';
import { ALL_KINDS } from '../../shared/contracts/shared/runtime-event-kinds.js';
import { checkAccess, checkSenderScope } from './access-gate.js';
import { getRecoveryEntry } from '../runtime-board/recovery-registry.js';
import { issueKey } from '../runtime-board/issue-signature.js';
import type { EventView } from '../runtime-board/types-v2.js';

const event = { channelType: 'telegram', platformId: 'p1', message: { id: 'm1', content: '{}' } } as InboundEvent;
const mg = {
  id: 'mg1',
  channel_type: 'telegram',
  platform_id: 'p1',
  unknown_sender_policy: 'strict',
} as MessagingGroup;
const wiring = { id: 'w1', agent_group_id: 'ag1', sender_scope: 'known' } as MessagingGroupAgent;

beforeEach(() => {
  recorded.length = 0;
});

function view(kind: string, detail: Record<string, unknown>): EventView {
  return {
    id: 'e',
    kind,
    severity: 'error',
    occurredAt: '2026-11-01T00:00:00.000Z',
    agentGroupId: 'ag1',
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: 's',
    detail,
  };
}

describe('core access gate failure', () => {
  it('denies and records the access gate failure under its own kind', () => {
    expect(checkAccess(event, 'u1', mg, 'ag1')).toEqual({ allowed: false, reason: 'access_gate_failed' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      severity: 'error',
      agentGroupId: 'ag1',
      causationId: 'm1',
      detail: { kind: 'routing.access-gate-failed', gate: 'accessGate', error: 'access lookup exploded' },
    });
    expect(JSON.stringify(recorded[0])).not.toContain('extension');
  });

  it('names the sender scope gate when that one fails', () => {
    expect(checkSenderScope(event, 'u1', mg, wiring)).toEqual({ allowed: false, reason: 'access_gate_failed' });
    expect(recorded[0]).toMatchObject({ detail: { kind: 'routing.access-gate-failed', gate: 'senderScopeGate' } });
  });

  it('is a registered kind with recovery guidance, so the board can show it as a problem', () => {
    expect(ALL_KINDS).toContain('routing.access-gate-failed');
    expect(getRecoveryEntry('routing.access-gate-failed')).toMatchObject({ owner: 'router' });
  });

  it('groups new gate failures and earlier rows recorded under the extension kind into one issue', () => {
    const current = view('routing.access-gate-failed', { gate: 'accessGate', failureClass: 'internal', error: 'x' });
    const earlier = view('extension.handler-failed', {
      componentId: 'core:permissions',
      hook: 'accessGate',
      failureClass: 'internal',
      error: 'x',
      gated: true,
    });
    expect(issueKey(earlier)).toBe(issueKey(current));
  });

  it('keeps extension handler failures in their own issue', () => {
    const current = view('routing.access-gate-failed', { gate: 'accessGate' });
    const extension = view('extension.handler-failed', { componentId: 'feeds', hook: 'inbound', gated: false });
    expect(issueKey(extension)).not.toBe(issueKey(current));
  });
});
