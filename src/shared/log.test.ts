import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from './db/connection.js';
import { getRuntimeEvents } from './db/runtime-events.js';
import { installProcessErrorLogging, log } from './log.js';
import { initMigratedTestDb } from './db/__tests__/migrated-test-db.js';

function captureWrites(stream: 'stdout' | 'stderr') {
  const chunks: string[] = [];
  const spy = vi.spyOn(process[stream], 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { chunks, spy };
}

describe('log — by-value secret redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redacts a provider-shaped secret interpolated into the message', () => {
    const { chunks } = captureWrites('stdout');
    log.info(`fetched with key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ ok`);
    const out = chunks.join('');
    expect(out).not.toContain('sk-ant-');
    expect(out).toContain('[secret-redacted]');
  });

  it('redacts a secret value nested in the data payload, regardless of field name', () => {
    const { chunks } = captureWrites('stdout');
    log.info('debug dump', { note: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', safe: 'visible' });
    const out = chunks.join('');
    expect(out).not.toContain('ghp_');
    expect(out).toContain('[secret-redacted]');
    expect(out).toContain('visible');
  });

  it('redacts secrets embedded in an Error message and stack', () => {
    const { chunks } = captureWrites('stderr');
    const err = new Error('request failed for AKIAABCDEFGHIJKLMNOP'); // gitleaks:allow -- Synthetic fixture or example; no live credential.
    log.error('upstream call failed', { err });
    const out = chunks.join('');
    expect(out).not.toContain('AKIAABCDEFGHIJKLMNOP'); // gitleaks:allow -- Synthetic fixture or example; no live credential.
    expect(out).toContain('[secret-redacted]');
  });

  it('leaves ordinary log lines untouched', () => {
    const { chunks } = captureWrites('stdout');
    log.info('container started', { groupId: 'feed_intel', pid: 4242 });
    const out = chunks.join('');
    expect(out).toContain('container started');
    expect(out).toContain('feed_intel');
    expect(out).toContain('4242');
  });
});

describe('log — process-level handlers redact recordRuntimeEvent writes', () => {
  beforeAll(() => {
    installProcessErrorLogging();
  });

  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    vi.restoreAllMocks();
  });

  it('redacts a secret in err.message/stack before writing the uncaughtException meta-event to runtime_events', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const err = new Error('upstream call leaked sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ');
    process.emit('uncaughtException', err);

    await vi.waitFor(() => {
      const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
      expect(rows.length).toBeGreaterThan(0);
    });

    const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
    const detail = JSON.parse(rows[0].detail_json) as { originalKind: string; error: string };
    expect(detail.originalKind).toBe('uncaught-exception');
    expect(detail.error).not.toContain('sk-ant-');
    expect(detail.error).toContain('[secret-redacted]');
  });

  it('redacts a secret in reason.message/stack before writing the unhandledRejection meta-event to runtime_events', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const reason = new Error('refresh failed for ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    process.emit('unhandledRejection', reason, Promise.resolve());

    await vi.waitFor(() => {
      const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
      expect(rows.length).toBeGreaterThan(0);
    });

    const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
    const detail = JSON.parse(rows[0].detail_json) as { originalKind: string; error: string };
    expect(detail.originalKind).toBe('unhandled-rejection');
    expect(detail.error).not.toContain('ghp_');
    expect(detail.error).toContain('[secret-redacted]');
  });
});

describe('installProcessErrorLogging', () => {
  it('does not add duplicate process handlers', () => {
    installProcessErrorLogging();
    const afterFirstInstall = {
      exceptions: process.listenerCount('uncaughtException'),
      rejections: process.listenerCount('unhandledRejection'),
    };

    expect(installProcessErrorLogging()).toBe(false);
    expect(process.listenerCount('uncaughtException')).toBe(afterFirstInstall.exceptions);
    expect(process.listenerCount('unhandledRejection')).toBe(afterFirstInstall.rejections);
  });
});
