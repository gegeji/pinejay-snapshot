import http from 'http';
import type { AddressInfo } from 'net';

import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RealtimeHub, type RtEvent } from './realtime-hub.js';
import { attachRealtimeUplinkServer, authenticateUpgrade } from './realtime-uplink-server.js';
import {
  FrameRateLimiter,
  handleUplinkConnection,
  MAX_UPLINK_FRAMES_PER_SEC,
  parseUplinkFrame,
  routeUplinkFrame,
  type UplinkIdentity,
  type UplinkSocketLike,
} from './realtime-uplink.js';

const IDENTITY: UplinkIdentity = { agentGroupId: 'grp-a', sessionId: 'sess-1' };

describe('parseUplinkFrame', () => {
  it('accepts a well-formed session frame and returns the topic KIND (not an id)', () => {
    const frame = parseUplinkFrame(
      JSON.stringify({
        topic: 'session',
        type: 'reply-delta',
        payload: { textDelta: 'hi' },
        ts: '2026-07-03T00:00:00.000Z',
      }),
    );
    expect(frame).toEqual({
      topicKind: 'session',
      type: 'reply-delta',
      payload: { textDelta: 'hi' },
      ts: '2026-07-03T00:00:00.000Z',
    });
  });

  it('accepts a terminal frame', () => {
    expect(
      parseUplinkFrame(JSON.stringify({ topic: 'terminal', type: 'terminal-chunk', payload: 'tail' })),
    ).toMatchObject({
      topicKind: 'terminal',
      type: 'terminal-chunk',
    });
  });

  it('drops a container attempt to target the host-only board topic', () => {
    expect(parseUplinkFrame(JSON.stringify({ topic: 'board', type: 'runtime-event' }))).toBeNull();
  });

  it('drops host-derived event types a container has no authority to forge', () => {
    expect(parseUplinkFrame(JSON.stringify({ topic: 'session', type: 'snapshot-dirty' }))).toBeNull();
    expect(parseUplinkFrame(JSON.stringify({ topic: 'session', type: 'write-op-receipt' }))).toBeNull();
  });

  it('drops unknown types, non-objects, bad JSON, and non-string ts', () => {
    expect(parseUplinkFrame(JSON.stringify({ topic: 'session', type: 'nope' }))).toBeNull();
    expect(parseUplinkFrame(JSON.stringify(['session', 'reply-delta']))).toBeNull();
    expect(parseUplinkFrame('not json{')).toBeNull();
    expect(parseUplinkFrame('null')).toBeNull();
    expect(parseUplinkFrame(JSON.stringify({ topic: 'session', type: 'reply-delta', ts: 123 }))).toBeNull();
  });
});

describe('routeUplinkFrame', () => {
  it('binds the concrete topic id from the bearer identity, never the frame', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('session:sess-1', (e) => seen.push(e));
    routeUplinkFrame(IDENTITY, { topicKind: 'session', type: 'reply-delta', payload: { d: 1 }, ts: 'T' }, hub);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ topic: 'session:sess-1', type: 'reply-delta', payload: { d: 1 }, ts: 'T', seq: 1 });
  });

  it('routes a terminal frame to terminal:<sessionId>', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('terminal:sess-1', (e) => seen.push(e));
    routeUplinkFrame(IDENTITY, { topicKind: 'terminal', type: 'terminal-chunk', payload: 'x' }, hub);
    expect(seen[0]).toMatchObject({ topic: 'terminal:sess-1', type: 'terminal-chunk' });
  });
});

describe('FrameRateLimiter', () => {
  it('allows up to the cap then rejects within the same second, and resets after 1s', () => {
    let now = 10_000;
    const limiter = new FrameRateLimiter(3, () => now);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(false);
    now += 1000;
    expect(limiter.allow()).toBe(true);
  });
});

class FakeSocket {
  private readonly handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  closed: { code?: number; reason?: string } | null = null;
  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
}

describe('handleUplinkConnection', () => {
  it('routes an authed valid frame into the hub under the identity topic', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('session:sess-1', (e) => seen.push(e));
    const sock = new FakeSocket();
    handleUplinkConnection(sock as unknown as UplinkSocketLike, IDENTITY, hub);

    sock.emit('message', JSON.stringify({ topic: 'session', type: 'reply-delta', payload: { textDelta: 'A' } }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ topic: 'session:sess-1', type: 'reply-delta', payload: { textDelta: 'A' } });
  });

  it('accepts a Buffer payload (ws default) as well as a string', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('session:sess-1', (e) => seen.push(e));
    const sock = new FakeSocket();
    handleUplinkConnection(sock as unknown as UplinkSocketLike, IDENTITY, hub);

    sock.emit('message', Buffer.from(JSON.stringify({ topic: 'session', type: 'runtime-event', payload: 1 })), true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ topic: 'session:sess-1', type: 'runtime-event' });
  });

  it('drops a malformed frame without closing the socket (INV-R1)', () => {
    const hub = new RealtimeHub();
    const publishSpy = vi.spyOn(hub, 'publish');
    const sock = new FakeSocket();
    handleUplinkConnection(sock as unknown as UplinkSocketLike, IDENTITY, hub);

    sock.emit('message', 'garbage{');
    sock.emit('message', JSON.stringify({ topic: 'board', type: 'runtime-event' }));
    expect(publishSpy).not.toHaveBeenCalled();
    expect(sock.closed).toBeNull();
  });

  it('closes the socket with 1008 once the per-second frame cap is exceeded', () => {
    const hub = new RealtimeHub();
    const sock = new FakeSocket();
    handleUplinkConnection(sock as unknown as UplinkSocketLike, IDENTITY, hub);
    const valid = JSON.stringify({ topic: 'session', type: 'reply-delta', payload: 0 });
    for (let i = 0; i < MAX_UPLINK_FRAMES_PER_SEC + 1; i++) sock.emit('message', valid);
    expect(sock.closed?.code).toBe(1008);
  });
});

describe('authenticateUpgrade', () => {
  const resolve = (bearer: string): UplinkIdentity | null => (bearer === 'good-token' ? IDENTITY : null);

  it('resolves an identity from a valid Bearer header', () => {
    const req = { headers: { authorization: 'Bearer good-token' } } as unknown as http.IncomingMessage;
    expect(authenticateUpgrade(req, resolve)).toEqual(IDENTITY);
  });

  it('returns null for a missing header, a non-Bearer header, and an unknown bearer', () => {
    expect(authenticateUpgrade({ headers: {} } as http.IncomingMessage, resolve)).toBeNull();
    expect(
      authenticateUpgrade({ headers: { authorization: 'Basic abc' } } as unknown as http.IncomingMessage, resolve),
    ).toBeNull();
    expect(
      authenticateUpgrade({ headers: { authorization: 'Bearer nope' } } as unknown as http.IncomingMessage, resolve),
    ).toBeNull();
  });
});

describe('attachRealtimeUplinkServer (real socket)', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  function registerWs(list: (() => void)[], ws: WebSocket): void {
    ws.on('error', () => {});
    list.push(() => {
      try {
        ws.terminate();
      } catch {}
    });
  }

  async function startServer(hub: RealtimeHub): Promise<number> {
    const server = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    attachRealtimeUplinkServer(server, {
      resolveIdentity: (bearer) => (bearer === 'good-token' ? IDENTITY : null),
      hub,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => server.close());
    return (server.address() as AddressInfo).port;
  }

  it('accepts an authed uplink and routes its frame into the hub', async () => {
    const hub = new RealtimeHub();
    const port = await startServer(hub);
    const received = new Promise<RtEvent>((resolve) => hub.subscribe('session:sess-1', resolve));

    const ws = new WebSocket(`ws://127.0.0.1:${port}/realtime`, {
      headers: { Authorization: 'Bearer good-token' },
    });
    registerWs(cleanups, ws);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    ws.send(JSON.stringify({ topic: 'session', type: 'reply-delta', payload: { textDelta: 'live' } }));

    const event = await received;
    expect(event).toMatchObject({ topic: 'session:sess-1', type: 'reply-delta', payload: { textDelta: 'live' } });
  });

  it('removes the upgrade listener and terminates active clients before closing', async () => {
    const server = http.createServer();
    const listenersBeforeAttach = server.listenerCount('upgrade');
    const realtime = attachRealtimeUplinkServer(server, {
      resolveIdentity: (bearer) => (bearer === 'good-token' ? IDENTITY : null),
      hub: new RealtimeHub(),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const clients = [
      new WebSocket(`ws://127.0.0.1:${port}/realtime`, {
        headers: { Authorization: 'Bearer good-token' },
      }),
      new WebSocket(`ws://127.0.0.1:${port}/realtime`, {
        headers: { Authorization: 'Bearer good-token' },
      }),
    ];
    for (const client of clients) client.on('error', () => {});
    await Promise.all(
      clients.map(
        (client) =>
          new Promise<void>((resolve, reject) => {
            client.once('open', resolve);
            client.once('error', reject);
          }),
      ),
    );
    const clientsClosed = clients.map(
      (client) => new Promise<void>((resolve) => client.once('close', () => resolve())),
    );
    const trace: string[] = [];
    const serverOff = server.off.bind(server);
    vi.spyOn(server, 'off').mockImplementation((event, listener) => {
      if (event === 'upgrade') trace.push('remove upgrade listener');
      return serverOff(event, listener);
    });
    const serverSideClients = [...realtime.wss.clients];
    expect(serverSideClients).toHaveLength(2);
    for (const [index, serverSideClient] of serverSideClients.entries()) {
      const terminateClient = serverSideClient.terminate.bind(serverSideClient);
      vi.spyOn(serverSideClient, 'terminate').mockImplementation(() => {
        trace.push(`terminate client ${index + 1}`);
        terminateClient();
      });
    }
    const closeWss = realtime.wss.close.bind(realtime.wss);
    vi.spyOn(realtime.wss, 'close').mockImplementation((callback) => {
      trace.push('close WSS');
      return closeWss(callback);
    });

    const firstClose = realtime.close();
    const concurrentClose = realtime.close();
    expect(concurrentClose).toBe(firstClose);
    await firstClose;
    await Promise.all(clientsClosed);
    const completedClose = realtime.close();

    expect(completedClose).toBe(firstClose);
    expect(trace).toEqual(['remove upgrade listener', 'terminate client 1', 'terminate client 2', 'close WSS']);
    expect(server.listenerCount('upgrade')).toBe(listenersBeforeAttach);
    expect(realtime.wss.clients.size).toBe(0);
    expect(clients.every((client) => client.readyState === WebSocket.CLOSED)).toBe(true);
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  it('rejects an unauthed uplink at the handshake with 401 (no WS completes)', async () => {
    const hub = new RealtimeHub();
    const port = await startServer(hub);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/realtime`, { headers: { Authorization: 'Bearer wrong' } });
    registerWs(cleanups, ws);

    const status = await new Promise<number>((resolve, reject) => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('handshake should not have completed')));
    });
    expect(status).toBe(401);
  });

  it('rejects an upgrade on a non-/realtime path with 404', async () => {
    const hub = new RealtimeHub();
    const port = await startServer(hub);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/nope`, { headers: { Authorization: 'Bearer good-token' } });
    registerWs(cleanups, ws);

    const status = await new Promise<number>((resolve, reject) => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('handshake should not have completed')));
    });
    expect(status).toBe(404);
  });
});
