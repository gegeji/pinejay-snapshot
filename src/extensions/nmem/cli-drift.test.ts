import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recorded: Array<{ severity: string; kind: string; detail: Record<string, unknown> }> = [];

vi.mock('../../shared/db/runtime-events.js', () => ({
  recordRuntimeEvent: (input: { severity: string; detail: Record<string, unknown> }) => {
    recorded.push({ severity: input.severity, kind: String(input.detail.kind), detail: input.detail });
    return 'evt-test';
  },
}));

const { checkNmemCliDrift, nmemCliDriftSettings } = await import('./cli-drift.js');
const { resetNmemBinCache } = await import('./nmem-cli.js');
const { nmemSettings } = await import('./host-context.js');
const { hostExtensionSettings } = await import('../../shared/extension-host/host-settings.js');

nmemSettings.set(hostExtensionSettings);

const IN_CONTAINER_PATH = '/usr/local/bin/nmem';

const CONTAINER_BYTES = Buffer.from('#!/bin/sh\necho nmem 9.9.9\n');
const CONTAINER_DIGEST = crypto.createHash('sha256').update(CONTAINER_BYTES).digest('hex');

let tmpDir: string;
let binPath: string;

function runtimeStub(overrides: { failOn?: 'exec' | 'cp' } = {}) {
  return vi.fn(async (args: string[]): Promise<string> => {
    if (args[0] === 'exec') {
      if (overrides.failOn === 'exec') throw new Error('no such container');
      return `${CONTAINER_DIGEST}  /usr/local/bin/nmem\n`;
    }
    if (args[0] === 'cp') {
      if (overrides.failOn === 'cp') throw new Error('permission denied');
      fs.writeFileSync(args[2], CONTAINER_BYTES);
      return '';
    }
    throw new Error(`unexpected runtime call: ${args.join(' ')}`);
  });
}

beforeEach(() => {
  recorded.length = 0;
  delete process.env.NMEM_BIN;
  resetNmemBinCache();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmem-drift-'));
  binPath = path.join(tmpDir, 'bin', 'nmem');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.NMEM_BIN;
  resetNmemBinCache();
});

describe('checkNmemCliDrift', () => {
  it('leaves a matching binary alone and records nothing', async () => {
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, CONTAINER_BYTES);
    const run = runtimeStub();

    const outcome = await checkNmemCliDrift({
      runRuntime: run,
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toEqual({ status: 'match', digest: CONTAINER_DIGEST });
    expect(run.mock.calls.map((c) => c[0][0])).toEqual(['exec']);
    expect(recorded).toEqual([]);
  });

  it('installs the container copy when the host binary is absent', async () => {
    const run = runtimeStub();

    const outcome = await checkNmemCliDrift({
      runRuntime: run,
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toMatchObject({ status: 'repaired', reason: 'missing', previousDigest: null });
    expect(fs.readFileSync(binPath)).toEqual(CONTAINER_BYTES);
    expect(fs.statSync(binPath).mode & 0o777).toBe(0o755);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ severity: 'info', kind: 'nmem.cli-repaired' });
    expect(recorded[0].detail).toMatchObject({ reason: 'missing', containerDigest: CONTAINER_DIGEST });
  });

  it('replaces a host binary whose checksum no longer matches the container', async () => {
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, Buffer.from('stale build'));
    const staleDigest = crypto.createHash('sha256').update(Buffer.from('stale build')).digest('hex');

    const outcome = await checkNmemCliDrift({
      runRuntime: runtimeStub(),
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toMatchObject({
      status: 'repaired',
      reason: 'checksum-mismatch',
      previousDigest: staleDigest,
    });
    expect(fs.readFileSync(binPath)).toEqual(CONTAINER_BYTES);
    expect(recorded[0]).toMatchObject({ severity: 'info', kind: 'nmem.cli-repaired' });
  });

  it('reports an error event when the copy out of the container fails', async () => {
    const outcome = await checkNmemCliDrift({
      runRuntime: runtimeStub({ failOn: 'cp' }),
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toMatchObject({ status: 'failed', reason: 'missing', stage: 'extract' });
    expect(fs.existsSync(binPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(binPath))).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ severity: 'error', kind: 'nmem.cli-repair-failed' });
    expect(recorded[0].detail.stage).toBe('extract');
    expect(String(recorded[0].detail.error)).toContain('permission denied');
  });

  it('separates a failed install from a failed extract', async () => {
    const run = runtimeStub();
    const unwritable = path.join(tmpDir, 'unwritable');
    fs.mkdirSync(unwritable);
    fs.chmodSync(unwritable, 0o500);

    const outcome = await checkNmemCliDrift({
      runRuntime: run,
      binPath: path.join(unwritable, 'sub', 'nmem'),
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toMatchObject({ status: 'failed', stage: 'install' });
    expect(recorded[0]).toMatchObject({ severity: 'error', kind: 'nmem.cli-repair-failed' });
    expect(recorded[0].detail.stage).toBe('install');
    fs.chmodSync(unwritable, 0o700);
  });

  it('stays silent when there is no readable nmem container', async () => {
    const outcome = await checkNmemCliDrift({
      runRuntime: runtimeStub({ failOn: 'exec' }),
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toEqual({ status: 'skipped', why: 'no-container' });
    expect(recorded).toEqual([]);
  });

  it('never touches the binary while an operator pins NMEM_BIN', async () => {
    process.env.NMEM_BIN = '/opt/operator/nmem';
    const run = runtimeStub();

    const outcome = await checkNmemCliDrift({
      runRuntime: run,
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toEqual({ status: 'skipped', why: 'operator-pinned' });
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(binPath)).toBe(false);
  });

  it('rejects a digest probe whose output is not a checksum', async () => {
    const run = vi.fn(async () => 'Error response from daemon: container not running\n');

    const outcome = await checkNmemCliDrift({
      runRuntime: run,
      binPath,
      container: 'nmem-test',
      inContainerPath: IN_CONTAINER_PATH,
    });

    expect(outcome).toEqual({ status: 'skipped', why: 'no-container' });
    expect(recorded).toEqual([]);
  });
});

describe('nmemCliDriftSettings', () => {
  const settingsWith = (values: Record<string, string>) => ({
    get: (key: string, options?: { source?: 'process' }) => (options?.source === 'process' ? values[key] : undefined),
    processEnv: () => ({}),
  });

  it('defaults to a daily pass against the nowledge-mem container', () => {
    expect(nmemCliDriftSettings(settingsWith({}))).toEqual({
      container: 'nowledge-mem',
      inContainerPath: '/usr/local/bin/nmem',
      intervalMs: 24 * 3_600_000,
    });
  });

  it('honours an explicit interval, container and path from the process environment', () => {
    expect(
      nmemCliDriftSettings(
        settingsWith({
          NMEM_CLI_DRIFT_CHECK_HOURS: '72',
          NMEM_SERVER_CONTAINER: 'mem',
          NMEM_CLI_IN_CONTAINER_PATH: '/x',
        }),
      ),
    ).toEqual({ container: 'mem', inContainerPath: '/x', intervalMs: 72 * 3_600_000 });
  });

  it('clamps an interval past the timer ceiling instead of wrapping to a hot loop', () => {
    expect(nmemCliDriftSettings(settingsWith({ NMEM_CLI_DRIFT_CHECK_HOURS: '8760' })).intervalMs).toBe(2_147_483_647);
  });

  it('falls back to the default for values that are not a positive number', () => {
    for (const raw of ['0', '-5', 'soon', '']) {
      expect(nmemCliDriftSettings(settingsWith({ NMEM_CLI_DRIFT_CHECK_HOURS: raw })).intervalMs, raw).toBe(
        24 * 3_600_000,
      );
    }
  });
});
