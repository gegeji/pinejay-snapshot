import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Pill } from './Pill';

describe('Pill', () => {
  it('renders a neutral label on the 6% text tint by default', () => {
    render(<Pill>running</Pill>);
    const el = screen.getByText('running');
    expect(el).toHaveClass('bg-tag', 'text-text-secondary', 'rounded-xs');
  });

  it('keeps a label on one line', () => {
    render(<Pill>已归档</Pill>);
    expect(screen.getByText('已归档')).toHaveClass('whitespace-nowrap');
  });

  it('takes the brand light purple only for the accent tone', () => {
    render(<Pill sev="accent">主线 1</Pill>);
    expect(screen.getByText('主线 1')).toHaveClass('bg-accent-soft', 'text-accent-text');
  });

  it('tints the ground for status tones and keeps the text neutral', () => {
    render(
      <>
        <Pill sev="error">failed</Pill>
        <Pill sev="warn">stale</Pill>
        <Pill sev="success">ok</Pill>
      </>,
    );
    expect(screen.getByText('failed')).toHaveClass('bg-danger-soft', 'text-text');
    expect(screen.getByText('stale')).toHaveClass('bg-warning-soft', 'text-text');
    expect(screen.getByText('ok')).toHaveClass('bg-positive-soft', 'text-text');
  });

  it('renders nothing when there is no label', () => {
    const { container } = render(
      <>
        <Pill>{''}</Pill>
        <Pill>{null}</Pill>
        <Pill>{undefined}</Pill>
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
