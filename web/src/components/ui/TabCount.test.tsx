import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TAB_WITH_COUNT, TabCount, tabClass } from './TabCount';

describe('TabCount', () => {
  it('renders the count in the body face with tabular figures, not monospace', () => {
    render(<TabCount>20</TabCount>);
    const el = screen.getByText('20');
    expect(el).toHaveClass('tabular-nums', 'text-text-muted', 'text-meta');
    expect(el).not.toHaveClass('font-mono');
  });

  it('keeps caller size and colour classes', () => {
    render(<TabCount className="text-[12px] leading-4 text-danger-text">3</TabCount>);
    const el = screen.getByText('3');
    expect(el).toHaveClass('text-[12px]', 'leading-4', 'text-danger-text');
    expect(el).not.toHaveClass('text-text-muted');
  });

  it('renders nothing for a count with no content', () => {
    const { container } = render(
      <>
        <TabCount>{undefined}</TabCount>
        <TabCount>{null}</TabCount>
        <TabCount>{''}</TabCount>
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('still renders a zero', () => {
    render(<TabCount>{0}</TabCount>);
    expect(screen.getByText('0')).toBeInTheDocument();
  });

  it('aligns the label and count on the text baseline', () => {
    expect(TAB_WITH_COUNT.split(' ')).toContain('items-baseline');
  });
});

describe('tabClass', () => {
  it('marks the current tab with a 2px accent bar and never wraps the label', () => {
    expect(tabClass(true).split(' ')).toEqual(
      expect.arrayContaining(['whitespace-nowrap', 'font-semibold', 'h-[36px]']),
    );
    expect(tabClass(true)).toContain('shadow-[inset_0_-2px_0_var(--accent)]');
    expect(tabClass(true)).not.toMatch(/\brounded/);
    expect(tabClass(false)).toContain('text-text-muted');
    expect(tabClass(false)).toContain('hover:text-text');
  });

  it('greys a disabled tab and drops its hover', () => {
    expect(tabClass(false, true)).toContain('text-text-disabled');
    expect(tabClass(false, true)).not.toContain('hover:text-text');
  });
});
