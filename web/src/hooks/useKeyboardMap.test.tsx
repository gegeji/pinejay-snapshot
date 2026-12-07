import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useKeyboardMap, type KeyboardMapCallbacks } from './useKeyboardMap';

function Harness({ cb, rowIds = ['evt_a', 'evt_b', 'evt_c'] }: { cb: KeyboardMapCallbacks; rowIds?: string[] }) {
  useKeyboardMap(cb);
  return (
    <div>
      <section data-lens="issues">
        {rowIds.map((id) => (
          <button key={id} data-event-id={id} onClick={() => cb.navigateTo('/issues')}>
            {id}
          </button>
        ))}
      </section>
      <input data-testid="text-input" data-filter-input placeholder="type here" />
    </div>
  );
}

function makeCb(): KeyboardMapCallbacks {
  return {
    navigateTo: vi.fn(),
    refresh: vi.fn(),
    cycleTheme: vi.fn(),
    toggleCheatSheet: vi.fn(),
    onEscape: vi.fn(),
  };
}

describe('useKeyboardMap', () => {
  let cb: KeyboardMapCallbacks;
  beforeEach(() => {
    cb = makeCb();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('g i navigates to /issues', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('g');
    await user.keyboard('i');
    expect(cb.navigateTo).toHaveBeenCalledWith('/issues');
  });

  it('g s navigates to the agents area', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('gs');
    expect(cb.navigateTo).toHaveBeenCalledWith('/agents');
  });

  it('does not keep the retired g t task shortcut active', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('gt');
    expect(cb.navigateTo).not.toHaveBeenCalled();
  });

  it('g then unknown letter cancels chord silently', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('gx');
    expect(cb.navigateTo).not.toHaveBeenCalled();
  });

  it('chord times out after 1s', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('g');
    act(() => {
      vi.advanceTimersByTime(1100);
    });
    await user.keyboard('i');
    expect(cb.navigateTo).not.toHaveBeenCalled();
  });

  it('j / k navigate row focus', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('j');
    expect(document.activeElement).toBe(screen.getByText('evt_a'));
    await user.keyboard('j');
    expect(document.activeElement).toBe(screen.getByText('evt_b'));
    await user.keyboard('k');
    expect(document.activeElement).toBe(screen.getByText('evt_a'));
  });

  it('Enter on focused row triggers click', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('j');
    await user.keyboard('{Enter}');
    expect(cb.navigateTo).toHaveBeenCalledWith('/issues');
  });

  it('/ focuses the page-declared filter input', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('/');
    expect(document.activeElement).toBe(screen.getByTestId('text-input'));
  });

  it('Esc fires onEscape', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('{Escape}');
    expect(cb.onEscape).toHaveBeenCalled();
  });

  it('? toggles cheat sheet', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('?');
    expect(cb.toggleCheatSheet).toHaveBeenCalled();
  });

  it('t cycles theme; r refreshes', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    await user.keyboard('t');
    expect(cb.cycleTheme).toHaveBeenCalled();
    await user.keyboard('r');
    expect(cb.refresh).toHaveBeenCalled();
  });

  it('skips non-Esc bindings when an input is focused', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Harness cb={cb} />);
    const input = screen.getByTestId('text-input');
    input.focus();
    await user.keyboard('gi');
    expect(cb.navigateTo).not.toHaveBeenCalled();
    await user.keyboard('t');
    expect(cb.cycleTheme).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(cb.onEscape).toHaveBeenCalled();
  });
});
