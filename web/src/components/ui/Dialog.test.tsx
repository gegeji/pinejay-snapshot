import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dialog, DialogClose, DialogCloseButton, DialogDescription, DialogTitle } from './Dialog';

function Probe({ onClose, dismissible }: { onClose: () => void; dismissible?: boolean }) {
  return (
    <Dialog onClose={onClose} dismissible={dismissible} backdropTestId="probe-backdrop">
      <DialogTitle>Undo the correction</DialogTitle>
      <DialogDescription>The statement goes back to what it said before.</DialogDescription>
      <DialogClose>Cancel</DialogClose>
    </Dialog>
  );
}

describe('Dialog', () => {
  it('names the dialog by its title and description', () => {
    render(<Probe onClose={() => undefined} />);
    const dialog = screen.getByRole('dialog', { name: 'Undo the correction' });
    expect(dialog).toHaveAccessibleDescription('The statement goes back to what it said before.');
  });

  it('closes on Escape, the backdrop and the close button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Probe onClose={onClose} />);
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('probe-backdrop'));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('stays open on Escape and backdrop clicks while it is not dismissible', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Probe onClose={onClose} dismissible={false} />);
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('probe-backdrop'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('uses the scrim token, and black 60% only for the fullscreen viewer', () => {
    const { unmount } = render(<Probe onClose={() => undefined} />);
    expect(screen.getByTestId('probe-backdrop')).toHaveClass('bg-scrim');
    expect(screen.getByTestId('probe-backdrop')).not.toHaveClass('bg-black/60');
    unmount();
    render(
      <Dialog onClose={() => undefined} placement="fullscreen" backdropTestId="viewer-backdrop" ariaLabel="Figure">
        <DialogTitle>Figure</DialogTitle>
      </Dialog>,
    );
    expect(screen.getByTestId('viewer-backdrop')).toHaveClass('bg-black/60');
    expect(screen.getByTestId('viewer-backdrop')).not.toHaveClass('bg-scrim');
  });

  it('renders the top-right close as the borderless 32px icon button and closes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog onClose={onClose}>
        <DialogTitle>Shortcuts</DialogTitle>
        <DialogCloseButton label="Close shortcuts" />
      </Dialog>,
    );
    const close = screen.getByRole('button', { name: 'Close shortcuts' });
    expect(close).toHaveClass('btn', 'btn-ghost', 'btn-icon');
    expect(close.querySelector('svg')).toHaveAttribute('width', '16');
    await user.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
