import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeHttpServer } from './http-server.js';

describe('closeHttpServer', () => {
  const sockets: net.Socket[] = [];
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
  });

  it('force-closes a half-written request at the deadline', async () => {
    let requestEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      requestEntered = resolve;
    });
    const server = http.createServer((request) => {
      requestEntered();
      request.on('data', () => {});
    });
    const closeAll = vi.spyOn(server, 'closeAllConnections');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.write('POST /stalled HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\nx');
    await entered;
    const clientClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    const closed = closeHttpServer(server, 20);
    const outcome = await Promise.race([
      closed.then(
        () => 'closed without timeout',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
    ]);
    await clientClosed;

    expect(outcome).toBe('HTTP server close timed out after 20 ms; forced remaining connections closed');
    expect(closeAll).toHaveBeenCalledOnce();
    expect(server.listening).toBe(false);
  });

  it('closes a server with no active request without forcing connections', async () => {
    const server = http.createServer((_request, response) => response.end('ok'));
    const closeAll = vi.spyOn(server, 'closeAllConnections');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    await expect(closeHttpServer(server, 100)).resolves.toBeUndefined();

    expect(closeAll).not.toHaveBeenCalled();
    expect(server.listening).toBe(false);
  });
});
