import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Button, buttonClass } from './Button';

describe('Button', () => {
  it('is a secondary 32px button by default and never submits a form by accident', () => {
    render(<Button>刷新</Button>);
    const button = screen.getByRole('button', { name: '刷新' });
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveClass('btn', 'btn-secondary');
    expect(button).not.toHaveClass('btn-sm');
  });

  it.each([
    ['primary', 'btn-primary'],
    ['secondary', 'btn-secondary'],
    ['danger', 'btn-danger'],
    ['danger-confirm', 'btn-danger-solid'],
    ['ghost', 'btn-ghost'],
  ] as const)('maps the %s variant to its shared style', (variant, expected) => {
    render(<Button variant={variant}>x</Button>);
    expect(screen.getByRole('button')).toHaveClass('btn', expected);
  });

  it('offers the 28px compact size and the square icon form', () => {
    render(
      <Button size="sm" icon aria-label="复制">
        x
      </Button>,
    );
    expect(screen.getByRole('button', { name: '复制' })).toHaveClass('btn-sm', 'btn-icon');
  });

  it('shows a spinner, keeps its colours and refuses clicks while busy', () => {
    const onClick = vi.fn();
    const { container } = render(
      <Button busy onClick={onClick}>
        批准
      </Button>,
    );
    const button = screen.getByRole('button', { name: '批准' });
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(container.querySelector('svg.animate-spin')).not.toBeNull();
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('exposes the same class string for elements that cannot be a <button>', () => {
    expect(buttonClass({ variant: 'primary', className: 'w-full' })).toBe('btn btn-primary w-full');
  });
});
