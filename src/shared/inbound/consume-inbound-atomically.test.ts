import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { InboundEvent } from '../channels/adapter.js';
import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, getDb } from '../db/connection.js';
import {
  claimForLiveRouting,
  idemKey,
  markCommitted,
  recordObserved,
  releaseLiveRoutingClaim,
} from '../db/inbound-journal.js';
import { getLogicalChannelBinding, upsertLogicalChannel } from '../db/logical-channels.js';
import { createUser } from '../../core/permissions/db/users.js';
import { grantRole, revokeRole } from '../../core/permissions/db/user-roles.js';
import { handleWechatTextForCh } from '../../extensions/logical-channel-switch/wechat-ch.js';
import { consumeInboundAtomically } from './consume-inbound-atomically.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

const OWNER = 'wechat:alice';

function seedOwnerAndChannel(): void {
  const now = new Date().toISOString();
  createUser({ id: OWNER, kind: 'human', display_name: null, created_at: now });
  grantRole({ user_id: OWNER, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now });
  createAgentGroup({ id: 'ag-work', name: 'work', folder: 'groups/work', created_at: now });
  upsertLogicalChannel({ id: 'lc-work', name: 'work', kind: 'front', agent_group_id: 'ag-work', created_at: now });
}

function inbound(): InboundEvent {
  return {
    channelType: 'wechat',
    platformId: OWNER,
    threadId: null,
    message: {
      id: 'wechat-message-1',
      kind: 'chat-sdk',
      content: JSON.stringify({ text: '/ch work' }),
      timestamp: '2026-08-07T00:00:00.000Z',
    },
  };
}

const dependencies = {
  runTransaction<T>(work: () => T): T {
    return getDb().transaction(work)();
  },
  recordObserved,
  claimForLiveRouting,
  releaseLiveRoutingClaim,
  markCommitted,
  idemKey,
};

describe('consumeInboundAtomically', () => {
  beforeEach(() => {
    initMigratedTestDb();
    seedOwnerAndChannel();
  });

  afterEach(() => closeDb());

  it('rolls back the binding switch when the terminal journal write fails', () => {
    getDb().exec(`
      CREATE TRIGGER fail_intercept_receipt
      BEFORE INSERT ON inbound_journal
      BEGIN
        SELECT RAISE(ABORT, 'journal write failed');
      END;
    `);

    expect(() =>
      consumeInboundAtomically(
        inbound(),
        () => handleWechatTextForCh({ senderId: OWNER, platformId: OWNER, text: '/ch work' }),
        dependencies,
      ),
    ).toThrow('journal write failed');

    expect(getLogicalChannelBinding('wechat', OWNER, null)).toBeUndefined();
    const receipt = getDb().prepare('SELECT status FROM inbound_journal').get();
    expect(receipt).toBeUndefined();
  });

  it('commits the binding and terminal receipt together after an intercepted decision', () => {
    const outcome = consumeInboundAtomically(
      inbound(),
      () => handleWechatTextForCh({ senderId: OWNER, platformId: OWNER, text: '/ch work' }),
      dependencies,
    );

    expect(outcome.kind).toBe('intercepted');
    expect(getLogicalChannelBinding('wechat', OWNER, null)?.logical_channel_id).toBe('lc-work');
    expect(getDb().prepare('SELECT status FROM inbound_journal').get()).toEqual({ status: 'committed' });
  });

  it('does not execute or reply to the same local command twice', () => {
    let executions = 0;
    const consume = () => {
      executions += 1;
      return handleWechatTextForCh({ senderId: OWNER, platformId: OWNER, text: '/ch work' });
    };

    expect(consumeInboundAtomically(inbound(), consume, dependencies).kind).toBe('intercepted');
    expect(consumeInboundAtomically(inbound(), consume, dependencies).kind).toBe('already-consumed');
    expect(executions).toBe(1);
  });

  it('commits a rejected owner command terminal when the role disappeared before execution', () => {
    revokeRole(OWNER, 'owner', null);

    const outcome = consumeInboundAtomically(
      inbound(),
      () => handleWechatTextForCh({ senderId: OWNER, platformId: OWNER, text: '/ch work' }),
      dependencies,
    );

    expect(outcome.kind).toBe('rejected');
    expect(getLogicalChannelBinding('wechat', OWNER, null)).toBeUndefined();
    expect(getDb().prepare('SELECT status FROM inbound_journal').get()).toEqual({ status: 'committed' });
  });
});
