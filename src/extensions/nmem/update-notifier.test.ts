import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../ops-alerts/index.js', () => ({ queueAdminNotice: vi.fn() }));
const { checkNmemUpdate } = await import('./update-notifier.js');
let directory: string;
let stateFile: string;
const available = {
  current_version: '0.10.101',
  latest_version: '0.10.102',
  update_available: true,
  registry_error: null,
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nmem-update-test-'));
  stateFile = path.join(directory, 'notifications.json');
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

describe('nmem update notifications', () => {
  it('stays silent on an up-to-date server and ignores downloaded-image status', async () => {
    const enqueue = vi.fn();
    expect(
      await checkNmemUpdate({
        stateFile,
        enqueue,
        readCheck: async () => ({ ...available, latest_version: '0.10.101', update_available: false, pulled: true }),
      }),
    ).toBe('current');
    expect(enqueue).not.toHaveBeenCalled();
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it('queues one notice per release, retaining deduplication across fresh calls and newer releases', async () => {
    const enqueue = vi.fn();
    const deps = { stateFile, enqueue, readCheck: async () => available };
    expect(await checkNmemUpdate(deps)).toBe('queued');
    expect(await checkNmemUpdate({ ...deps })).toBe('already-notified');
    expect(
      await checkNmemUpdate({ ...deps, readCheck: async () => ({ ...available, latest_version: '0.10.103' }) }),
    ).toBe('queued');
    expect(await checkNmemUpdate(deps)).toBe('already-notified');
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[0]).toEqual([
      expect.stringContaining('sudo ./nmemctl upgrade 0.10.102'),
      'nmem-update-0.10.102',
    ]);
    expect(enqueue.mock.calls[0][0]).toContain('服务器仍运行 0.10.101');
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual(['0.10.102', '0.10.103']);
  });

  it('retries a failed enqueue instead of marking the version notified', async () => {
    const deps = { stateFile, readCheck: async () => available };
    await expect(
      checkNmemUpdate({
        ...deps,
        enqueue: () => {
          throw new Error('no admin binding');
        },
      }),
    ).rejects.toThrow('no admin binding');
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(await checkNmemUpdate({ ...deps, enqueue: vi.fn() })).toBe('queued');
  });

  it.each([
    { ...available, latest_version: '0.10.101' },
    { ...available, latest_version: '0.9.999' },
  ])('never offers a downgrade or a reinstall', async (check) => {
    const enqueue = vi.fn();
    expect(await checkNmemUpdate({ stateFile, enqueue, readCheck: async () => check })).toBe('current');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...available, latest_version: '0.10.102-rc.1' },
    { ...available, latest_version: '0.10.102;shutdown' },
    { ...available, update_available: 'true' },
    { ...available, registry_error: 'unreachable' },
  ])('rejects unreliable version checks without delivering', async (check) => {
    const enqueue = vi.fn();
    await expect(checkNmemUpdate({ stateFile, enqueue, readCheck: async () => check })).rejects.toThrow();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('does not discard corrupt deduplication state', async () => {
    fs.writeFileSync(stateFile, 'broken');
    const enqueue = vi.fn();
    await expect(checkNmemUpdate({ stateFile, enqueue, readCheck: async () => available })).rejects.toThrow();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
