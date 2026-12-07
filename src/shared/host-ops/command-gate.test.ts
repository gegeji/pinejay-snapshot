import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, initTestDb } from '../db/index.js';
import { getDb } from '../db/connection.js';
import type { HostCommand } from '../contracts/host-command.js';
import { findHostCommand, gateCommand, installHostCommands, parseHostCommand } from './command-gate.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { createUser } from '../../core/permissions/db/users.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

const USER_ID = 'discord:1234567890';
const AGENT_GROUP_ID = 'ag-test';

function seedUser(): void {
  createUser({
    id: USER_ID,
    kind: 'discord',
    display_name: 'Test User',
    created_at: new Date().toISOString(),
  });
}

const hostCommand = (name: string, adminOnly = true, aliases?: string[]): HostCommand => ({
  name,
  adminOnly,
  aliases,
  handle: () => undefined,
});

beforeEach(() => {
  installHostCommands([
    hostCommand('/topic'),
    hostCommand('/use_runtime', true, ['/use-runtime']),
    hostCommand('/review'),
  ]);
});

afterEach(() => {
  closeDb();
});

describe('Host command contract parser', () => {
  it('normalizes one final bot suffix while preserving argument case', () => {
    expect(parseHostCommand('  /Use-Runtime@Nano_ClawBot CoDeX  ')).toEqual({
      command: '/use-runtime',
      args: 'CoDeX',
    });
    expect(parseHostCommand('/ReViEw@NanoClawBot 复盘 Focus')).toEqual({
      command: '/review',
      args: '复盘 Focus',
    });
    expect(parseHostCommand('/curator@NanoClawBot rollback 2026-09-15T11-05-00Z')).toEqual({
      command: '/curator',
      args: 'rollback 2026-09-15T11-05-00Z',
    });
  });

  it('does not turn an unsupported multiple-@ token into a known command', () => {
    expect(parseHostCommand('/use-runtime@first@second codex')).toEqual({
      command: '/use-runtime@first',
      args: 'codex',
    });
  });
});

describe('gateCommand admin authorization', () => {
  it('denies admin commands when the user_roles table is missing (CR-2 fail-closed)', () => {
    initTestDb();
    expect(
      getDb().prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'user_roles'`).get(),
    ).toBeUndefined();

    const result = gateCommand('/clear', USER_ID, AGENT_GROUP_ID);
    expect(result).toEqual({ action: 'deny', command: '/clear' });
  });

  it('denies admin commands when user_roles exists but the user has no role', () => {
    initMigratedTestDb();
    seedUser();

    const result = gateCommand('/clear', USER_ID, AGENT_GROUP_ID);
    expect(result).toEqual({ action: 'deny', command: '/clear' });
  });

  it('allows admin commands when the user holds a global owner role', () => {
    initMigratedTestDb();
    seedUser();
    grantRole({
      user_id: USER_ID,
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: new Date().toISOString(),
    });

    const result = gateCommand('/clear', USER_ID, AGENT_GROUP_ID);
    expect(result).toEqual({ action: 'pass' });
    expect(gateCommand('/resume 1', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'pass' });
    expect(gateCommand('/resume@NanoClawBot abc123', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'pass' });
    expect(gateCommand('/topic', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'pass' });
    expect(gateCommand('/topic@NanoClawBot', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'pass' });
  });

  it('treats /topic as admin-only', () => {
    initMigratedTestDb();
    seedUser();

    expect(gateCommand('/topic', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'deny', command: '/topic' });
  });

  it('treats /resume as admin-only', () => {
    initMigratedTestDb();
    seedUser();

    expect(gateCommand('/resume', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'deny', command: '/resume' });
    expect(gateCommand('/resume@NanoClawBot 1', USER_ID, AGENT_GROUP_ID)).toEqual({
      action: 'deny',
      command: '/resume',
    });
  });

  it('denies admin commands when userId is null regardless of table state', () => {
    initMigratedTestDb();

    const result = gateCommand('/clear', null, AGENT_GROUP_ID);
    expect(result).toEqual({ action: 'deny', command: '/clear' });
  });

  it('passes plain text through without consulting user_roles', () => {
    initTestDb();
    const result = gateCommand('hello there', USER_ID, AGENT_GROUP_ID);
    expect(result).toEqual({ action: 'pass' });
  });

  it('filters /help silently regardless of admin state', () => {
    initTestDb();
    const result = gateCommand('/help', USER_ID, AGENT_GROUP_ID);
    expect(result).toEqual({ action: 'filter', command: '/help' });
  });

  it('filters Telegram /start variants before authorization or container wake', () => {
    initTestDb();

    expect(gateCommand('/start', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'filter', command: '/start' });
    expect(gateCommand(JSON.stringify({ text: '/start' }), USER_ID, AGENT_GROUP_ID)).toEqual({
      action: 'filter',
      command: '/start',
    });
    expect(gateCommand('/start@NanoClawBot', USER_ID, AGENT_GROUP_ID)).toEqual({
      action: 'filter',
      command: '/start',
    });
    expect(gateCommand('/start onboarding payload', USER_ID, AGENT_GROUP_ID)).toEqual({
      action: 'filter',
      command: '/start',
    });
    expect(gateCommand('/start', null, AGENT_GROUP_ID)).toEqual({ action: 'filter', command: '/start' });
  });
});

describe('Host command table', () => {
  it('takes the admin list from the installed commands', () => {
    initMigratedTestDb();
    seedUser();

    installHostCommands([hostCommand('/probe'), hostCommand('/open', false)]);
    expect(gateCommand('/probe now', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'deny', command: '/probe' });
    expect(gateCommand('/open', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'pass' });
    expect(gateCommand('/topic', USER_ID, AGENT_GROUP_ID)).toEqual({ action: 'pass' });
    expect(findHostCommand('/Probe@NanoClawBot Arg')).toMatchObject({
      command: { name: '/probe' },
      parsed: { command: '/probe', args: 'Arg' },
    });
    expect(findHostCommand('/topic')).toBeNull();
  });

  it('rejects duplicate, malformed and gate-shadowing names', () => {
    expect(() => installHostCommands([hostCommand('/a'), hostCommand('/a')])).toThrow(/Duplicate Host command: \/a/);
    expect(() => installHostCommands([hostCommand('review')])).toThrow(/Invalid Host command/);
    expect(() => installHostCommands([hostCommand('/Review')])).toThrow(/Invalid Host command/);
    expect(() => installHostCommands([hostCommand('/clear')])).toThrow(/shadows a gate command/);
    expect(() => installHostCommands([hostCommand('/help')])).toThrow(/shadows a gate command/);
  });

  it('accepts only characters Telegram can carry in a command name, but allows a hyphenated alias', () => {
    expect(() => installHostCommands([hostCommand('/use-runtime')])).toThrow(/Invalid Host command/);
    expect(() => installHostCommands([hostCommand('/a', true, ['/B']), hostCommand('/c')])).toThrow(
      /Invalid Host command/,
    );
    expect(() => installHostCommands([hostCommand('/a', true, ['/a-b']), hostCommand('/c', true, ['/a-b'])])).toThrow(
      /Duplicate Host command: \/a-b/,
    );
    expect(() => installHostCommands([hostCommand('/a', true, ['/clear'])])).toThrow(/shadows a gate command/);
  });

  it('gates and finds a command through its alias', () => {
    initMigratedTestDb();
    seedUser();
    installHostCommands([hostCommand('/use_runtime', true, ['/use-runtime'])]);
    expect(gateCommand('/use-runtime claude', USER_ID, AGENT_GROUP_ID)).toEqual({
      action: 'deny',
      command: '/use-runtime',
    });
    expect(findHostCommand('/use-runtime claude')).toMatchObject({
      command: { name: '/use_runtime' },
      parsed: { args: 'claude' },
    });
    expect(findHostCommand('/use_runtime claude')?.command.name).toBe('/use_runtime');
  });
});
