import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { InboundEvent } from '../channels/adapter.js';
import { closeDb, getDb } from './connection.js';
import {
  claimForReplay,
  claimForLiveRouting,
  countByStatus,
  idemKey,
  markCommitted,
  markDead,
  recordRouteFailure,
  pruneInboundJournal,
  reclaimOrphanedClaims,
  recordCommittedObservation,
  recordObserved,
  updateUnclaimedObservedPayload,
  updateObservedPayload,
} from './inbound-journal.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function event(over: Partial<InboundEvent> = {}): InboundEvent {
  return {
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
    message: {
      id: 'telegram:-100:42',
      kind: 'chat-sdk',
      content: '{"text":"hi"}',
      timestamp: '2026-06-04T12:00:00.000Z',
    },
    ...over,
  };
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

describe('inbound-journal — idemKey', () => {
  it('composes channel:platform:thread:msgid with null thread as empty segment', () => {
    expect(idemKey(event())).toBe('telegram:telegram:-100::telegram:-100:42');
    expect(idemKey(event({ threadId: '39' }))).toBe('telegram:telegram:-100:39:telegram:-100:42');
  });

  it('distinguishes the no-thread case from a real thread (null !== "")', () => {
    expect(idemKey(event({ threadId: null }))).not.toBe(idemKey(event({ threadId: '0' })));
  });
});

describe('inbound-journal — recordObserved', () => {
  it('first observation is fresh and received; re-observation is a no-op dedupe', () => {
    const e = event();
    const first = recordObserved(e);
    expect(first).toEqual({ fresh: true, status: 'received' });
    const second = recordObserved(e);
    expect(second).toEqual({ fresh: false, status: 'received' });
    expect(countByStatus('received')).toBe(1);
  });

  it('after markCommitted, re-observation returns the committed terminal status (short-circuit)', () => {
    const e = event();
    recordObserved(e);
    expect(claimForLiveRouting(idemKey(e), 'live-A')).toBe(true);
    markCommitted(idemKey(e), 'live-A', 'received');
    const again = recordObserved(e);
    expect(again.fresh).toBe(false);
    expect(again.status).toBe('committed');
  });

  it('persists the verbatim payload for replay', () => {
    const e = event({ message: { ...event().message, content: '{"text":"keep me"}' } });
    recordObserved(e);
    const row = getDb().prepare('SELECT payload FROM inbound_journal WHERE idem_key = ?').get(idemKey(e)) as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toEqual(e);
  });

  it('upgrades a received minimal receipt without changing a terminal row', () => {
    const minimal = event({ message: { ...event().message, content: '{"text":"photo","attachment":"pending"}' } });
    const enriched = event({ message: { ...event().message, content: '{"text":"photo","attachment":"bytes"}' } });
    recordObserved(minimal);
    expect(claimForLiveRouting(idemKey(enriched), 'live-A')).toBe(true);
    updateObservedPayload(enriched, 'live-A');
    let row = getDb().prepare('SELECT payload FROM inbound_journal WHERE idem_key = ?').get(idemKey(enriched)) as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toEqual(enriched);

    markCommitted(idemKey(enriched), 'live-A', 'received');
    updateObservedPayload(minimal, 'live-A');
    row = getDb().prepare('SELECT payload FROM inbound_journal WHERE idem_key = ?').get(idemKey(enriched)) as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toEqual(enriched);
  });

  it('restores an unclaimed control candidate for ordinary replay but cannot rewrite a claimed row', () => {
    const redacted = event({
      message: {
        ...event().message,
        content: '{"text":"[redacted]"}',
        replayDisposition: 'discard',
      },
    });
    const ordinary = event({ message: { ...event().message, content: '{"text":"2026"}' } });
    recordObserved(redacted);

    expect(updateUnclaimedObservedPayload(ordinary)).toBe(true);
    let row = getDb().prepare('SELECT payload FROM inbound_journal WHERE idem_key = ?').get(idemKey(ordinary)) as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toEqual(ordinary);

    expect(claimForLiveRouting(idemKey(ordinary), 'live-A')).toBe(true);
    expect(updateUnclaimedObservedPayload(redacted)).toBe(false);
    row = getDb().prepare('SELECT payload FROM inbound_journal WHERE idem_key = ?').get(idemKey(ordinary)) as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toEqual(ordinary);
  });
});

describe('inbound-journal — terminal transitions', () => {
  it('a route failure below the cap increments attempts, records error, and resets to received (releases claim)', () => {
    const e = event();
    recordObserved(e);
    claimForReplay('boot-A');
    expect(recordRouteFailure(idemKey(e), 'boot-A', 'replaying', new Error('boom'), 8)).toEqual({
      status: 'received',
      attempts: 1,
    });
    const row = getDb()
      .prepare('SELECT status, owner, attempts, last_error FROM inbound_journal WHERE idem_key = ?')
      .get(idemKey(e)) as { status: string; owner: string | null; attempts: number; last_error: string };
    expect(row.status).toBe('received');
    expect(row.owner).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain('boom');
  });

  it('the route failure that reaches the cap is terminal', () => {
    const e = event();
    recordObserved(e);
    getDb().prepare('UPDATE inbound_journal SET attempts = 7 WHERE idem_key = ?').run(idemKey(e));
    expect(claimForLiveRouting(idemKey(e), 'live-A')).toBe(true);
    expect(recordRouteFailure(idemKey(e), 'live-A', 'received', new Error('poison'), 8)).toEqual({
      status: 'dead',
      attempts: 8,
    });
    expect(countByStatus('dead')).toBe(1);
    expect(claimForLiveRouting(idemKey(e), 'live-B')).toBe(false);
  });

  it('markDead is terminal and not re-claimable', () => {
    const e = event();
    recordObserved(e);
    claimForReplay('boot-A');
    markDead(idemKey(e), 'boot-A', 'replaying', new Error('poison'));
    expect(countByStatus('dead')).toBe(1);
    expect(claimForReplay('boot-A')).toHaveLength(0);
  });

  it('allows one live owner and a late loser cannot regress committed to received', () => {
    const e = event();
    const key = idemKey(e);
    recordObserved(e);

    expect(claimForLiveRouting(key, 'live-A')).toBe(true);
    expect(claimForLiveRouting(key, 'live-B')).toBe(false);
    expect(markCommitted(key, 'live-A', 'received')).toBe(true);
    expect(recordRouteFailure(key, 'live-B', 'received', new Error('late failure'), 8)).toBeNull();

    const row = getDb()
      .prepare('SELECT status, owner, attempts, last_error FROM inbound_journal WHERE idem_key = ?')
      .get(key) as { status: string; owner: string | null; attempts: number; last_error: string | null };
    expect(row).toEqual({ status: 'committed', owner: 'live-A', attempts: 0, last_error: null });
  });

  it('records an adapter-local command directly as terminal', () => {
    const e = event({ message: { ...event().message, id: 'local-command', content: '{"text":"/ch work"}' } });
    recordCommittedObservation(e);

    expect(recordObserved(e)).toEqual({ fresh: false, status: 'committed' });
    expect(claimForReplay('boot-A')).toHaveLength(0);
  });
});

describe('inbound-journal — claimForReplay (atomic, single-owner)', () => {
  it('claims only received rows and tags them with the owner', () => {
    recordObserved(event({ message: { ...event().message, id: 'm1' } }));
    recordObserved(event({ message: { ...event().message, id: 'm2' } }));
    const claimed = claimForReplay('boot-A');
    expect(claimed.map((r) => r.idem_key).sort()).toEqual(
      ['telegram:telegram:-100::m1', 'telegram:telegram:-100::m2'].sort(),
    );
    expect(countByStatus('replaying')).toBe(2);
  });

  it('a second claimer gets nothing once the first has claimed (no double-claim)', () => {
    recordObserved(event());
    const a = claimForReplay('boot-A');
    const b = claimForReplay('boot-B');
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  it('reclaimOrphanedClaims returns replaying rows to received (prior crashed boot)', () => {
    recordObserved(event());
    claimForReplay('boot-A');
    expect(countByStatus('replaying')).toBe(1);
    const reclaimed = reclaimOrphanedClaims();
    expect(reclaimed).toBe(1);
    expect(countByStatus('received')).toBe(1);
    expect(claimForReplay('boot-B')).toHaveLength(1);
  });

  it('with a cutoff, claims only rows received BEFORE it (excludes this-boot live rows)', () => {
    recordObserved(event({ message: { ...event().message, id: 'old' } }));
    getDb()
      .prepare("UPDATE inbound_journal SET received_at = '2020-01-01T00:00:00.000Z' WHERE idem_key = ?")
      .run('telegram:telegram:-100::old');
    recordObserved(event({ message: { ...event().message, id: 'live' } }));
    getDb()
      .prepare("UPDATE inbound_journal SET received_at = '2030-01-01T00:00:00.000Z' WHERE idem_key = ?")
      .run('telegram:telegram:-100::live');

    const claimed = claimForReplay('boot-A', '2025-01-01T00:00:00.000Z');
    expect(claimed.map((r) => r.idem_key)).toEqual(['telegram:telegram:-100::old']);
    expect(countByStatus('received')).toBe(1);
  });
});

describe('inbound-journal — pruneInboundJournal', () => {
  it('prunes only terminal rows older than the cutoff; never received/replaying', () => {
    const committed = event({ message: { ...event().message, id: 'old-committed' } });
    recordObserved(committed);
    expect(claimForLiveRouting(idemKey(committed), 'live-A')).toBe(true);
    markCommitted(idemKey(committed), 'live-A', 'received');
    getDb()
      .prepare("UPDATE inbound_journal SET committed_at = '2026-01-01T00:00:00.000Z' WHERE idem_key = ?")
      .run(idemKey(committed));

    recordObserved(event({ message: { ...event().message, id: 'fresh-received' } }));

    const deleted = pruneInboundJournal('2026-06-01T00:00:00.000Z');
    expect(deleted).toBe(1);
    expect(countByStatus('committed')).toBe(0);
    expect(countByStatus('received')).toBe(1);
  });
});
