import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';

import { WebSocketServer } from 'ws';

import { log } from '../../shared/log.js';
import { realtimeHub, type RealtimeHub } from './realtime-hub.js';
import { handleUplinkConnection, REALTIME_UPLINK_PATH, type UplinkIdentity } from './realtime-uplink.js';

export interface RealtimeUplinkServerDeps {
  resolveIdentity: (bearer: string) => UplinkIdentity | null;
  hub?: RealtimeHub;
}

type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

export interface RealtimeUplinkServer {
  wss: WebSocketServer;
  close(): Promise<void>;
}

export function authenticateUpgrade(
  req: IncomingMessage,
  resolveIdentity: (bearer: string) => UplinkIdentity | null,
): UplinkIdentity | null {
  const auth = req.headers['authorization'];
  if (typeof auth !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return null;
  return resolveIdentity(match[1]);
}

export function attachRealtimeUplinkServer(server: Server, deps: RealtimeUplinkServerDeps): RealtimeUplinkServer {
  const hub = deps.hub ?? realtimeHub;
  const wss = new WebSocketServer({ noServer: true });

  const upgradeListener: UpgradeListener = (req, socket, head) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (pathname !== REALTIME_UPLINK_PATH) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const identity = authenticateUpgrade(req, deps.resolveIdentity);
    if (!identity) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      log.info('realtime uplink connected', { sessionId: identity.sessionId, agentGroupId: identity.agentGroupId });
      handleUplinkConnection(ws, identity, hub);
    });
  };
  server.on('upgrade', upgradeListener);

  let closePromise: Promise<void> | undefined;
  return {
    wss,
    close() {
      if (!closePromise) {
        closePromise = (async () => {
          server.off('upgrade', upgradeListener);
          for (const client of wss.clients) {
            client.terminate();
          }
          await new Promise<void>((resolve, reject) => {
            wss.close((error) => {
              if (error) reject(error);
              else resolve();
            });
          });
        })();
      }
      return closePromise;
    },
  };
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n`);
  } catch {}
  socket.destroy();
}
