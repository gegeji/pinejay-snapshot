import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter, InboundEvent } from '../../shared/channels/adapter.js';
import { closeDb, getDb } from '../../shared/db/connection.js';
import { idemKey } from '../../shared/db/inbound-journal.js';
import { createChannelIngress } from './channel-ingress.js';
import { InboundStartupAdmission } from '../../shared/inbound/startup-admission.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const network = vi.hoisted(() => ({ online: true }));
vi.mock('../../shared/util/backoff.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/util/backoff.js')>()),
  isNetworkAvailable: async () => network.online,
}));

const adapter = { name: 'telegram', channelType: 'telegram' } as unknown as ChannelAdapter;

function message(id: string) {
  return { id, kind: 'chat-sdk' as const, content: { text: 'hello' }, timestamp: '2026-10-30T00:00:00.000Z' };
}

function eventFor(id: string): InboundEvent {
  return {
    channelType: 'telegram',
    platformId: 'telegram:1',
    threadId: null,
    message: { ...message(id), content: JSON.stringify(message(id).content) },
  };
}

function journalRow(event: InboundEvent): { status: string; attempts: number } | undefined {
  return getDb().prepare('SELECT status, attempts FROM inbound_journal WHERE idem_key = ?').get(idemKey(event)) as
    { status: string; attempts: number } | undefined;
}

function inboundEvents(kind: string): Array<{ severity: string; detail: Record<string, unknown> }> {
  return (
    getDb().prepare('SELECT severity, detail_json FROM runtime_events ORDER BY occurred_at').all() as Array<{
      severity: string;
      detail_json: string;
    }>
  )
    .map((row) => ({ severity: row.severity, detail: JSON.parse(row.detail_json) as Record<string, unknown> }))
    .filter((row) => row.detail.kind === kind);
}

function journalStatus(event: InboundEvent): string | undefined {
  const row = getDb().prepare('SELECT status FROM inbound_journal WHERE idem_key = ?').get(idemKey(event)) as
    { status: string } | undefined;
  return row?.status;
}

describe('channel ingress', () => {
  let admission: InboundStartupAdmission;
  const route = vi.fn<(event: InboundEvent) => Promise<void>>();
  const dispatchResponse = vi.fn();

  beforeEach(() => {
    initMigratedTestDb();
    admission = new InboundStartupAdmission();
    route.mockReset().mockResolvedValue(undefined);
    dispatchResponse.mockReset().mockResolvedValue('handled');
  });

  afterEach(() => closeDb());

  function ingress() {
    return createChannelIngress({
      admission,
      route,
      runTransaction: (work) => getDb().transaction(work)(),
      dispatchResponse,
    });
  }

  it('journals a message before the Host is ready and routes it only after ready, then commits it', async () => {
    const setup = ingress().setupChannelAdapter(adapter);
    const done = setup.onInbound('telegram:1', null, message('m1') as never);

    expect(journalStatus(eventFor('m1'))).toBe('received');
    await Promise.resolve();
    expect(route).not.toHaveBeenCalled();

    admission.openAfterReady();
    await done;

    expect(route).toHaveBeenCalledTimes(1);
    expect(route.mock.calls[0]![0]).toEqual(eventFor('m1'));
    expect(journalStatus(eventFor('m1'))).toBe('committed');
  });

  it('leaves the row for the next boot when shutdown starts before ready', async () => {
    const done = ingress().ingestInbound(eventFor('m2'), 'test');
    admission.stopForShutdown();
    await done;

    expect(route).not.toHaveBeenCalled();
    expect(journalStatus(eventFor('m2'))).toBe('received');
  });

  it('routes a redelivered message once', async () => {
    admission.openAfterReady();
    const { ingestInbound } = ingress();
    await ingestInbound(eventFor('m3'), 'test');
    await ingestInbound(eventFor('m3'), 'test');

    expect(route).toHaveBeenCalledTimes(1);
  });

  it('hands a button answer to the response chain only after ready', async () => {
    const setup = ingress().setupChannelAdapter(adapter);
    const answer = setup.onAction!('q1', 'yes', 'telegram:7');
    await Promise.resolve();
    expect(dispatchResponse).not.toHaveBeenCalled();

    admission.openAfterReady();
    await expect(answer).resolves.toBe('handled');
    expect(dispatchResponse).toHaveBeenCalledWith({
      questionId: 'q1',
      value: 'yes',
      userId: 'telegram:7',
      channelType: 'telegram',
      platformId: '',
      threadId: null,
    });
  });

  describe('when live routing fails', () => {
    beforeEach(() => {
      network.online = true;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries the message while the Host keeps running and commits it once routing succeeds', async () => {
      route.mockRejectedValueOnce(new Error('database is locked'));
      admission.openAfterReady();

      await ingress().ingestInbound(eventFor('r1'), 'test');

      expect(route).toHaveBeenCalledTimes(1);
      expect(journalRow(eventFor('r1'))).toEqual({ status: 'received', attempts: 1 });
      const failed = inboundEvents('inbound.route-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]!.severity).toBe('warn');
      expect(failed[0]!.detail).toMatchObject({ idemKey: idemKey(eventFor('r1')), attempts: 1 });
      expect(failed[0]!.detail.error).toContain('database is locked');

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(route).toHaveBeenCalledTimes(2);
      expect(route.mock.calls[1]![0]).toEqual(eventFor('r1'));
      expect(journalStatus(eventFor('r1'))).toBe('committed');
      expect(inboundEvents('inbound.route-recovered')).toHaveLength(1);
      expect(inboundEvents('inbound.route-recovered')[0]!.detail).toMatchObject({
        idemKey: idemKey(eventFor('r1')),
        attempts: 1,
      });
    });

    it('backs off between retries and dead-letters the message at the attempt cap', async () => {
      route.mockRejectedValue(new Error('extension failed'));
      admission.openAfterReady();

      await ingress().ingestInbound(eventFor('r2'), 'test');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(route).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

      expect(route).toHaveBeenCalledTimes(8);
      expect(journalRow(eventFor('r2'))).toEqual({ status: 'dead', attempts: 8 });
      const dead = inboundEvents('inbound.replay-dead-letter');
      expect(dead).toHaveLength(1);
      expect(dead[0]!.detail).toMatchObject({ idemKey: idemKey(eventFor('r2')), attempts: 8 });
      expect(inboundEvents('inbound.route-failed')).toHaveLength(7);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(route).toHaveBeenCalledTimes(8);
    });

    it('leaves a pending retry to the next boot once shutdown starts', async () => {
      route.mockRejectedValueOnce(new Error('database is locked'));
      admission.openAfterReady();

      await ingress().ingestInbound(eventFor('r3'), 'test');
      admission.stopForShutdown();
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(route).toHaveBeenCalledTimes(1);
      expect(journalRow(eventFor('r3'))).toEqual({ status: 'received', attempts: 1 });
    });

    it('defers a retry while the network is offline without spending an attempt', async () => {
      route.mockRejectedValueOnce(new Error('fetch failed'));
      admission.openAfterReady();

      await ingress().ingestInbound(eventFor('r4'), 'test');
      network.online = false;
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(route).toHaveBeenCalledTimes(1);
      expect(journalRow(eventFor('r4'))).toEqual({ status: 'received', attempts: 1 });

      network.online = true;
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(route).toHaveBeenCalledTimes(2);
      expect(journalStatus(eventFor('r4'))).toBe('committed');
    });

    it('does not route a retry for a row another owner already finished', async () => {
      route.mockRejectedValueOnce(new Error('database is locked'));
      admission.openAfterReady();
      const { ingestInbound } = ingress();

      await ingestInbound(eventFor('r5'), 'test');
      await ingestInbound(eventFor('r5'), 'test');
      expect(route).toHaveBeenCalledTimes(2);
      expect(journalStatus(eventFor('r5'))).toBe('committed');

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(route).toHaveBeenCalledTimes(2);
    });
  });

  describe('when the journal write fails', () => {
    let spoolPath: string;

    beforeEach(() => {
      spoolPath = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-ingress-spool-'));
      process.env.NANOCLAW_JOURNAL_SPOOL_PATH = spoolPath;
      getDb().exec('DROP TABLE inbound_journal');
    });

    afterEach(() => {
      delete process.env.NANOCLAW_JOURNAL_SPOOL_PATH;
      fs.rmSync(spoolPath, { recursive: true, force: true });
    });

    function spoolFiles(): string[] {
      return fs.readdirSync(spoolPath).filter((file) => !file.endsWith('.tmp'));
    }

    function journalFailureEvents(): Array<{ severity: string; detail: Record<string, unknown> }> {
      return (
        getDb().prepare('SELECT severity, detail_json FROM runtime_events').all() as Array<{
          severity: string;
          detail_json: string;
        }>
      )
        .map((row) => ({ severity: row.severity, detail: JSON.parse(row.detail_json) as Record<string, unknown> }))
        .filter((row) => row.detail.kind === 'inbound.journal-write-failed');
    }

    it('spools the event, reports it, still routes it, and drops the spool file once routing succeeds', async () => {
      let finishRoute!: () => void;
      route.mockImplementation(() => new Promise<void>((resolve) => (finishRoute = resolve)));
      admission.openAfterReady();

      const done = ingress().ingestInbound(eventFor('s1'), 'test');

      expect(spoolFiles()).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(path.join(spoolPath, spoolFiles()[0]!), 'utf8'))).toEqual(eventFor('s1'));
      const events = journalFailureEvents();
      expect(events).toHaveLength(1);
      expect(events[0]!.severity).toBe('critical');
      expect(events[0]!.detail).toMatchObject({ idemKey: idemKey(eventFor('s1')), spooled: true });

      await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
      expect(route.mock.calls[0]![0]).toEqual(eventFor('s1'));
      finishRoute();
      await done;

      expect(spoolFiles()).toEqual([]);
    });

    it('keeps the spool file for boot replay when routing fails', async () => {
      route.mockRejectedValue(new Error('route failed'));
      admission.openAfterReady();

      await ingress().ingestInbound(eventFor('s2'), 'test');

      expect(route).toHaveBeenCalledTimes(1);
      expect(spoolFiles()).toHaveLength(1);
    });

    it('keeps the spool file when shutdown starts before ready', async () => {
      const done = ingress().ingestInbound(eventFor('s3'), 'test');
      admission.stopForShutdown();
      await done;

      expect(route).not.toHaveBeenCalled();
      expect(spoolFiles()).toHaveLength(1);
    });
  });
});
