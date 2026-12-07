/**
 * CLI channel — talk to your agent from a local terminal via Unix socket.
 *
 * Always-on, zero-credentials channel that ships with main. The daemon
 * listens on `data/cli.sock`; the `scripts/chat.ts` client connects, writes
 * a JSON line per message, reads JSON lines back. The channel plumbs into
 * the normal router/delivery path like any other adapter — `/clear` and
 * other session-level commands work identically.
 *
 * Wire format: one JSON object per line.
 *
 *   Client → server:
 *     { "text": "user message" }                          # default — talk to cli/local
 *     { "text": "...", "to": {"channelType": "discord",
 *                             "platformId": "discord:@me:149...",
 *                             "threadId": null} }         # route to a specific mg
 *     { "text": "...", "to": {...}, "reply_to": {...} }   # + redirect replies
 *   Server → client:
 *     { "text": "agent reply" }
 *
 * The `to` and `reply_to` addressing is how admin transports (the bootstrap
 * script) inject messages targeting any wired channel. `reply_to` is a
 * router-layer concept — agents cannot set it; it is carried only on
 * inbound events from CLI clients that hold operator privilege (the socket
 * is chmod 0600, so "connected to this socket" ≈ "is the owner").
 *
 * Single-client chat semantics: one connected terminal at a time. A second
 * "chat" connection closes the first with a "superseded" notice. Admin
 * route-opcode connections (`to` set) are one-shot and do NOT evict an
 * active chat client.
 *
 * deliver() silently no-ops when no client is connected. The outbound row
 * is already in outbound.db, so the message isn't lost — it just doesn't
 * reach this run's terminal. Reconnect to see subsequent replies.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';

import { DATA_DIR } from '../../shared/config.js';
import { log } from '../../shared/log.js';
import { registerTestDeliveryCapture } from '../delivery/test-delivery-capture.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import type {
  ChannelAdapter,
  ChannelSetup,
  DeliveryAddress,
  InboundEvent,
  OutboundMessage,
} from '../../shared/channels/adapter.js';
import { registerChannelAdapter } from '../../shared/channels/channel-registry.js';
import { extractOutboundText } from '../../shared/channels/outbound-text.js';

const PLATFORM_ID = 'local';

function socketPath(): string {
  return path.join(DATA_DIR, 'cli.sock');
}

export function createCliAdapter(): ChannelAdapter {
  let server: net.Server | null = null;
  let client: net.Socket | null = null;
  let acceptingInbound = false;
  let serverClosePromise: Promise<void> | null = null;

  const adapter: ChannelAdapter = {
    name: 'cli',
    channelType: 'cli',
    supportsThreads: false,

    async setup(config: ChannelSetup): Promise<void> {
      acceptingInbound = true;
      serverClosePromise = null;
      const sock = socketPath();

      try {
        fs.unlinkSync(sock);
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (e.code !== 'ENOENT') {
          log.warn('Failed to unlink stale CLI socket (will try to bind anyway)', { sock, err });
        }
      }

      server = net.createServer((socket) => handleConnection(socket, config));
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(sock, () => {
          try {
            fs.chmodSync(sock, 0o600);
          } catch (err) {
            log.warn('Failed to chmod CLI socket (continuing)', { sock, err });
          }
          log.info('CLI channel listening', { sock });
          resolve();
        });
      });
    },

    stopAccepting(): void {
      if (!acceptingInbound && serverClosePromise) return;
      acceptingInbound = false;

      const listeningServer = server;
      if (!listeningServer || serverClosePromise) return;
      serverClosePromise = new Promise<void>((resolve) => {
        try {
          listeningServer.close(() => resolve());
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
            log.warn('Failed to stop CLI socket from accepting connections', { err });
          }
          resolve();
        }
      });
    },

    async teardown(): Promise<void> {
      adapter.stopAccepting?.();
      if (client) {
        try {
          client.end();
        } catch {}
        client = null;
      }
      await serverClosePromise;
      serverClosePromise = null;
      server = null;
      try {
        fs.unlinkSync(socketPath());
      } catch {}
    },

    isConnected(): boolean {
      return server?.listening === true;
    },

    async deliver(platformId, _threadId, message: OutboundMessage): Promise<string | undefined> {
      if (platformId !== PLATFORM_ID) return undefined;
      if (!client) {
        return undefined;
      }
      const text = extractOutboundText(message);
      if (text === null) return undefined;
      try {
        client.write(JSON.stringify({ text }) + '\n');
      } catch (err) {
        log.warn('Failed to write to CLI client', { err });
      }
      return undefined;
    },
  };

  function handleConnection(socket: net.Socket, config: ChannelSetup): void {
    let claimedChatSlot = false;

    const claimChatSlot = () => {
      if (claimedChatSlot) return;
      claimedChatSlot = true;
      if (client && client !== socket) {
        try {
          client.write(JSON.stringify({ text: '[superseded by a newer client]' }) + '\n');
          client.end();
        } catch {}
      }
      client = socket;
      log.info('CLI client connected');
    };

    let buffer = '';
    socket.on('data', (chunk) => {
      if (!acceptingInbound) return;
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        void handleLine(line, config, claimChatSlot, socket);
      }
    });

    socket.on('close', () => {
      if (client === socket) client = null;
      if (claimedChatSlot) log.info('CLI client disconnected');
    });

    socket.on('error', (err) => {
      log.warn('CLI client socket error', { err });
    });
  }

  async function handleLine(
    line: string,
    config: ChannelSetup,
    claimChatSlot: () => void,
    socket: net.Socket,
  ): Promise<void> {
    if (!acceptingInbound) return;
    let payload: {
      text?: unknown;
      to?: unknown;
      reply_to?: unknown;
      sender?: unknown;
      senderId?: unknown;
      respond_to?: unknown;
      value?: unknown;
    };
    try {
      payload = JSON.parse(line);
    } catch (_err) {
      log.warn('CLI: ignoring non-JSON line from client', { line });
      return;
    }
    if (typeof payload.respond_to === 'string' && payload.respond_to.length > 0) {
      const value = typeof payload.value === 'string' ? payload.value : 'approve';
      const senderId = typeof payload.senderId === 'string' ? payload.senderId : `cli:${PLATFORM_ID}`;
      try {
        const disposition = await config.onAction(payload.respond_to, value, senderId);
        log.info('CLI: interactive response dispatched', { questionId: payload.respond_to, value, disposition });
      } catch (err) {
        log.error('CLI: onAction threw', { err, questionId: payload.respond_to });
      }
      return;
    }

    if (typeof payload.text !== 'string' || payload.text.length === 0) return;

    const to = parseAddress(payload.to);
    const replyTo = parseAddress(payload.reply_to);

    if (to) {
      const event: InboundEvent = {
        channelType: to.channelType,
        platformId: to.platformId,
        threadId: to.threadId,
        message: {
          id: newId('cli'),
          kind: 'chat',
          timestamp: new Date().toISOString(),
          content: JSON.stringify({
            text: payload.text,
            sender: typeof payload.sender === 'string' ? payload.sender : 'cli',
            senderId: typeof payload.senderId === 'string' ? payload.senderId : `cli:${PLATFORM_ID}`,
          }),
        },
        replyTo: replyTo ?? undefined,
      };
      if (replyTo) registerTestDeliveryCapture(replyTo, event.message.id);
      try {
        await config.onInboundEvent(event);
        socket.write(JSON.stringify({ ok: true, inboundMessageId: event.message.id }) + '\n');
      } catch (err) {
        log.error('CLI: onInboundEvent threw', { err });
        socket.write(JSON.stringify({ ok: false, error: 'inbound routing failed' }) + '\n');
      }
      return;
    }

    claimChatSlot();
    try {
      await config.onInbound(PLATFORM_ID, null, {
        id: newId('cli'),
        kind: 'chat',
        timestamp: new Date().toISOString(),
        content: {
          text: payload.text,
          sender: 'cli',
          senderId: `cli:${PLATFORM_ID}`,
        },
      });
    } catch (err) {
      log.error('CLI: onInbound threw', { err });
    }
  }

  function parseAddress(raw: unknown): DeliveryAddress | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.channelType !== 'string' || typeof obj.platformId !== 'string') return null;
    const threadId =
      obj.threadId === null || obj.threadId === undefined
        ? null
        : typeof obj.threadId === 'string'
          ? obj.threadId
          : null;
    return {
      channelType: obj.channelType,
      platformId: obj.platformId,
      threadId,
    };
  }

  return adapter;
}

registerChannelAdapter('cli', { factory: createCliAdapter });
