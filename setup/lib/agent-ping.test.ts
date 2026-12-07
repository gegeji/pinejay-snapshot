import { EventEmitter } from 'events';

import { describe, expect, it, vi, beforeEach } from 'vitest';

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

let nextChild: FakeChild;
const mockSpawn = vi.fn((..._args: unknown[]) => nextChild);
vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

import { pingCliAgent } from './agent-ping.js';

beforeEach(() => {
  nextChild = makeFakeChild();
  mockSpawn.mockClear();
});

describe('pingCliAgent', () => {
  it('resolves "ok" on exit code 0 with non-empty stdout', async () => {
    const promise = pingCliAgent(1000);
    nextChild.stdout.emit('data', Buffer.from('pong\n'));
    nextChild.emit('close', 0);
    await expect(promise).resolves.toBe('ok');
  });

  it('resolves "no_reply" on exit code 0 with empty stdout', async () => {
    const promise = pingCliAgent(1000);
    nextChild.emit('close', 0);
    await expect(promise).resolves.toBe('no_reply');
  });

  it('resolves "socket_error" on exit code 2, per the chat.ts contract', async () => {
    const promise = pingCliAgent(1000);
    nextChild.emit('close', 2);
    await expect(promise).resolves.toBe('socket_error');
  });

  it('resolves "no_reply" on any other non-zero exit code (e.g. chat.ts\'s own 120s stop)', async () => {
    const promise = pingCliAgent(1000);
    nextChild.emit('close', 3);
    await expect(promise).resolves.toBe('no_reply');
  });

  it('resolves "socket_error" when the child fails to spawn at all', async () => {
    const promise = pingCliAgent(1000);
    nextChild.emit('error', new Error('ENOENT'));
    await expect(promise).resolves.toBe('socket_error');
  });

  it('resolves "no_reply" and kills the child once its own timeout elapses', async () => {
    const promise = pingCliAgent(10);
    await expect(promise).resolves.toBe('no_reply');
    expect(nextChild.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('ignores a close event that arrives after the timeout already settled the promise', async () => {
    const promise = pingCliAgent(10);
    const result = await promise;
    expect(result).toBe('no_reply');
    expect(() => {
      nextChild.stdout.emit('data', Buffer.from('pong'));
      nextChild.emit('close', 0);
    }).not.toThrow();
  });

  it('spawns the expected pnpm chat-ping command', async () => {
    const promise = pingCliAgent(1000);
    nextChild.emit('close', 0);
    await promise;
    expect(mockSpawn).toHaveBeenCalledWith(
      'pnpm',
      ['run', 'chat', 'ping'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
    );
  });
});
