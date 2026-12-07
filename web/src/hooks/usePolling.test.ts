import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePolling } from './usePolling';

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('usePolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
    setVisibility('visible');
  });

  it('polls on the interval while visible and leaves the first read to the caller', () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, 5000));
    expect(poll).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(15_000));
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('stops while the tab is hidden and reads once on return', () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, 5000));
    act(() => setVisibility('hidden'));
    act(() => vi.advanceTimersByTime(60_000));
    expect(poll).not.toHaveBeenCalled();

    act(() => setVisibility('visible'));
    expect(poll).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(5000));
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('does not poll when disabled or with a non-positive interval', () => {
    const poll = vi.fn();
    const { rerender } = renderHook(({ enabled, ms }) => usePolling(poll, ms, { enabled }), {
      initialProps: { enabled: false, ms: 5000 },
    });
    act(() => vi.advanceTimersByTime(20_000));
    rerender({ enabled: true, ms: 0 });
    act(() => vi.advanceTimersByTime(20_000));
    expect(poll).not.toHaveBeenCalled();
    rerender({ enabled: true, ms: 5000 });
    act(() => vi.advanceTimersByTime(5000));
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('runs the latest callback without restarting the interval', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ poll }) => usePolling(poll, 5000), { initialProps: { poll: first } });
    act(() => vi.advanceTimersByTime(3000));
    rerender({ poll: second });
    act(() => vi.advanceTimersByTime(2000));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('reads again when the network returns, but not while the page is hidden', () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, 5000));
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(poll).toHaveBeenCalledTimes(1);

    act(() => setVisibility('hidden'));
    poll.mockClear();
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(poll).not.toHaveBeenCalled();
  });

  it('reads again when the page is restored from the back/forward cache, not on an ordinary show', () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, 5000));
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    });
    expect(poll).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('ignores resume events while disabled', () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, 5000, { enabled: false }));
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(poll).not.toHaveBeenCalled();
  });
});
