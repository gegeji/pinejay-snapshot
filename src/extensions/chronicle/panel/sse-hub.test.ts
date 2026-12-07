import type { ServerResponse } from 'http';

import { describe, expect, it, vi } from 'vitest';

import { ChronicleSseHub } from './sse-hub.js';

function fakeRes(): ServerResponse & { written: string[] } {
  const written: string[] = [];
  const res = {
    write: (chunk: string) => {
      written.push(chunk);
      return true;
    },
    written,
  } as unknown as ServerResponse & { written: string[] };
  return res;
}

describe('ChronicleSseHub', () => {
  it('broadcasts a payload to all subscribers of a thread as an SSE data frame', () => {
    const hub = new ChronicleSseHub();
    const a = fakeRes();
    const b = fakeRes();
    hub.register('t1', a);
    hub.register('t1', b);
    hub.register('t2', fakeRes());

    hub.broadcast('t1', { role: 'assistant', content: 'hi' });

    expect(a.written).toEqual(['data: {"role":"assistant","content":"hi"}\n\n']);
    expect(b.written).toEqual(['data: {"role":"assistant","content":"hi"}\n\n']);
  });

  it('does not throw when broadcasting to a thread with no subscribers', () => {
    const hub = new ChronicleSseHub();
    expect(() => hub.broadcast('nobody', { role: 'assistant', content: 'x' })).not.toThrow();
  });

  it('remove() stops further delivery to that connection', () => {
    const hub = new ChronicleSseHub();
    const a = fakeRes();
    hub.register('t1', a);
    hub.remove('t1', a);
    hub.broadcast('t1', { role: 'assistant', content: 'hi' });
    expect(a.written).toEqual([]);
  });

  it('a write failure on one connection does not block the others', () => {
    const hub = new ChronicleSseHub();
    const bad = {
      write: () => {
        throw new Error('socket closed');
      },
    } as unknown as ServerResponse;
    const good = fakeRes();
    hub.register('t1', bad);
    hub.register('t1', good);
    expect(() => hub.broadcast('t1', { role: 'assistant', content: 'ok' })).not.toThrow();
    expect(good.written.length).toBe(1);
  });

  it('ends every open stream before the HTTP server is closed', () => {
    const hub = new ChronicleSseHub();
    const endA = vi.fn();
    const endB = vi.fn();
    hub.register('t1', { write: vi.fn(), end: endA } as unknown as ServerResponse);
    hub.register('t2', { write: vi.fn(), end: endB } as unknown as ServerResponse);

    hub.closeAll();

    expect(endA).toHaveBeenCalledOnce();
    expect(endB).toHaveBeenCalledOnce();
    expect(() => hub.broadcast('t1', { role: 'assistant', content: 'late' })).not.toThrow();
  });
});
