import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, initTestSessionDb } from '../../core/db/connection.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { addMcpServer, installPackages } from './self-mod.js';
import { resultText } from './test-helpers.js';

describe('install_packages', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('rejects a call with neither apt nor npm packages', async () => {
    const result = await installPackages.handler({});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('At least one apt or npm package is required');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('rejects more than the 20-package cap across apt+npm combined', async () => {
    const result = await installPackages.handler({
      apt: Array.from({ length: 15 }, (_, i) => `pkg-${i}`),
      npm: Array.from({ length: 6 }, (_, i) => `pkg-${i}`),
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Maximum 20 packages per request');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('accepts exactly 20 packages at the boundary', async () => {
    const result = await installPackages.handler({
      apt: Array.from({ length: 10 }, (_, i) => `pkg-${i}`),
      npm: Array.from({ length: 10 }, (_, i) => `pkg-${i}`),
    });
    expect(result.isError).toBeFalsy();
    expect(getUndeliveredMessages()).toHaveLength(1);
  });

  it('rejects an apt package name carrying a version spec or shell metacharacter', async () => {
    const result = await installPackages.handler({ apt: ['ffmpeg; rm -rf /'] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid apt package name');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('rejects an npm package name that is not a valid bare or scoped identifier', async () => {
    const result = await installPackages.handler({ npm: ['@scope/../escape'] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid npm package name');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('accepts a scoped npm package alongside a plain apt package and writes the approval request', async () => {
    const result = await installPackages.handler({
      apt: ['ffmpeg'],
      npm: ['@xenova/transformers'],
      reason: 'Audio transcription',
    });
    expect(result.isError).toBeFalsy();

    const [written] = getUndeliveredMessages();
    expect(written.kind).toBe('system');
    const content = JSON.parse(written.content);
    expect(content).toEqual({
      action: 'install_packages',
      apt: ['ffmpeg'],
      npm: ['@xenova/transformers'],
      reason: 'Audio transcription',
    });
  });

  it('defaults reason to an empty string when omitted', async () => {
    await installPackages.handler({ apt: ['ffmpeg'] });
    const [written] = getUndeliveredMessages();
    expect(JSON.parse(written.content).reason).toBe('');
  });
});

describe('add_mcp_server', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('requires both name and command', async () => {
    const missingCommand = await addMcpServer.handler({ name: 'memory' });
    expect(missingCommand.isError).toBe(true);
    expect(resultText(missingCommand)).toContain('Invalid arguments for add_mcp_server: command');

    const missingName = await addMcpServer.handler({ command: 'pnpm' });
    expect(missingName.isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('writes the request with args/env defaulted to empty when omitted', async () => {
    const result = await addMcpServer.handler({ name: 'memory', command: 'pnpm' });
    expect(result.isError).toBeFalsy();

    const [written] = getUndeliveredMessages();
    const content = JSON.parse(written.content);
    expect(content).toEqual({
      action: 'add_mcp_server',
      name: 'memory',
      command: 'pnpm',
      args: [],
      env: {},
    });
  });

  it('carries through explicit args and env', async () => {
    await addMcpServer.handler({
      name: 'memory',
      command: 'pnpm',
      args: ['dlx', '@modelcontextprotocol/server-memory'],
      env: { FOO: 'bar' },
    });
    const [written] = getUndeliveredMessages();
    const content = JSON.parse(written.content);
    expect(content.args).toEqual(['dlx', '@modelcontextprotocol/server-memory']);
    expect(content.env).toEqual({ FOO: 'bar' });
  });
});
