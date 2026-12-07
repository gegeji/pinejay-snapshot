import { describe, expect, it, vi, afterEach } from 'vitest';

import fs from 'node:fs';
import { loadApiKeyFile, parseArgv } from './client.js';

describe('API credential file input', () => {
  it('reads the key locally and removes the client path from the request', () => {
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValue('key-from-file\n');
    try {
      const parsed = parseArgv(['api', 'configure', '--id', 'custom', '--key-file', '/private/key']);
      loadApiKeyFile(parsed.command, parsed.args);
      expect(parsed.args).toEqual({ id: 'custom', api_key: 'key-from-file' });
      expect(read).toHaveBeenCalledWith('/private/key', 'utf8');
    } finally {
      read.mockRestore();
    }
  });

  it('rejects a key in command arguments without echoing it', () => {
    expect(() => loadApiKeyFile('api-configure', { 'api-key': 'sensitive-value' })).toThrow('Use --key-file');
    expect(() => loadApiKeyFile('api-configure', { 'key-file': true })).toThrow('--key-file requires a path');
  });
});

describe('parseArgv', () => {
  it('joins bare positionals into a dash-separated command name', () => {
    expect(parseArgv(['groups', 'list'])).toEqual({ command: 'groups-list', args: {}, json: false });
  });

  it('treats a positional that already contains dashes as an opaque segment (dispatch splits it back apart)', () => {
    expect(parseArgv(['groups', 'get', 'abc-123-xyz'])).toEqual({
      command: 'groups-get-abc-123-xyz',
      args: {},
      json: false,
    });
  });

  it('parses a --key value pair as a string arg', () => {
    expect(parseArgv(['groups', 'create', '--name', 'foo'])).toEqual({
      command: 'groups-create',
      args: { name: 'foo' },
      json: false,
    });
  });

  it('treats a trailing --key with no following value as a boolean flag', () => {
    expect(parseArgv(['groups', 'list', '--verbose'])).toEqual({
      command: 'groups-list',
      args: { verbose: true },
      json: false,
    });
  });

  it('treats a --key immediately followed by another --flag as a boolean, and still parses the next flag', () => {
    expect(parseArgv(['groups', 'update', '--force', '--name', 'bar'])).toEqual({
      command: 'groups-update',
      args: { force: true, name: 'bar' },
      json: false,
    });
  });

  it('recognizes --json anywhere in argv without consuming the next token', () => {
    expect(parseArgv(['groups', 'list', '--json'])).toEqual({ command: 'groups-list', args: {}, json: true });
    expect(parseArgv(['--json', 'groups', 'list'])).toEqual({ command: 'groups-list', args: {}, json: true });
  });

  it('collects multiple flags into the args map', () => {
    expect(parseArgv(['members', 'add', '--user', 'u1', '--group', 'g1'])).toEqual({
      command: 'members-add',
      args: { user: 'u1', group: 'g1' },
      json: false,
    });
  });

  it('accepts a value that itself starts with a single dash (not a --flag)', () => {
    expect(parseArgv(['widgets', 'list', '--limit', '-5'])).toEqual({
      command: 'widgets-list',
      args: { limit: '-5' },
      json: false,
    });
  });

  it('exits 2 with a "missing command" message when there are no positionals', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    parseArgv(['--json']);

    expect(stderrSpy).toHaveBeenCalledWith('ncl: missing command\n');
    expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining('Usage: ncl'));
    expect(exitSpy).toHaveBeenCalledWith(2);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
