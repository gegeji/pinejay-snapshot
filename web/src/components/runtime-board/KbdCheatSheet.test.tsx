import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { KbdCheatSheet } from './KbdCheatSheet';
import { webI18n } from '../../i18n';

afterEach(async () => {
  await act(() => webI18n.changeLanguage('zh-CN'));
});

describe('KbdCheatSheet keyboard shortcut popover', () => {
  it('updates an open sheet while keeping its literal keys and close behavior', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<KbdCheatSheet open onClose={onClose} />);
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(screen.getByText('Go to problems')).toBeInTheDocument();
    expect(screen.getByText('Enter')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('renders nothing when closed', () => {
    const { container } = render(<KbdCheatSheet open={false} onClose={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders sections + bindings when open', () => {
    render(<KbdCheatSheet open onClose={() => {}} />);
    expect(screen.getByRole('dialog', { name: /快捷键/ })).toBeInTheDocument();
    expect(screen.getByText('导航')).toBeInTheDocument();
    expect(screen.getByText('进入问题页')).toBeInTheDocument();
    expect(screen.getByText('进入智能体页')).toBeInTheDocument();
    expect(screen.queryByText('进入任务页')).not.toBeInTheDocument();
    expect(screen.queryByText('全局搜索')).not.toBeInTheDocument();
  });

  it('Esc closes the cheat sheet', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<KbdCheatSheet open onClose={onClose} />);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('? closes the cheat sheet', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const downstream = vi.fn();
    document.addEventListener('keydown', downstream);
    render(<KbdCheatSheet open onClose={onClose} />);
    await user.keyboard('?');
    expect(onClose).toHaveBeenCalled();
    expect(downstream).not.toHaveBeenCalled();
    document.removeEventListener('keydown', downstream);
  });

  it('backdrop click closes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<KbdCheatSheet open onClose={onClose} />);
    await user.click(screen.getByTestId('cheat-sheet-backdrop'));
    expect(onClose).toHaveBeenCalled();
  });

  it('exposes data-cheat-sheet for agent scraping', () => {
    render(<KbdCheatSheet open onClose={() => {}} />);
    expect(screen.getByRole('dialog')).toHaveAttribute('data-cheat-sheet');
  });
});
