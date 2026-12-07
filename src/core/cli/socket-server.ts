import fs from 'fs';
import net from 'net';

import { readHostSetting } from '../../shared/extension-host/host-settings.js';
import { log } from '../../shared/log.js';
import { dispatch } from './dispatch.js';
import type { CallerContext, RequestFrame, ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';

export const DEFAULT_CLI_STOP_TIMEOUT_MS = 5_000;

export interface CliServerStopOptions {
  timeoutMs?: number;
}

export interface CliServerStopResult {
  forcedSocketCount: number;
  pendingCommandCount: number;
  timedOut: boolean;
}

export interface CliServerHandle {
  socketPath: string;
  stop(options?: CliServerStopOptions): Promise<CliServerStopResult>;
}

interface CliServerLifecycle {
  server: net.Server;
  socketPath: string;
  sockets: Set<net.Socket>;
  socketWork: Map<net.Socket, Set<Promise<void>>>;
  dispatches: Set<Promise<void>>;
  socketDrainWaiters: Set<() => void>;
  acceptingFrames: boolean;
  listenSettled: boolean;
  listenPromise: Promise<void>;
  listenerClosePromise?: Promise<void>;
  stopPromise?: Promise<CliServerStopResult>;
}

let lifecycle: CliServerLifecycle | null = null;
let acceptingStarts = true;
let emptyStopPromise: Promise<CliServerStopResult> | undefined;

class CliServerStartupStoppedError extends Error {
  constructor() {
    super('ncl CLI server startup stopped because host shutdown has begun');
    this.name = 'CliServerStartupStoppedError';
  }
}

export async function startCliServer(socketPath: string): Promise<CliServerHandle> {
  if (!acceptingStarts) throw new CliServerStartupStoppedError();
  if (lifecycle) throw new Error('ncl CLI server is already starting or running');

  try {
    fs.unlinkSync(socketPath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'ENOENT') {
      log.warn('Failed to unlink stale ncl socket (will try to bind anyway)', { socketPath, err });
    }
  }

  const state = {} as CliServerLifecycle;
  const server = net.createServer((conn) => handleConnection(state, conn));
  Object.assign(state, {
    server,
    socketPath,
    sockets: new Set<net.Socket>(),
    socketWork: new Map<net.Socket, Set<Promise<void>>>(),
    dispatches: new Set<Promise<void>>(),
    socketDrainWaiters: new Set<() => void>(),
    acceptingFrames: true,
    listenSettled: false,
  });
  state.listenPromise = new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    const onClosedBeforeListening = () => reject(new CliServerStartupStoppedError());
    server.once('error', onError);
    server.once('close', onClosedBeforeListening);
    server.listen(socketPath, () => {
      server.off('error', onError);
      server.off('close', onClosedBeforeListening);
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch (err) {
        log.warn('Failed to chmod ncl socket (continuing)', { socketPath, err });
      }
      log.info('ncl CLI server listening', { socketPath });
      resolve();
    });
  }).finally(() => {
    state.listenSettled = true;
  });
  lifecycle = state;

  try {
    await state.listenPromise;
  } catch (err) {
    if (lifecycle === state) lifecycle = null;
    throw err;
  }

  if (!acceptingStarts) {
    state.acceptingFrames = false;
    await closeListener(state);
    throw new CliServerStartupStoppedError();
  }

  return {
    socketPath,
    stop: (options) => stopCliLifecycle(state, options),
  };
}

export function stopCliServer(options?: CliServerStopOptions): Promise<CliServerStopResult> {
  acceptingStarts = false;
  if (!lifecycle) {
    emptyStopPromise ??= Promise.resolve({ forcedSocketCount: 0, pendingCommandCount: 0, timedOut: false });
    return emptyStopPromise;
  }
  return stopCliLifecycle(lifecycle, options);
}

function stopCliLifecycle(state: CliServerLifecycle, options: CliServerStopOptions = {}): Promise<CliServerStopResult> {
  acceptingStarts = false;
  if (state.stopPromise) return state.stopPromise;

  state.acceptingFrames = false;
  for (const socket of state.sockets) {
    if (state.socketWork.get(socket)?.size === 0 && !socket.destroyed) socket.end();
  }

  const requestedTimeoutMs = options.timeoutMs ?? DEFAULT_CLI_STOP_TIMEOUT_MS;
  const invalidTimeout =
    !Number.isFinite(requestedTimeoutMs) || requestedTimeoutMs <= 0
      ? new Error('ncl CLI server stop timeout must be a positive finite number')
      : undefined;
  const timeoutMs = invalidTimeout ? DEFAULT_CLI_STOP_TIMEOUT_MS : requestedTimeoutMs;

  const listenerClosed = state.server.listening
    ? closeListener(state)
    : state.listenPromise.then(
        () => closeListener(state),
        () => closeListener(state),
      );
  const acceptedCommands = Promise.allSettled([...state.dispatches]).then(() => undefined);
  const graceful = Promise.all([listenerClosed, acceptedCommands, waitForSocketDrain(state)]);

  const stopping = new Promise<CliServerStopResult>((resolve) => {
    let settled = false;
    const finish = (result: CliServerStopResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      const pendingCommandCount = state.dispatches.size;
      let forcedSocketCount = 0;
      for (const socket of state.sockets) {
        if (socket.destroyed) continue;
        forcedSocketCount += 1;
        socket.destroy();
      }
      finish({ forcedSocketCount, pendingCommandCount, timedOut: true });
    }, timeoutMs);

    void graceful.then(
      () => finish({ forcedSocketCount: 0, pendingCommandCount: 0, timedOut: false }),
      () => {
        let forcedSocketCount = 0;
        for (const socket of state.sockets) {
          if (socket.destroyed) continue;
          forcedSocketCount += 1;
          socket.destroy();
        }
        finish({ forcedSocketCount, pendingCommandCount: state.dispatches.size, timedOut: true });
      },
    );
  });
  state.stopPromise = invalidTimeout
    ? stopping.then(() => {
        throw invalidTimeout;
      })
    : stopping;
  return state.stopPromise;
}

function closeListener(state: CliServerLifecycle): Promise<void> {
  if (state.listenerClosePromise) return state.listenerClosePromise;
  if (!state.server.listening) return Promise.resolve();

  state.listenerClosePromise = new Promise<void>((resolve, reject) => {
    state.server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  return state.listenerClosePromise;
}

function handleConnection(state: CliServerLifecycle, conn: net.Socket): void {
  state.sockets.add(conn);
  state.socketWork.set(conn, new Set());
  conn.once('close', () => {
    state.sockets.delete(conn);
    state.socketWork.delete(conn);
    if (state.sockets.size === 0) {
      for (const resolve of state.socketDrainWaiters) resolve();
      state.socketDrainWaiters.clear();
    }
  });

  let buffer = '';
  conn.on('data', (chunk) => {
    if (!state.acceptingFrames) {
      conn.end();
      return;
    }
    buffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      trackFrame(state, conn, line);
    }
  });
  conn.on('error', (err) => {
    log.warn('ncl CLI server connection error', { err });
  });
}

function waitForSocketDrain(state: CliServerLifecycle): Promise<void> {
  if (state.sockets.size === 0) return Promise.resolve();
  return new Promise<void>((resolve) => state.socketDrainWaiters.add(resolve));
}

function trackFrame(state: CliServerLifecycle, conn: net.Socket, line: string): void {
  const work: Promise<void> = handleFrame(conn, line).finally(() => {
    state.dispatches.delete(work);
    const socketWork = state.socketWork.get(conn);
    socketWork?.delete(work);
    if (!state.acceptingFrames && socketWork?.size === 0 && !conn.destroyed) conn.end();
  });
  state.dispatches.add(work);
  state.socketWork.get(conn)?.add(work);
}

async function handleFrame(conn: net.Socket, line: string): Promise<void> {
  let req: RequestFrame;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRequestFrame(parsed)) throw new Error('bad request shape');
    req = parsed;
  } catch (e) {
    write(conn, {
      id: 'unknown',
      ok: false,
      error: {
        code: 'transport-error',
        message: `bad frame: ${e instanceof Error ? e.message : String(e)}`,
      },
    });
    return;
  }

  const ctx: CallerContext = { caller: 'host' };
  try {
    const res = await dispatch(req, ctx);
    write(conn, res);
  } catch (err) {
    log.warn('ncl CLI command failed before producing a response', { command: req.command, err });
    write(conn, {
      id: req.id,
      ok: false,
      error: { code: 'transport-error', message: err instanceof Error ? err.message : String(err) },
    });
  }
}

function write(conn: net.Socket, frame: ResponseFrame): void {
  try {
    conn.write(JSON.stringify(frame) + '\n');
    conn.end();
  } catch (err) {
    log.warn('Failed to write ncl CLI response', { err });
  }
}

function isRequestFrame(x: unknown): x is RequestFrame {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  return typeof o.id === 'string' && typeof o.command === 'string' && typeof o.args === 'object' && o.args !== null;
}

export function resetCliServerForTest(): void {
  if (readHostSetting('NODE_ENV', { source: 'process' }) !== 'test')
    throw new Error('ncl CLI server lifecycle reset is test-only');
  const liveSocketCount = lifecycle ? [...lifecycle.sockets].filter((socket) => !socket.destroyed).length : 0;
  if (
    lifecycle &&
    (lifecycle.server.listening ||
      liveSocketCount > 0 ||
      lifecycle.dispatches.size > 0 ||
      !lifecycle.listenSettled ||
      !lifecycle.stopPromise)
  ) {
    throw new Error(
      `Cannot reset a live ncl CLI server; stop it first ` +
        `(listening=${lifecycle.server.listening}, sockets=${liveSocketCount}, ` +
        `dispatches=${lifecycle.dispatches.size}, listenSettled=${lifecycle.listenSettled}, ` +
        `stopStarted=${Boolean(lifecycle.stopPromise)})`,
    );
  }
  lifecycle = null;
  acceptingStarts = true;
  emptyStopPromise = undefined;
}
