import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CurrentToolPill } from './CurrentToolPill';

describe('CurrentToolPill', () => {
  it('renders tool name + formatted elapsed (<1s / s / m+s / h+m)', () => {
    render(<CurrentToolPill tool="Bash" elapsedMs={500} declaredTimeoutMs={0} />);
    expect(screen.getByText('Bash')).toBeInTheDocument();
    expect(screen.getByText('<1 秒')).toBeInTheDocument();
  });

  it('shows seconds in single-digit form when under a minute', () => {
    render(<CurrentToolPill tool="Read" elapsedMs={42_000} declaredTimeoutMs={0} />);
    expect(screen.getByText('42 秒')).toBeInTheDocument();
  });

  it('formats minutes + seconds when under an hour', () => {
    render(<CurrentToolPill tool="WebFetch" elapsedMs={125_000} declaredTimeoutMs={0} />);
    expect(screen.getByText('2 分 5 秒')).toBeInTheDocument();
  });

  it('flips to amber + data-tool-overtime when elapsed > declared timeout', () => {
    render(<CurrentToolPill tool="LongTask" elapsedMs={61_000} declaredTimeoutMs={60_000} />);
    const pill = screen.getByText('LongTask').parentElement;
    expect(pill).toHaveAttribute('data-tool-overtime', 'true');
    expect(pill?.querySelector('[aria-hidden]')).toHaveClass('bg-warning');
    expect(pill).toHaveClass('text-text-muted');
  });

  it('stays neutral when no declared timeout (0) regardless of elapsed', () => {
    render(<CurrentToolPill tool="Bash" elapsedMs={5 * 60_000} declaredTimeoutMs={0} />);
    const pill = screen.getByText('Bash').parentElement;
    expect(pill).toHaveAttribute('data-tool-overtime', 'false');
    expect(pill?.querySelector('[aria-hidden]')).not.toHaveClass('bg-warning');
    expect(pill).toHaveClass('text-text-muted');
  });
});
