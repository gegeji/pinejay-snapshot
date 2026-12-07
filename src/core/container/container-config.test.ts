import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  type ContainerConfig,
  SESSION_CONTAINER_JSON,
  parseContainerConfig,
  writeSessionContainerConfig,
} from './container-config.js';

describe('container config file', () => {
  it('parses harnessPolicy without dropping unknown-safe defaults', () => {
    const config = parseContainerConfig({
      provider: 'claude',
      harnessPolicy: {
        contextBudget: { softTokens: 180000, hardTokens: 250000, compression: 'structured' },
        verification: { mode: 'strict', triggers: ['current_info', 'user_correction'] },
        recording: { mode: 'deterministic' },
      },
    });

    expect(config.harnessPolicy?.verification?.mode).toBe('strict');
    expect(config.harnessPolicy?.recording?.mode).toBe('deterministic');
  });
});

describe('urlPrefetch', () => {
  it('passes urlPrefetch:true through parseContainerConfig', () => {
    const got = parseContainerConfig({ urlPrefetch: true } as Partial<ContainerConfig>);
    expect(got.urlPrefetch).toBe(true);
  });

  it('passes urlPrefetch:false through parseContainerConfig', () => {
    const got = parseContainerConfig({ urlPrefetch: false } as Partial<ContainerConfig>);
    expect(got.urlPrefetch).toBe(false);
  });

  it('leaves urlPrefetch undefined when absent (default off)', () => {
    const got = parseContainerConfig({});
    expect(got.urlPrefetch).toBeUndefined();
  });
});

describe('codexTurnTimeoutMs', () => {
  it('passes per-group Codex turn timeout through parseContainerConfig', () => {
    const got = parseContainerConfig({ codexTurnTimeoutMs: 480_000 } as Partial<ContainerConfig>);
    expect(got.codexTurnTimeoutMs).toBe(480_000);
  });

  it('leaves Codex turn timeout undefined when absent', () => {
    const got = parseContainerConfig({});
    expect(got.codexTurnTimeoutMs).toBeUndefined();
  });
});

describe('turnInactivityTimeoutMs', () => {
  it('passes per-group provider inactivity timeout through parseContainerConfig', () => {
    const got = parseContainerConfig({ turnInactivityTimeoutMs: 480_000 } as Partial<ContainerConfig>);
    expect(got.turnInactivityTimeoutMs).toBe(480_000);
  });

  it('leaves provider inactivity timeout undefined when absent', () => {
    const got = parseContainerConfig({});
    expect(got.turnInactivityTimeoutMs).toBeUndefined();
  });
});

describe('writeSessionContainerConfig', () => {
  const scratchDirs: string[] = [];

  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function scratch(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-container-config-'));
    scratchDirs.push(dir);
    return dir;
  }

  function config(overrides: Partial<ContainerConfig>): ContainerConfig {
    return { ...parseContainerConfig({}), ...overrides };
  }

  it('writes the resolved config into the session directory, not the group folder', () => {
    const sessDir = path.join(scratch(), 'sess-1');

    writeSessionContainerConfig(sessDir, config({ provider: 'claude' }));

    const written = JSON.parse(fs.readFileSync(path.join(sessDir, SESSION_CONTAINER_JSON), 'utf8')) as ContainerConfig;
    expect(written.provider).toBe('claude');
  });

  it('keeps two concurrent sessions of one group on their own provider', () => {
    const base = scratch();
    const claudeSession = path.join(base, 'sess-claude');
    const codexSession = path.join(base, 'sess-codex');

    writeSessionContainerConfig(claudeSession, config({ provider: 'claude' }));
    writeSessionContainerConfig(codexSession, config({ provider: 'codex' }));

    const read = (dir: string) =>
      (JSON.parse(fs.readFileSync(path.join(dir, SESSION_CONTAINER_JSON), 'utf8')) as ContainerConfig).provider;
    expect(read(claudeSession)).toBe('claude');
    expect(read(codexSession)).toBe('codex');
  });

  it('creates the session directory when it does not exist yet', () => {
    const sessDir = path.join(scratch(), 'nested', 'sess-2');

    writeSessionContainerConfig(sessDir, config({ provider: 'codex' }));

    expect(fs.existsSync(path.join(sessDir, SESSION_CONTAINER_JSON))).toBe(true);
  });
});
