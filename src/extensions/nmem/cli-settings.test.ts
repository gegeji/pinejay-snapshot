import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cli-nmem-settings' };
});

const TEST_DIR = '/tmp/nanoclaw-test-cli-nmem-settings';

import { closeDb } from '../../shared/db/index.js';
import { dispatch } from '../../core/cli/dispatch.js';
import { installCliRegistry } from '../../core/cli/registry.js';
import { nmemSettingsCommands } from './cli-settings.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

installCliRegistry({ commands: nmemSettingsCommands });

describe('nmem-settings-list / get / set / unset', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('list starts empty', async () => {
    const resp = await dispatch({ id: '1', command: 'nmem-settings-list', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) expect(resp.data).toEqual([]);
  });

  it('get on an unset default scope returns an inherited placeholder, not a DB row', async () => {
    const resp = await dispatch({ id: '1', command: 'nmem-settings-get', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toEqual({
        scope_type: 'default',
        scope_id: '',
        export_mode: 'inherit',
        working_memory_mode: 'inherit',
        write_mode: 'inherit',
        capability_mode: 'inherit',
        space: null,
        inherited: true,
      });
    }
  });

  it('get rejects a scope-type other than default/logical_channel/messaging_group', async () => {
    const resp = await dispatch(
      { id: '1', command: 'nmem-settings-get', args: { scope_type: 'bogus' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('--scope-type must be one of');
  });

  it('get requires --scope-id for a non-default scope-type', async () => {
    const resp = await dispatch(
      { id: '1', command: 'nmem-settings-get', args: { scope_type: 'logical_channel' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('--scope-id is required');
  });

  it('set rejects an empty request (no field to set)', async () => {
    const resp = await dispatch({ id: '1', command: 'nmem-settings-set', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('Nothing to set');
  });

  it('set rejects an invalid --export-mode', async () => {
    const resp = await dispatch(
      { id: '1', command: 'nmem-settings-set', args: { export_mode: 'sometimes' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('--export-mode must be one of');
  });

  it('set rejects an invalid --capability-mode', async () => {
    const resp = await dispatch(
      { id: '1', command: 'nmem-settings-set', args: { capability_mode: 'god-mode' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('--capability-mode must be one of');
  });

  it('set persists the given modes and get reflects them back', async () => {
    const setResp = await dispatch(
      {
        id: '1',
        command: 'nmem-settings-set',
        args: { export_mode: 'enabled', working_memory_mode: 'disabled' },
      },
      { caller: 'host' },
    );
    expect(setResp.ok).toBe(true);
    if (setResp.ok) {
      expect(setResp.data).toMatchObject({
        scope_type: 'default',
        scope_id: '',
        export_mode: 'enabled',
        working_memory_mode: 'disabled',
        write_mode: 'inherit',
        capability_mode: 'inherit',
      });
    }

    const getResp = await dispatch({ id: '2', command: 'nmem-settings-get', args: {} }, { caller: 'host' });
    expect(getResp.ok).toBe(true);
    if (getResp.ok) {
      expect(getResp.data).toMatchObject({ export_mode: 'enabled', working_memory_mode: 'disabled' });
    }

    const listResp = await dispatch({ id: '3', command: 'nmem-settings-list', args: {} }, { caller: 'host' });
    expect(listResp.ok).toBe(true);
    if (listResp.ok) expect(listResp.data).toHaveLength(1);
  });

  it('set accepts the hyphenated flag spelling (normalizeArgs canonicalizes it)', async () => {
    const resp = await dispatch(
      { id: '1', command: 'nmem-settings-set', args: { 'export-mode': 'enabled' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(true);
    if (resp.ok) expect(resp.data).toMatchObject({ export_mode: 'enabled' });
  });

  it('set --space stores the space, and a later set without --space leaves it untouched', async () => {
    await dispatch({ id: '1', command: 'nmem-settings-set', args: { space: 'team-alpha' } }, { caller: 'host' });
    const resp = await dispatch(
      { id: '2', command: 'nmem-settings-set', args: { export_mode: 'enabled' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(true);
    if (resp.ok) expect(resp.data).toMatchObject({ space: 'team-alpha', export_mode: 'enabled' });
  });

  it('--clear-space wins over a --space passed in the same call', async () => {
    await dispatch({ id: '1', command: 'nmem-settings-set', args: { space: 'team-alpha' } }, { caller: 'host' });

    const resp = await dispatch(
      { id: '2', command: 'nmem-settings-set', args: { space: 'team-beta', clear_space: true } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(true);
    if (resp.ok) expect((resp.data as { space: string | null }).space).toBeNull();
  });

  it('unset removes an explicit setting and reports the scope back', async () => {
    await dispatch({ id: '1', command: 'nmem-settings-set', args: { export_mode: 'enabled' } }, { caller: 'host' });

    const resp = await dispatch({ id: '2', command: 'nmem-settings-unset', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toEqual({ removed: true, scope_type: 'default', scope_id: '' });
    }

    const listResp = await dispatch({ id: '3', command: 'nmem-settings-list', args: {} }, { caller: 'host' });
    expect(listResp.ok).toBe(true);
    if (listResp.ok) expect(listResp.data).toEqual([]);
  });

  it('unset reports removed:false when there was nothing to remove', async () => {
    const resp = await dispatch(
      { id: '1', command: 'nmem-settings-unset', args: { scope_type: 'logical_channel', scope_id: 'ch1' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toEqual({ removed: false, scope_type: 'logical_channel', scope_id: 'ch1' });
    }
  });

  it('set/get keep logical_channel and messaging_group scopes independent', async () => {
    await dispatch(
      {
        id: '1',
        command: 'nmem-settings-set',
        args: { scope_type: 'logical_channel', scope_id: 'ch1', export_mode: 'enabled' },
      },
      { caller: 'host' },
    );

    const otherResp = await dispatch(
      { id: '2', command: 'nmem-settings-get', args: { scope_type: 'logical_channel', scope_id: 'ch2' } },
      { caller: 'host' },
    );
    expect(otherResp.ok).toBe(true);
    if (otherResp.ok) {
      expect((otherResp.data as { inherited?: boolean }).inherited).toBe(true);
    }

    const sameResp = await dispatch(
      { id: '3', command: 'nmem-settings-get', args: { scope_type: 'logical_channel', scope_id: 'ch1' } },
      { caller: 'host' },
    );
    expect(sameResp.ok).toBe(true);
    if (sameResp.ok) {
      expect(sameResp.data).toMatchObject({ export_mode: 'enabled' });
    }
  });
});
