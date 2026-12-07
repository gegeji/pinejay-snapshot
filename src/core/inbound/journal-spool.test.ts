import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { InboundEvent } from '../../shared/channels/adapter.js';
import { closeDb } from '../../shared/db/connection.js';
import { countByStatus, idemKey } from '../../shared/db/inbound-journal.js';
import { harvestSpool, removeSpooledObservation, spoolObservation } from './journal-spool.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function event(id: string): InboundEvent {
  return {
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
    message: { id, kind: 'chat-sdk', content: '{"text":"hi"}', timestamp: '2026-06-04T12:00:00.000Z' },
  };
}

let spoolPath: string;

beforeEach(() => {
  spoolPath = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-journal-spool-'));
  process.env.NANOCLAW_JOURNAL_SPOOL_PATH = spoolPath;
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  delete process.env.NANOCLAW_JOURNAL_SPOOL_PATH;
  fs.rmSync(spoolPath, { recursive: true, force: true });
});

function spoolFiles(): string[] {
  return fs.readdirSync(spoolPath).filter((f) => !f.endsWith('.tmp'));
}

describe('journal spool', () => {
  it('spool → harvest re-journals the event exactly once and removes the file', () => {
    expect(spoolObservation(event('m1'))).toBe(true);
    expect(spoolFiles()).toHaveLength(1);

    const first = harvestSpool();
    expect(first).toEqual({ recovered: 1, corrupt: 0, failed: 0 });
    expect(countByStatus('received')).toBe(1);
    expect(spoolFiles()).toHaveLength(0);

    expect(harvestSpool()).toEqual({ recovered: 0, corrupt: 0, failed: 0 });
    expect(countByStatus('received')).toBe(1);
  });

  it('spooling the same event twice keeps one file (idem-key addressed)', () => {
    spoolObservation(event('m1'));
    spoolObservation(event('m1'));
    expect(spoolFiles()).toHaveLength(1);
  });

  it('removeSpooledObservation clears the file after a successful live route', () => {
    spoolObservation(event('m1'));
    removeSpooledObservation(event('m1'));
    expect(spoolFiles()).toHaveLength(0);
    expect(harvestSpool()).toEqual({ recovered: 0, corrupt: 0, failed: 0 });
  });

  it('quarantines a corrupt file as .bad instead of looping on it', () => {
    fs.writeFileSync(path.join(spoolPath, 'deadbeef.json'), 'not-json');
    const result = harvestSpool();
    expect(result).toEqual({ recovered: 0, corrupt: 1, failed: 0 });
    expect(fs.readdirSync(spoolPath)).toEqual(['deadbeef.json.bad']);
  });

  it('idemKey stays derivable from a spooled-and-reparsed event (round-trip)', () => {
    const original = event('m1');
    spoolObservation(original);
    const [file] = spoolFiles();
    const reparsed = JSON.parse(fs.readFileSync(path.join(spoolPath, file), 'utf8')) as InboundEvent;
    expect(idemKey(reparsed)).toBe(idemKey(original));
  });
});
