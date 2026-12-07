import fs from 'node:fs';
import net from 'node:net';

import { z } from 'zod';

import { isHostProcessIdentity, sameHostProcessIdentity, type HostProcessIdentity } from './process-identity.js';

const MAX_CONTROL_MESSAGE_BYTES = 4096;
const CONTROL_FORMAT_VERSION = 1;
const UNIX_SOCKET_PATH_LIMIT = process.platform === 'darwin' ? 103 : 107;

interface ShutdownRequest {
  formatVersion: 1;
  command: 'shutdown';
  installId: string;
  startNonce: string;
}

interface ShutdownAccepted {
  formatVersion: 1;
  ok: true;
  state: 'accepted';
  identity: HostProcessIdentity;
}

interface ShutdownRejected {
  formatVersion: 1;
  ok: false;
  state: 'identity-mismatch' | 'invalid-request';
}

type ShutdownResponse = ShutdownAccepted | ShutdownRejected;

const shutdownResponse: z.ZodType<ShutdownResponse> = z.discriminatedUnion('ok', [
  z.object({
    formatVersion: z.literal(CONTROL_FORMAT_VERSION),
    ok: z.literal(true),
    state: z.literal('accepted'),
    identity: z.custom<HostProcessIdentity>(isHostProcessIdentity),
  }),
  z.object({
    formatVersion: z.literal(CONTROL_FORMAT_VERSION),
    ok: z.literal(false),
    state: z.enum(['identity-mismatch', 'invalid-request']),
  }),
]);

export interface HostControlServerHandle {
  readonly socketPath: string;
  close(): Promise<void>;
}

function isShutdownRequest(value: unknown): value is ShutdownRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<ShutdownRequest>;
  return (
    record.formatVersion === CONTROL_FORMAT_VERSION &&
    record.command === 'shutdown' &&
    typeof record.installId === 'string' &&
    typeof record.startNonce === 'string'
  );
}

function parseLine(source: string): unknown {
  const line = source.slice(0, source.indexOf('\n'));
  return JSON.parse(line);
}

function removeOwnedSocketFile(socketPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`Host control path exists but is not a Unix socket: ${socketPath}`);
  }
  fs.unlinkSync(socketPath);
}

export async function startHostControlServer(
  socketPath: string,
  identity: HostProcessIdentity,
  onShutdown: () => void | Promise<void>,
): Promise<HostControlServerHandle> {
  const socketPathBytes = Buffer.byteLength(socketPath, 'utf8');
  if (socketPathBytes > UNIX_SOCKET_PATH_LIMIT) {
    throw new Error(
      `Host control socket path is ${socketPathBytes} bytes; ${process.platform} supports at most ${UNIX_SOCKET_PATH_LIMIT}: ${socketPath}`,
    );
  }
  removeOwnedSocketFile(socketPath);
  let shutdownAccepted = false;
  const connections = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');
    let source = '';
    let handled = false;
    const respond = (response: ShutdownResponse): void => {
      if (handled) return;
      handled = true;
      socket.end(`${JSON.stringify(response)}\n`);
    };
    socket.on('data', (chunk) => {
      if (handled) return;
      source += chunk;
      if (Buffer.byteLength(source, 'utf8') > MAX_CONTROL_MESSAGE_BYTES) {
        respond({ formatVersion: CONTROL_FORMAT_VERSION, ok: false, state: 'invalid-request' });
        return;
      }
      if (!source.includes('\n')) return;
      let request: unknown;
      try {
        request = parseLine(source);
      } catch {
        respond({ formatVersion: CONTROL_FORMAT_VERSION, ok: false, state: 'invalid-request' });
        return;
      }
      if (!isShutdownRequest(request)) {
        respond({ formatVersion: CONTROL_FORMAT_VERSION, ok: false, state: 'invalid-request' });
        return;
      }
      if (request.installId !== identity.installId || request.startNonce !== identity.startNonce) {
        respond({ formatVersion: CONTROL_FORMAT_VERSION, ok: false, state: 'identity-mismatch' });
        return;
      }
      respond({ formatVersion: CONTROL_FORMAT_VERSION, ok: true, state: 'accepted', identity });
      if (!shutdownAccepted) {
        shutdownAccepted = true;
        void onShutdown();
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(socketPath, () => {
        server.off('error', onError);
        resolve();
      });
    });
    fs.chmodSync(socketPath, 0o600);
  } catch (error) {
    for (const socket of connections) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      removeOwnedSocketFile(socketPath);
    } catch {}
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  return {
    socketPath,
    close(): Promise<void> {
      closePromise ??= new Promise<void>((resolve, reject) => {
        for (const socket of connections) socket.destroy();
        server.close((error) => {
          try {
            removeOwnedSocketFile(socketPath);
          } catch (unlinkError) {
            reject(unlinkError);
            return;
          }
          if (error) reject(error);
          else resolve();
        });
      });
      return closePromise;
    },
  };
}

export async function requestHostShutdown(
  socketPath: string,
  identity: HostProcessIdentity,
  timeoutMs = 5000,
): Promise<ShutdownAccepted> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Host control timeout must be positive');
  return await new Promise<ShutdownAccepted>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    socket.setEncoding('utf8');
    let source = '';
    let settled = false;
    const finish = (error?: Error, accepted?: ShutdownAccepted): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(accepted!);
    };
    const timer = setTimeout(() => finish(new Error('Host control request timed out')), timeoutMs);
    socket.once('connect', () => {
      const request: ShutdownRequest = {
        formatVersion: CONTROL_FORMAT_VERSION,
        command: 'shutdown',
        installId: identity.installId,
        startNonce: identity.startNonce,
      };
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk) => {
      source += chunk;
      if (Buffer.byteLength(source, 'utf8') > MAX_CONTROL_MESSAGE_BYTES) {
        finish(new Error('Host control response exceeded the size limit'));
        return;
      }
      if (!source.includes('\n')) return;
      let reply: unknown;
      try {
        reply = parseLine(source);
      } catch (error) {
        finish(new Error('Host control response was not valid JSON', { cause: error }));
        return;
      }
      const decoded = shutdownResponse.safeParse(reply);
      if (!decoded.success) {
        finish(new Error('Host control response had an unexpected shape', { cause: decoded.error }));
        return;
      }
      const response = decoded.data;
      if (!response.ok) {
        finish(new Error(`Host control rejected shutdown: ${response.state}`));
        return;
      }
      if (!sameHostProcessIdentity(response.identity, identity)) {
        finish(new Error('Host control response identity did not match the lock owner'));
        return;
      }
      finish(undefined, response);
    });
    socket.once('error', (error) => finish(error));
    socket.once('end', () => {
      if (!settled && !source.includes('\n')) finish(new Error('Host control closed without a response'));
    });
  });
}
