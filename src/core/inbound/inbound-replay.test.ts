import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routeInbound = vi.fn<(...args: unknown[]) => Promise<void>>();
const isNetworkAvailable = vi.fn<() => Promise<boolean>>();

vi.mock('../router.js', () => ({ routeInbound: (...args: unknown[]) => routeInbound(...args) }));
vi.mock('../../shared/util/backoff.js', () => ({
  isNetworkAvailable: () => isNetworkAvailable(),
  nextDelayMs: () => 0,
  sleep: () => Promise.resolve(),
}));

import type { InboundEvent } from '../../shared/channels/adapter.js';
import { closeDb, getDb } from '../../shared/db/connection.js';
import { countByStatus, idemKey, recordObserved } from '../../shared/db/inbound-journal.js';
import { InboundStartupAdmission } from '../../shared/inbound/startup-admission.js';
import { replayInboundJournal as replayWithRetry } from './inbound-replay.js';
import { createInboundRetry } from './inbound-retry.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let admission: InboundStartupAdmission;
function replayInboundJournal(): Promise<void> {
  return replayWithRetry(createInboundRetry({ admission, route: (e) => routeInbound(e), owner: 'live:test' }));
}

function event(id: string): InboundEvent {
  return {
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
    message: { id, kind: 'chat-sdk', content: '{"text":"hi"}', timestamp: '2026-06-04T12:00:00.000Z' },
  };
}

function seed(id: string): void {
  recordObserved(event(id));
  getDb()
    .prepare("UPDATE inbound_journal SET received_at = '2020-01-01T00:00:00.000Z' WHERE idem_key = ?")
    .run(idemKey(event(id)));
}

let lockDir: string;

beforeEach(() => {
  lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-replay-lock-'));
  process.env.NANOCLAW_REPLAY_LOCK_PATH = path.join(lockDir, 'runtime.lock');
  initMigratedTestDb();
  admission = new InboundStartupAdmission();
  routeInbound.mockReset();
  isNetworkAvailable.mockReset();
  isNetworkAvailable.mockResolvedValue(true);
  delete process.env.NANOCLAW_NO_REPLAY;
});

afterEach(() => {
  closeDb();
  delete process.env.NANOCLAW_REPLAY_LOCK_PATH;
  fs.rmSync(lockDir, { recursive: true, force: true });
});

describe('replayInboundJournal', () => {
  it('defers when offline (no routeInbound, rows stay received)', async () => {
    isNetworkAvailable.mockResolvedValue(false);
    seed('m1');
    await replayInboundJournal();
    expect(routeInbound).not.toHaveBeenCalled();
    expect(countByStatus('received')).toBe(1);
  });

  it('no-ops when NANOCLAW_NO_REPLAY=1', async () => {
    process.env.NANOCLAW_NO_REPLAY = '1';
    seed('m1');
    await replayInboundJournal();
    expect(routeInbound).not.toHaveBeenCalled();
    expect(countByStatus('received')).toBe(1);
  });

  it('replays received rows and commits them on success', async () => {
    routeInbound.mockResolvedValue(undefined);
    seed('m1');
    seed('m2');
    await replayInboundJournal();
    expect(routeInbound).toHaveBeenCalledTimes(2);
    expect(countByStatus('committed')).toBe(2);
    expect(countByStatus('received')).toBe(0);
  });

  it('commits a fail-closed adapter control receipt without routing it', async () => {
    const sensitive = event('pairing-code');
    sensitive.message.replayDisposition = 'discard';
    sensitive.message.content = '{"text":"[redacted Telegram control candidate]"}';
    recordObserved(sensitive);
    getDb()
      .prepare("UPDATE inbound_journal SET received_at = '2020-01-01T00:00:00.000Z' WHERE idem_key = ?")
      .run(idemKey(sensitive));

    await replayInboundJournal();

    expect(routeInbound).not.toHaveBeenCalled();
    expect(countByStatus('committed')).toBe(1);
  });

  it('a failing row bumps attempts, stays received, and is retried once the Host is ready', async () => {
    routeInbound.mockRejectedValueOnce(new Error('transient')).mockResolvedValue(undefined);
    seed('m1');
    await replayInboundJournal();
    const row = getDb()
      .prepare('SELECT status, attempts FROM inbound_journal WHERE idem_key = ?')
      .get(idemKey(event('m1'))) as { status: string; attempts: number };
    expect(row.status).toBe('received');
    expect(row.attempts).toBe(1);
    expect(routeInbound).toHaveBeenCalledTimes(1);

    admission.openAfterReady();
    await vi.waitFor(() => expect(countByStatus('committed')).toBe(1));
    expect(routeInbound).toHaveBeenCalledTimes(2);
    const kinds = (getDb().prepare('SELECT kind FROM runtime_events ORDER BY occurred_at').all() as { kind: string }[])
      .map((r) => r.kind)
      .filter((k) => k.startsWith('inbound.route-'));
    expect(kinds).toEqual(['inbound.route-failed', 'inbound.route-recovered']);
  });

  it('dead-letters a poison row at the cap and records a runtime event', async () => {
    routeInbound.mockRejectedValue(new Error('always'));
    seed('m1');
    getDb()
      .prepare('UPDATE inbound_journal SET attempts = 7 WHERE idem_key = ?')
      .run(idemKey(event('m1')));
    await replayInboundJournal();
    expect(countByStatus('dead')).toBe(1);
    const ev = getDb().prepare("SELECT kind FROM runtime_events WHERE kind = 'inbound.replay-dead-letter'").get() as
      { kind: string } | undefined;
    expect(ev?.kind).toBe('inbound.replay-dead-letter');
  });

  it('dead-letters a corrupt payload immediately (cannot ever parse)', async () => {
    seed('m1');
    getDb()
      .prepare('UPDATE inbound_journal SET payload = ? WHERE idem_key = ?')
      .run('not json{', idemKey(event('m1')));
    await replayInboundJournal();
    expect(routeInbound).not.toHaveBeenCalled();
    expect(countByStatus('dead')).toBe(1);
  });
});
