import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// jsdom does not implement `window.matchMedia`. `next-themes` calls it to
// resolve the `system` theme via `prefers-color-scheme`, so any test
// touching <ThemeProvider> would otherwise crash with
// "TypeError: window.matchMedia is not a function". The polyfill defaults
// to `matches: false` (light) and ignores listener wiring — tests that
// need a different system preference can override per-test.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

// React Flow observes its viewport before laying out nodes. jsdom has no
// ResizeObserver, so tests provide the minimal callback-compatible surface.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    private readonly callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }

    observe(target: Element): void {
      const contentRect = {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        top: 0,
        right: 800,
        bottom: 600,
        left: 0,
        toJSON: () => ({}),
      } as DOMRectReadOnly;
      this.callback(
        [
          {
            target,
            contentRect,
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
          },
        ],
        this,
      );
    }
    unobserve(): void {}
    disconnect(): void {}
  };
}

// RTL's waitFor polls via setTimeout. When a test uses vi.useFakeTimers(),
// those internal polling timeouts never fire and waitFor stalls to its
// 1000ms hard timeout. Wrapping the callback in asyncWrapper and advancing
// fake timers by the RTL poll interval (50ms default) for every iteration
// lets waitFor converge even under fake-timer control.
//
// This wrapper is a no-op when real timers are active: vi.isFakeTimers()
// is false, so the branch falls through to a plain await cb().
configure({
  asyncWrapper: async (cb) => {
    if (!vi.isFakeTimers()) {
      return cb();
    }
    let result: unknown;
    let done = false;
    const wrap = async () => {
      result = await cb();
      done = true;
    };
    const p = wrap();
    while (!done) {
      await vi.advanceTimersByTimeAsync(50);
    }
    await p;
    return result;
  },
});

afterEach(() => {
  cleanup();
});
