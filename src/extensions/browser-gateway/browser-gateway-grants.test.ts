import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import {
  consumeGrant,
  createGrant,
  expireOldGrants,
  getGrant,
  markGrantApproved,
  markGrantRejected,
} from './browser-gateway-grants.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

describe('browser_gateway_foreground_grants', () => {
  it('persists a pending grant and reads it back', () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: 's1',
      site: 'twitter',
      command: 'timeline',
      args_json: JSON.stringify({ limit: 20 }),
      ttl_ms: 60_000,
    });

    expect(grant.status).toBe('pending');
    expect(getGrant(grant.token)).toMatchObject({ status: 'pending', site: 'twitter', command: 'timeline' });
  });

  it('approve → consume is single-use', () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: null,
      site: 'twitter',
      command: 'timeline',
      args_json: '{}',
      ttl_ms: 60_000,
    });

    markGrantApproved(grant.token);
    expect(getGrant(grant.token)?.status).toBe('approved');

    expect(consumeGrant(grant.token)).toBe(true);
    expect(getGrant(grant.token)?.status).toBe('consumed');

    expect(consumeGrant(grant.token)).toBe(false);
  });

  it('rejected grants cannot be consumed', () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: null,
      site: 'twitter',
      command: 'timeline',
      args_json: '{}',
      ttl_ms: 60_000,
    });

    markGrantRejected(grant.token);
    expect(consumeGrant(grant.token)).toBe(false);
    expect(getGrant(grant.token)?.status).toBe('rejected');
  });

  it('expireOldGrants flips stale pending rows', () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: null,
      site: 'twitter',
      command: 'timeline',
      args_json: '{}',
      ttl_ms: -1,
    });

    expireOldGrants();
    expect(getGrant(grant.token)?.status).toBe('expired');
    expect(consumeGrant(grant.token)).toBe(false);
  });
});
