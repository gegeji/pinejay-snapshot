import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../shared/log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockDispatch = vi.fn();
vi.mock('./dispatch.js', () => ({
  dispatch: (...args: unknown[]) => mockDispatch(...args),
}));

import { resetCliServerForTest, startCliServer, stopCliServer } from './socket-server.js';
import type { RequestFrame, ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';

const SOCKET_PATH = path.join(os.tmpdir(), `nanoclaw-test-ncl-${process.pid}.sock`);

function sendRaw(socketPath: string, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buffer = '';
    client.on('connect', () => client.write(raw));
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
    });
    client.on('close', () => resolve(buffer));
    client.on('error', reject);
  });
}

function sendFrame(socketPath: string, req: RequestFrame): Promise<ResponseFrame> {
  return sendRaw(socketPath, JSON.stringify(req) + '\n').then((raw) => JSON.parse(raw.trim()));
}

describe('ncl socket server', () => {
  beforeEach(() => {
    resetCliServerForTest();
    mockDispatch.mockReset();
    if (fs.existsSync(SOCKET_PATH)) fs.rmSync(SOCKET_PATH);
  });

  afterEach(async () => {
    await stopCliServer();
    if (fs.existsSync(SOCKET_PATH)) fs.rmSync(SOCKET_PATH);
  });

  it('binds the socket with 0600 permissions', async () => {
    const handle = await startCliServer(SOCKET_PATH);
    const stat = fs.statSync(SOCKET_PATH);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(handle.socketPath).toBe(SOCKET_PATH);
  });

  it('cleans up a stale socket file left by a previous crashed run', async () => {
    fs.writeFileSync(SOCKET_PATH, '');
    await expect(startCliServer(SOCKET_PATH)).resolves.toMatchObject({ socketPath: SOCKET_PATH });
  });

  it('dispatches a well-formed frame with a host CallerContext and writes back the response', async () => {
    mockDispatch.mockResolvedValue({ id: 'req-1', ok: true, data: { hello: 'world' } });
    await startCliServer(SOCKET_PATH);

    const res = await sendFrame(SOCKET_PATH, { id: 'req-1', command: 'test-cmd', args: { a: 1 } });

    expect(res).toEqual({ id: 'req-1', ok: true, data: { hello: 'world' } });
    expect(mockDispatch).toHaveBeenCalledWith({ id: 'req-1', command: 'test-cmd', args: { a: 1 } }, { caller: 'host' });
  });

  it('rejects malformed JSON with a transport-error frame instead of crashing the connection', async () => {
    await startCliServer(SOCKET_PATH);

    const raw = await sendRaw(SOCKET_PATH, 'not json at all\n');
    const res = JSON.parse(raw.trim()) as ResponseFrame;

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('transport-error');
      expect(res.error.message).toContain('bad frame');
    }
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('rejects a syntactically valid JSON line that is not a request frame', async () => {
    await startCliServer(SOCKET_PATH);

    const raw = await sendRaw(SOCKET_PATH, JSON.stringify({ foo: 'bar' }) + '\n');
    const res = JSON.parse(raw.trim()) as ResponseFrame;

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('transport-error');
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('ignores blank lines and still processes the following frame', async () => {
    mockDispatch.mockResolvedValue({ id: 'req-2', ok: true, data: null });
    await startCliServer(SOCKET_PATH);

    const raw = await sendRaw(SOCKET_PATH, '\n' + JSON.stringify({ id: 'req-2', command: 'x', args: {} }) + '\n');
    const res = JSON.parse(raw.trim()) as ResponseFrame;

    expect(res).toEqual({ id: 'req-2', ok: true, data: null });
  });

  it('stopCliServer closes the listener so new connections are refused', async () => {
    await startCliServer(SOCKET_PATH);
    await stopCliServer();

    await expect(sendFrame(SOCKET_PATH, { id: '1', command: 'x', args: {} })).rejects.toThrow();
  });

  it('waits for a command accepted before shutdown and refuses later connections', async () => {
    let finishDispatch!: () => void;
    const dispatchBlocked = new Promise<void>((resolve) => {
      finishDispatch = resolve;
    });
    mockDispatch.mockImplementation(async () => {
      await dispatchBlocked;
      return { id: 'slow', ok: true, data: 'done' };
    });
    await startCliServer(SOCKET_PATH);
    const response = sendFrame(SOCKET_PATH, { id: 'slow', command: 'slow-command', args: {} });
    await vi.waitFor(() => expect(mockDispatch).toHaveBeenCalledOnce());

    const stopping = stopCliServer({ timeoutMs: 1_000 });
    await expect(sendFrame(SOCKET_PATH, { id: 'late', command: 'x', args: {} })).rejects.toThrow();
    await expect(Promise.race([stopping.then(() => 'stopped'), Promise.resolve('pending')])).resolves.toBe('pending');

    finishDispatch();
    await expect(response).resolves.toMatchObject({
      id: 'slow',
      ok: true,
      data: 'done',
    });
    await expect(stopping).resolves.toEqual({ forcedSocketCount: 0, pendingCommandCount: 0, timedOut: false });
  });

  it('bounds shutdown and destroys sockets whose accepted command does not finish', async () => {
    let finishDispatch!: () => void;
    const dispatchBlocked = new Promise<void>((resolve) => {
      finishDispatch = resolve;
    });
    mockDispatch.mockImplementation(async () => {
      await dispatchBlocked;
      return { id: 'blocked', ok: true, data: null };
    });
    await startCliServer(SOCKET_PATH);
    const response = sendFrame(SOCKET_PATH, { id: 'blocked', command: 'blocked-command', args: {} });
    await vi.waitFor(() => expect(mockDispatch).toHaveBeenCalledOnce());

    await expect(stopCliServer({ timeoutMs: 20 })).resolves.toEqual({
      forcedSocketCount: 1,
      pendingCommandCount: 1,
      timedOut: true,
    });
    await expect(response).rejects.toThrow();

    finishDispatch();
    await vi.waitFor(() => expect(mockDispatch).toHaveBeenCalledOnce());
  });

  it('closes admission and the listener even when the requested timeout is invalid', async () => {
    await startCliServer(SOCKET_PATH);

    const stopping = stopCliServer({ timeoutMs: 0 });
    await expect(stopping).rejects.toThrow('positive finite number');
    expect(stopCliServer({ timeoutMs: 1_000 })).toBe(stopping);
    await expect(sendFrame(SOCKET_PATH, { id: 'late', command: 'x', args: {} })).rejects.toThrow();
    expect(mockDispatch).not.toHaveBeenCalled();
    resetCliServerForTest();
  });

  it('closes a bind that completes after shutdown starts and never reopens production admission', async () => {
    const starting = startCliServer(SOCKET_PATH);
    const startOutcome = expect(starting).rejects.toThrow('startup stopped');
    const firstStop = stopCliServer({ timeoutMs: 1_000 });
    const repeatedStop = stopCliServer({ timeoutMs: 1_000 });

    await startOutcome;
    await expect(firstStop).resolves.toEqual({ forcedSocketCount: 0, pendingCommandCount: 0, timedOut: false });
    await expect(repeatedStop).resolves.toEqual({ forcedSocketCount: 0, pendingCommandCount: 0, timedOut: false });
    await expect(startCliServer(SOCKET_PATH)).rejects.toThrow('startup stopped');
    await expect(sendFrame(SOCKET_PATH, { id: 'late', command: 'x', args: {} })).rejects.toThrow();
  });

  it('does not reset a live server lifecycle in tests', async () => {
    await startCliServer(SOCKET_PATH);
    expect(() => resetCliServerForTest()).toThrow('stop it first');
  });
});
