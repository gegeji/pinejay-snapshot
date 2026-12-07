import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Drawer } from './Drawer';

describe('Drawer', () => {
  it('does not render content when closed', () => {
    render(
      <Drawer open={false} onClose={() => undefined}>
        body
      </Drawer>,
    );
    expect(screen.queryByText('body')).not.toBeInTheDocument();
  });

  it('renders content when open', () => {
    render(
      <Drawer open onClose={() => undefined}>
        body
      </Drawer>,
    );
    expect(screen.getByText('body')).toBeInTheDocument();
  });

  it('calls onClose when ESC pressed', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose}>
        body
      </Drawer>,
    );
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when backdrop clicked', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose}>
        body
      </Drawer>,
    );
    await user.click(screen.getByTestId('drawer-backdrop'));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes from the shared top-right close button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose} title="Session">
        body
      </Drawer>,
    );
    const close = screen.getByRole('dialog').querySelector('[data-dialog-close]') as HTMLElement;
    expect(close).not.toBeNull();
    expect(close).toHaveAccessibleName();
    expect(close).toHaveClass('btn', 'btn-ghost', 'btn-icon');
    await user.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reserves the bottom navigation bar height on narrow screens', () => {
    render(
      <Drawer open onClose={() => undefined} ariaLabel="raw">
        body
      </Drawer>,
    );
    const popup = screen.getByRole('dialog', { name: 'raw' });
    expect(popup.className).toContain('max-md:bottom-[calc(70px+env(safe-area-inset-bottom))]');
  });
});
