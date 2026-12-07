import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./dict-index.js', () => ({ lookupHeadword: () => null }));

import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';
import type { HostService } from '../../shared/contracts/host-service.js';
import { getAuditEvents } from '../../shared/db/audit-events.js';
import { closeDb, getDb, initDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { log } from '../../shared/log.js';
import { HostServiceSupervisor } from '../../core/extension-runtime/host-services.js';
import { eudicHostExtension } from './extension.js';
import { readAllEudicWords } from './store.js';

let dir = '';

async function hostStart(settings: Record<string, string | undefined>) {
  const services: HostService<unknown>[] = [];
  eudicHostExtension.setup({
    settings: { get: (key: string) => settings[key], processEnv: () => ({}) },
    registerService: (service: HostService<unknown>) => services.push(service),
  } as never);
  const events: HostExtensionEvent[] = [];
  const supervisor = new HostServiceSupervisor(
    services.map((service) => ({ extensionId: eudicHostExtension.id, service })),
    {
      context: { rehearsal: false },
      recordEvent: (event) => events.push(event),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    },
  );
  await supervisor.startPhase('prepare');
  return events.filter((event) => event.detail.kind !== 'extension.started');
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'eudic-extension-'));
  initDb(':memory:');
  runMigrations(getDb());
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe('Eudic startup import with a pinned export file', () => {
  it('imports and removes the pinned CSV, then starts quietly while the file is gone', async () => {
    const pinned = path.join(dir, 'pinned.csv');
    writeFileSync(pinned, '#,单词,音标,解释,笔记\n1,alpha,/a/,"a definition for alpha",note');
    const error = vi.spyOn(log, 'error');

    expect(await hostStart({ EUDIC_EXPORT_CSV: pinned })).toEqual([]);
    expect(existsSync(pinned)).toBe(false);
    expect(readAllEudicWords().map((word) => word.word)).toEqual(['alpha']);

    expect(await hostStart({ EUDIC_EXPORT_CSV: pinned })).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    expect(getAuditEvents({ limit: 50 }).filter((event) => event.status === 'failed')).toEqual([]);
    expect(readAllEudicWords().map((word) => word.word)).toEqual(['alpha']);
  });

  it('still reports a pinned path that exists but cannot be read as a file', async () => {
    const pinned = path.join(dir, 'not-a-file.csv');
    mkdirSync(pinned);
    const error = vi.spyOn(log, 'error');

    await hostStart({ EUDIC_EXPORT_CSV: pinned });
    expect(error).toHaveBeenCalledWith(
      'Eudic snapshot import failed; retaining the source CSV',
      expect.objectContaining({ err: expect.objectContaining({ code: 'EISDIR' }) }),
    );
  });
});
