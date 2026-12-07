import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DisclosureToggle } from './DisclosureToggle';

describe('DisclosureToggle', () => {
  it('points right while collapsed and down while expanded', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <DisclosureToggle expanded={false} onToggle={onToggle}>
        展开
      </DisclosureToggle>,
    );
    const button = screen.getByRole('button', { name: '展开' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledOnce();
    rerender(
      <DisclosureToggle expanded onToggle={onToggle}>
        收起
      </DisclosureToggle>,
    );
    expect(screen.getByRole('button', { name: '收起' }).querySelector('svg.lucide-chevron-down')).not.toBeNull();
  });
});
