import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorded: Array<{ severity: string; kind: string; detail: Record<string, unknown> }> = [];

vi.mock('../../shared/db/runtime-events.js', () => ({
  recordRuntimeEvent: (input: { severity: string; detail: Record<string, unknown> }) => {
    recorded.push({ severity: input.severity, kind: String(input.detail.kind), detail: input.detail });
    return 'evt-test';
  },
  getRuntimeEvents: (query: { kinds?: string[]; limit?: number }) =>
    recorded
      .map((e, i) => ({ id: `evt-${i}`, kind: e.kind, detail_json: JSON.stringify(e.detail) }))
      .filter((e) => !query.kinds || query.kinds.includes(e.kind))
      .reverse()
      .slice(0, query.limit),
}));

const { assessReceipt, checkBackupFreshness, resetBackupFreshnessState } = await import('./backup-freshness.js');

const NOW = new Date('2026-09-25T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const receipt = (fields: Record<string, unknown>) => JSON.stringify(fields);

beforeEach(() => {
  recorded.length = 0;
  resetBackupFreshnessState();
});

describe('assessReceipt', () => {
  it('treats a missing receipt as nothing to watch', () => {
    expect(assessReceipt(null, NOW)).toEqual({ status: 'absent' });
  });

  it('accepts a successful run inside the allowed age', () => {
    expect(assessReceipt(receipt({ ok: true, finishedAt: hoursAgo(10) }), NOW)).toMatchObject({
      status: 'fresh',
      ageHours: 10,
    });
  });

  it('flags a successful run that is too old as overdue', () => {
    expect(assessReceipt(receipt({ ok: true, finishedAt: hoursAgo(40) }), NOW)).toMatchObject({
      status: 'stale',
      reason: 'overdue',
      ageHours: 40,
    });
  });

  it('flags a failed run at once and carries its error text', () => {
    expect(assessReceipt(receipt({ ok: false, finishedAt: hoursAgo(1), error: 'rsync failed' }), NOW)).toMatchObject({
      status: 'stale',
      reason: 'failed',
      error: 'rsync failed',
    });
    expect(assessReceipt(receipt({ ok: false, finishedAt: hoursAgo(1), failures: 3 }), NOW)).toMatchObject({
      reason: 'failed',
      error: '3 step(s) failed',
    });
  });

  it('announces a successful pull that moved more than a gigabyte', () => {
    expect(
      assessReceipt(receipt({ ok: true, finishedAt: hoursAgo(1), bytesReceived: 1_500_000_000 }), NOW),
    ).toMatchObject({ status: 'stale', reason: 'oversized', error: 'pulled 1500 MB in one run' });
    expect(assessReceipt(receipt({ ok: true, finishedAt: hoursAgo(1), bytesReceived: 65_000_000 }), NOW)).toMatchObject(
      {
        status: 'fresh',
      },
    );
  });

  it('flags an unreadable receipt as failed rather than skipping it', () => {
    expect(assessReceipt('{not json', NOW)).toMatchObject({ status: 'stale', reason: 'failed' });
  });
});

describe('checkBackupFreshness', () => {
  function run(receipts: Partial<Record<'mac-pull', string>>, now = NOW) {
    return checkBackupFreshness({ now: () => now, readReceipt: (target) => receipts[target] ?? null });
  }

  it('records nothing on a machine with no receipts', () => {
    run({});
    expect(recorded).toEqual([]);
  });

  it('warns once per state change, repeats daily, and announces recovery', () => {
    const stale = { 'mac-pull': receipt({ ok: true, finishedAt: hoursAgo(40) }) };
    run(stale);
    run(stale, new Date(NOW.getTime() + 3_600_000));
    expect(recorded.map((e) => [e.kind, e.detail.target, e.detail.reason])).toEqual([
      ['backup.stale', 'mac-pull', 'overdue'],
    ]);

    run(stale, new Date(NOW.getTime() + 25 * 3_600_000));
    expect(recorded).toHaveLength(2);

    run({ 'mac-pull': receipt({ ok: true, finishedAt: NOW.toISOString() }) });
    expect(recorded[2]).toMatchObject({ severity: 'warn', kind: 'backup.recovered', detail: { target: 'mac-pull' } });
  });

  it('re-warns when a stale target changes from overdue to failed', () => {
    run({ 'mac-pull': receipt({ ok: true, finishedAt: hoursAgo(40) }) });
    run({ 'mac-pull': receipt({ ok: false, finishedAt: hoursAgo(1), error: 'rsync failed' }) });
    expect(recorded.map((e) => e.detail.reason)).toEqual(['overdue', 'failed']);
  });

  it('flags a receipt that exists but cannot be read as failed', () => {
    checkBackupFreshness({
      now: () => NOW,
      readReceipt: () => {
        throw new Error('EACCES: permission denied');
      },
    });
    expect(recorded.map((e) => [e.detail.target, e.detail.reason])).toEqual([['mac-pull', 'failed']]);
    expect(recorded[0].detail.error).toContain('EACCES');
  });

  it('announces recovery after a Host restart that forgot the stale state', () => {
    run({ 'mac-pull': receipt({ ok: false, finishedAt: hoursAgo(1), error: 'rsync failed' }) });
    resetBackupFreshnessState();
    run({ 'mac-pull': receipt({ ok: true, finishedAt: NOW.toISOString() }) });
    expect(recorded.map((e) => [e.kind, e.detail.target])).toEqual([
      ['backup.stale', 'mac-pull'],
      ['backup.recovered', 'mac-pull'],
    ]);
    run({ 'mac-pull': receipt({ ok: true, finishedAt: NOW.toISOString() }) });
    resetBackupFreshnessState();
    run({ 'mac-pull': receipt({ ok: true, finishedAt: NOW.toISOString() }) });
    expect(recorded).toHaveLength(2);
  });

  it('keeps a target stale across a restart while it keeps failing', () => {
    const failed = { 'mac-pull': receipt({ ok: false, finishedAt: hoursAgo(1), error: 'rsync failed' }) };
    run(failed);
    resetBackupFreshnessState();
    run(failed);
    expect(recorded.map((e) => e.kind)).toEqual(['backup.stale', 'backup.stale']);
  });

  it('does not announce recovery for a target that was never stale', () => {
    run({ 'mac-pull': receipt({ ok: true, finishedAt: hoursAgo(2) }) });
    expect(recorded).toEqual([]);
  });
});
