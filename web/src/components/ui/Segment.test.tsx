import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Segment } from './Segment';

describe('Segment', () => {
  it('marks the active option as pressed', () => {
    render(
      <Segment
        value="board"
        options={[
          { value: 'board', label: 'Board' },
          { value: 'timeline', label: 'Timeline' },
        ]}
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Timeline' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('emits onChange when an inactive option is clicked', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Segment
        value="board"
        options={[
          { value: 'board', label: 'Board' },
          { value: 'timeline', label: 'Timeline' },
        ]}
        onChange={onChange}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(onChange).toHaveBeenCalledWith('timeline');
  });
});
