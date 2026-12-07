import { EventEmitter } from 'events';

import { afterEach, describe, expect, it, vi } from 'vitest';

function makeFakeChild(): EventEmitter & { unref: ReturnType<typeof vi.fn> } {
  const child = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
  child.unref = vi.fn();
  return child;
}

let nextChild: ReturnType<typeof makeFakeChild>;
const mockSpawn = vi.fn((..._args: unknown[]) => nextChild);
vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

import { openUrl } from './browser.js';

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

afterEach(() => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  mockSpawn.mockClear();
});

describe('openUrl', () => {
  it('uses "open" on macOS', () => {
    setPlatform('darwin');
    nextChild = makeFakeChild();
    openUrl('https://example.com');
    expect(mockSpawn).toHaveBeenCalledWith(
      'open',
      ['https://example.com'],
      expect.objectContaining({ stdio: 'ignore', detached: true }),
    );
  });

  it('uses "xdg-open" on non-macOS platforms', () => {
    setPlatform('linux');
    nextChild = makeFakeChild();
    openUrl('https://example.com');
    expect(mockSpawn).toHaveBeenCalledWith(
      'xdg-open',
      ['https://example.com'],
      expect.objectContaining({ stdio: 'ignore', detached: true }),
    );
  });

  it('detaches and unrefs the child so it never blocks setup from exiting', () => {
    setPlatform('darwin');
    nextChild = makeFakeChild();
    openUrl('https://example.com');
    expect(nextChild.unref).toHaveBeenCalledTimes(1);
  });

  it('swallows a spawn-time error event instead of crashing setup', () => {
    setPlatform('linux');
    nextChild = makeFakeChild();
    expect(() => {
      openUrl('https://example.com');
      nextChild.emit('error', new Error('xdg-open: command not found'));
    }).not.toThrow();
  });

  it('swallows a synchronous throw from spawn itself (e.g. headless/no-shell environments)', () => {
    setPlatform('linux');
    mockSpawn.mockImplementationOnce(() => {
      throw new Error('spawn EACCES');
    });
    expect(() => openUrl('https://example.com')).not.toThrow();
  });
});
