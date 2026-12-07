import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ROW_HOVER, STRETCHED_LINK, TextLink } from './TextLink';

function inRouter(node: React.ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>);
}

describe('TextLink', () => {
  it('draws a trailing arrow and no underline for a jump inside the panel', () => {
    inRouter(
      <TextLink intent="go" to="/m/chronicle/timeline">
        在时间线中查看
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: '在时间线中查看' });
    expect(link).toHaveAttribute('href', '/m/chronicle/timeline');
    expect(link.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(link.querySelector('svg.lucide-arrow-right')).not.toBeNull();
    expect(link.textContent).toBe('在时间线中查看');
  });

  it('opens an external link in a new tab with its own icon', () => {
    render(
      <TextLink intent="external" href="https://example.com/source">
        打开来源文档
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: '打开来源文档' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
    expect(link.querySelector('svg.lucide-external-link')).not.toBeNull();
  });

  it('hands an app link off in place with the same external icon', () => {
    render(
      <TextLink intent="external" href="eudic://dict/outclass" title="在欧路词典中打开">
        outclass
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: 'outclass' });
    expect(link).toHaveAttribute('href', 'eudic://dict/outclass');
    expect(link).not.toHaveAttribute('target');
    expect(link.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(link.querySelector('svg.lucide-external-link')).not.toBeNull();
  });

  it('can cut a long external title with an ellipsis and keep its icon', () => {
    render(
      <TextLink intent="external" href="https://example.com/article" truncate>
        A long article title
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: 'A long article title' });
    expect(link).toHaveClass('min-w-0', 'max-w-full');
    expect(link.firstElementChild).toHaveClass('min-w-0', 'truncate');
    expect(link.querySelector('svg.lucide-external-link')).not.toBeNull();
  });

  it('keeps a faint underline only for a name inside running text', () => {
    inRouter(
      <TextLink intent="inline" to="/groups/feed_intel">
        feed_intel
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: 'feed_intel' });
    expect(link).toHaveClass('underline', 'decoration-link/35', 'hover:decoration-link');
    expect(link.querySelector('svg')).toBeNull();
  });

  it('lets a row link cover its row without link colour', () => {
    inRouter(
      <div className={ROW_HOVER}>
        <TextLink intent="row" to="/m/chronicle/entity/7" className={STRETCHED_LINK}>
          雕塑园
        </TextLink>
      </div>,
    );
    const link = screen.getByRole('link', { name: '雕塑园' });
    expect(link).toHaveClass('text-text', 'after:absolute', 'after:inset-0');
    expect(link.parentElement).toHaveClass('relative', 'hover:bg-hover');
  });

  it('draws an action as a plain text button that can be disabled', () => {
    render(
      <TextLink intent="action" onClick={() => {}} disabled>
        上一页
      </TextLink>,
    );
    const button = screen.getByRole('button', { name: '上一页' });
    expect(button).toBeDisabled();
    expect(button.querySelector('svg')).toBeNull();
  });

  it('renders a button when the link runs an action', () => {
    const onClick = vi.fn();
    render(
      <TextLink intent="go" onClick={onClick} data-group-link="feed_intel">
        查看全部问题
      </TextLink>,
    );
    const button = screen.getByRole('button', { name: '查看全部问题' });
    expect(button).toHaveAttribute('data-group-link', 'feed_intel');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });
});
