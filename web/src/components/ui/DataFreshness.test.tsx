import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

import { DataFreshness } from './DataFreshness';
import { PageHeader } from './PageScaffold';

afterEach(() => vi.useRealTimers());

const NOW = Date.parse('2026-01-01T12:00:00Z');
const minutesAgo = (n: number) => NOW - n * 60_000;

function row(container: HTMLElement) {
  return container.querySelector('[data-page-freshness]') as HTMLElement;
}

describe('DataFreshness', () => {
  it('shows a turning icon and the age while the phone snapshot is being refreshed', () => {
    vi.useFakeTimers({ now: NOW });
    const { container } = render(<DataFreshness dataAt={minutesAgo(6)} fromSnapshot />);
    expect(row(container).textContent).toBe('6 分钟前的数据，正在更新');
    expect(row(container).querySelector('svg')).not.toBeNull();
    expect(row(container).querySelector('svg')?.getAttribute('class')).toContain('animate-spin');
  });

  it('says "just now" below one minute', () => {
    vi.useFakeTimers({ now: NOW });
    const snapshot = render(<DataFreshness dataAt={NOW - 20_000} fromSnapshot />);
    expect(row(snapshot.container).textContent).toBe('刚才的数据，正在更新');
    const updated = render(<DataFreshness dataAt={NOW - 20_000} />);
    expect(row(updated.container).textContent).toBe('刚刚更新');
    expect(row(updated.container).querySelector('svg')).toBeNull();
    const failed = render(<DataFreshness dataAt={NOW - 20_000} failed />);
    expect(row(failed.container).textContent).toBe('刚才的数据');
  });

  it('uses hours and days for older data', () => {
    vi.useFakeTimers({ now: NOW });
    const hours = render(<DataFreshness dataAt={minutesAgo(125)} fromSnapshot />);
    expect(row(hours.container).textContent).toBe('2 小时前的数据，正在更新');
    const days = render(<DataFreshness dataAt={minutesAgo(60 * 24 * 3 + 5)} failed />);
    expect(row(days.container).textContent).toBe('3 天前的数据');
  });

  it('after a failed refresh shows the age of the data without the icon', () => {
    vi.useFakeTimers({ now: NOW });
    const { container } = render(<DataFreshness dataAt={minutesAgo(40)} fromSnapshot failed />);
    expect(row(container).textContent).toBe('40 分钟前的数据');
    expect(row(container).querySelector('svg')).toBeNull();
  });

  it('counts on every minute while visible and stops while hidden', () => {
    vi.useFakeTimers({ now: NOW });
    const { container } = render(<DataFreshness dataAt={NOW} />);
    expect(row(container).textContent).toBe('刚刚更新');
    act(() => void vi.advanceTimersByTime(60_000));
    expect(row(container).textContent).toBe('1 分钟前更新');
    act(() => void vi.advanceTimersByTime(4 * 60_000));
    expect(row(container).textContent).toBe('5 分钟前更新');

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(row(container).textContent).toBe('5 分钟前更新');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(row(container).textContent).toBe('15 分钟前更新');
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('keeps a fixed-height row in every state, empty before there is data', () => {
    const empty = render(<DataFreshness dataAt={null} />);
    expect(row(empty.container).textContent).toBe('');
    expect(row(empty.container).className).toContain('h-[16px]');
    const filled = render(<DataFreshness dataAt={Date.now()} />);
    expect(row(filled.container).className).toContain('h-[16px]');
    expect(row(filled.container).className).toContain('text-[12px]');
    expect(row(filled.container).className).toContain('text-text-muted');
  });

  it('sits under the title in the page header', () => {
    const { container } = render(<PageHeader title="总览" freshness={{ dataAt: Date.now() }} />);
    const title = container.querySelector('h1') as HTMLElement;
    const line = row(container);
    expect(title.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.parentElement).toBe(line.parentElement);
  });
});
