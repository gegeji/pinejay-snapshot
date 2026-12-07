import net from 'net';
import os from 'os';
import path from 'path';
import { describe, expect, it, afterEach } from 'vitest';

import { SocketTransport } from './socket-client.js';
import type { RequestFrame, ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';

const SOCKET_PATH = path.join(os.tmpdir(), `nanoclaw-test-ncl-client-${process.pid}.sock`);

let server: net.Server | undefined;

function listenWith(onLine: (line: string, socket: net.Socket) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const idx = buffer.indexOf('\n');
        if (idx < 0) return;
        onLine(buffer.slice(0, idx), socket);
      });
    });
    server = s;
    s.once('error', reject);
    s.listen(SOCKET_PATH, () => resolve());
  });
}

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

describe('SocketTransport.sendFrame', () => {
  it('writes the request as one JSON line and resolves with the parsed response line', async () => {
    let received: string | undefined;
    await listenWith((line, socket) => {
      received = line;
      const res: ResponseFrame = { id: 'req-1', ok: true, data: { echoed: true } };
      socket.write(JSON.stringify(res) + '\n');
      socket.end();
    });

    const transport = new SocketTransport(SOCKET_PATH);
    const req: RequestFrame = { id: 'req-1', command: 'groups-list', args: { limit: 5 } };
    const res = await transport.sendFrame(req);

    expect(JSON.parse(received!)).toEqual(req);
    expect(res).toEqual({ id: 'req-1', ok: true, data: { echoed: true } });
  });

  it('rejects with a descriptive error when the response line is not valid JSON', async () => {
    await listenWith((_line, socket) => {
      socket.write('this is not json\n');
      socket.end();
    });

    const transport = new SocketTransport(SOCKET_PATH);
    await expect(transport.sendFrame({ id: '1', command: 'x', args: {} })).rejects.toThrow(
      /malformed response from host/,
    );
  });

  it('rejects when the host closes the connection without sending a response', async () => {
    await listenWith((_line, socket) => {
      socket.end();
    });

    const transport = new SocketTransport(SOCKET_PATH);
    await expect(transport.sendFrame({ id: '1', command: 'x', args: {} })).rejects.toThrow(
      /host closed connection before sending response/,
    );
  });

  it('rejects when the socket path has no listener', async () => {
    const transport = new SocketTransport(path.join(os.tmpdir(), 'nanoclaw-does-not-exist.sock'));
    await expect(transport.sendFrame({ id: '1', command: 'x', args: {} })).rejects.toThrow();
  });

  it('does not double-settle when both a data event and a close event fire for the same response', async () => {
    await listenWith((_line, socket) => {
      const res: ResponseFrame = { id: 'req-2', ok: true, data: 'fine' };
      socket.end(JSON.stringify(res) + '\n');
    });

    const transport = new SocketTransport(SOCKET_PATH);
    const res = await transport.sendFrame({ id: 'req-2', command: 'x', args: {} });
    expect(res).toEqual({ id: 'req-2', ok: true, data: 'fine' });
  });
});
