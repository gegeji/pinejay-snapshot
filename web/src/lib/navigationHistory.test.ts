import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreScroll } from './navigationHistory';

function scrollableMain(): {
  main: HTMLElement;
  setContentHeight: (height: number) => void;
  userScrollsTo: (top: number) => void;
} {
  const main = document.createElement('main');
  let max = 0;
  let top = 0;
  Object.defineProperty(main, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, max));
    },
  });
  Object.defineProperty(main, 'scrollHeight', { configurable: true, get: () => max + 100 });
  Object.defineProperty(main, 'clientHeight', { configurable: true, get: () => 100 });
  document.body.appendChild(main);
  return {
    main,
    setContentHeight: (height) => {
      max = height;
      if (top > max) {
        top = max;
        main.dispatchEvent(new Event('scroll'));
      }
    },
    userScrollsTo: (value) => {
      top = Math.max(0, Math.min(value, max));
      main.dispatchEvent(new Event('scroll'));
    },
  };
}

const flushMutations = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('restoreScroll', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('restores the position when the content arrives after the polling window', async () => {
    const { main, setContentHeight } = scrollableMain();
    const stop = restoreScroll({ main: 800 });
    vi.advanceTimersByTime(3_000);
    expect(main.scrollTop).toBe(0);

    setContentHeight(2_000);
    main.appendChild(document.createElement('div'));
    await flushMutations();

    expect(main.scrollTop).toBe(800);
    stop();
  });

  it('gives up once the user starts scrolling', async () => {
    const { main, setContentHeight } = scrollableMain();
    restoreScroll({ main: 800 });
    window.dispatchEvent(new Event('wheel'));

    setContentHeight(2_000);
    main.appendChild(document.createElement('div'));
    await flushMutations();

    expect(main.scrollTop).toBe(0);
  });

  it('gives up once the user drags the page elsewhere without a wheel, key or touch', async () => {
    const { main, setContentHeight, userScrollsTo } = scrollableMain();
    setContentHeight(300);
    restoreScroll({ main: 800 });
    expect(main.scrollTop).toBe(300);
    userScrollsTo(120);

    setContentHeight(2_000);
    main.appendChild(document.createElement('div'));
    await flushMutations();

    expect(main.scrollTop).toBe(120);
  });

  it('keeps restoring when the page only shrank and the browser moved the position to the new bottom', async () => {
    const { main, setContentHeight } = scrollableMain();
    setContentHeight(600);
    restoreScroll({ main: 800 });
    expect(main.scrollTop).toBe(600);
    setContentHeight(200);

    setContentHeight(2_000);
    main.appendChild(document.createElement('div'));
    await flushMutations();

    expect(main.scrollTop).toBe(800);
  });

  it('treats a fractional clamp to the new bottom as the browser, not the user', async () => {
    const main = document.createElement('main');
    let top = 0;
    let bottom = 600;
    Object.defineProperty(main, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = Math.max(0, Math.min(value, bottom));
      },
    });
    Object.defineProperty(main, 'scrollHeight', { configurable: true, get: () => Math.round(bottom) + 100 });
    Object.defineProperty(main, 'clientHeight', { configurable: true, get: () => 100 });
    document.body.appendChild(main);
    restoreScroll({ main: 800 });
    expect(main.scrollTop).toBe(600);

    bottom = 200.5;
    top = 200.5;
    main.dispatchEvent(new Event('scroll'));
    bottom = 2_000;
    main.appendChild(document.createElement('div'));
    await flushMutations();

    expect(main.scrollTop).toBe(800);
  });

  it('stops waiting for content after its time limit', async () => {
    const { main, setContentHeight } = scrollableMain();
    restoreScroll({ main: 800 });
    vi.advanceTimersByTime(16_000);

    setContentHeight(2_000);
    main.appendChild(document.createElement('div'));
    await flushMutations();

    expect(main.scrollTop).toBe(0);
  });
});
