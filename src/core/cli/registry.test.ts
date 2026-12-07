import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { CliResource } from '../../shared/contracts/cli-resource.js';
import type { RequestFrame, ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';
import { dispatch } from './dispatch.js';
import { getResource, installCliRegistry, listCommands } from './registry.js';
import { resetCliServerForTest } from './socket-server.js';
import { cliSocketHostService } from './socket-service.js';

const widgets: CliResource = {
  name: 'widget',
  plural: 'widgets',
  table: 'widgets',
  description: 'Widget fixture.',
  idColumn: 'id',
  columns: [{ name: 'id', type: 'string', description: 'Id.', generated: true }],
  operations: {},
  customOperations: {
    count: { access: 'open', description: 'Count widgets.', handler: async () => ({ count: 3 }) },
  },
};

describe('installed resources', () => {
  it('dispatches a resource registered through the interface, with its help', async () => {
    installCliRegistry({ resources: [widgets] });

    expect(await dispatch({ id: '1', command: 'widgets-count', args: {} }, { caller: 'host' })).toEqual({
      id: '1',
      ok: true,
      data: { count: 3 },
    });
    const help = await dispatch({ id: '2', command: 'widgets-help', args: {} }, { caller: 'host' });
    expect(help.ok && String(help.data)).toContain('count [open]');
    expect(getResource('widgets')).toBe(widgets);
  });

  it('replaces the previous contents on every install', () => {
    installCliRegistry({ resources: [widgets] });
    installCliRegistry({});

    expect(getResource('widgets')).toBeUndefined();
    expect(listCommands().map((command) => command.name)).toEqual(['help']);
  });

  it('answers an unknown resource command with unknown-command when nothing is installed', async () => {
    installCliRegistry({});

    expect(await dispatch({ id: '1', command: 'groups-list', args: {} }, { caller: 'host' })).toEqual({
      id: '1',
      ok: false,
      error: { code: 'unknown-command', message: 'no command "groups-list"' },
    });
    const help = await dispatch({ id: '2', command: 'help', args: {} }, { caller: 'host' });
    expect(help.ok).toBe(true);
  });
});

describe('the core command socket without any extension', () => {
  let dir: string;
  let socketPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-core-'));
    socketPath = path.join(dir, 'ncl.sock');
    resetCliServerForTest();
  });

  afterEach(async () => {
    resetCliServerForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function send(req: RequestFrame): Promise<ResponseFrame> {
    return new Promise((resolve, reject) => {
      const client = net.createConnection(socketPath);
      let buffer = '';
      client.on('connect', () => client.write(JSON.stringify(req) + '\n'));
      client.on('data', (chunk) => (buffer += chunk.toString('utf8')));
      client.on('end', () => resolve(JSON.parse(buffer.trim())));
      client.on('error', reject);
    });
  }

  it('listens and refuses resource commands with a clear error, then stops cleanly', async () => {
    installCliRegistry({});
    const { service } = cliSocketHostService(dir);
    const server = (await service.start({ rehearsal: false } as never)) as Awaited<ReturnType<typeof service.start>>;

    try {
      const response = await send({ id: 'r1', command: 'groups-list', args: {} });
      expect(response).toEqual({
        id: 'r1',
        ok: false,
        error: { code: 'unknown-command', message: 'no command "groups-list"' },
      });
      expect((await send({ id: 'r2', command: 'help', args: {} })).ok).toBe(true);
    } finally {
      expect(await service.stop?.(server as never)).toBe(true);
    }
  });

  it('serves a registered resource over the same socket', async () => {
    installCliRegistry({ resources: [widgets] });
    const { service } = cliSocketHostService(dir);
    const server = await service.start({ rehearsal: false } as never);

    try {
      expect(await send({ id: 'r3', command: 'widgets-count', args: {} })).toEqual({
        id: 'r3',
        ok: true,
        data: { count: 3 },
      });
    } finally {
      await service.stop?.(server as never);
    }
  });
});
