import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarkdownText } from './MarkdownText';

describe('MarkdownText', () => {
  it('renders GFM and preserves plain text newlines', () => {
    const { container } = render(
      <MarkdownText>
        {'## Title\n\nfirst\nsecond\n\n**bold** `code`\n\n- entry\n\n| A | B |\n|---|---|\n| x | y |\n\n> quote'}
      </MarkdownText>,
    );
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();
    expect(container.querySelector('p')).toHaveClass('whitespace-pre-line');
    expect(container.querySelector('p')?.textContent).toBe('first\nsecond');
    expect(container.querySelector('strong')).toHaveTextContent('bold');
    expect(screen.getByRole('table')).toHaveTextContent('A');
    expect(container.querySelector('blockquote')).toHaveTextContent('quote');
  });
  it('renders no HTML or remote images and sanitizes links', () => {
    const { container } = render(
      <MarkdownText>
        {'<script>alert(1)</script>\n\n![chart](https://example.com/chart.png) [unsafe](javascript:alert)'}
      </MarkdownText>,
    );
    expect(container.querySelector('script, img')).toBeNull();
    expect(screen.getByRole('link', { name: 'chart' })).toHaveAttribute('href', 'https://example.com/chart.png');
    expect(screen.getByText('unsafe')).not.toHaveAttribute('href');
  });
  it('builds unique outline anchors from parsed level-two headings', () => {
    const markdown = '## Same\n\ntext\n\n```\n## not a heading\n```\n\n## Same';
    const { container } = render(
      <>
        <MarkdownText outline>{markdown}</MarkdownText>
        <MarkdownText outline>{markdown}</MarkdownText>
      </>,
    );
    const headings = [...container.querySelectorAll('h2')];
    expect(headings).toHaveLength(4);
    expect(new Set(headings.map((h) => h.id)).size).toBe(4);
    const links = screen.getAllByRole('link', { name: 'Same' });
    expect(links).toHaveLength(4);
    links.forEach((link, i) => expect(link.getAttribute('href')).toBe('#' + headings[i].id));
  });
  it('omits the outline for one section', () => {
    const { container } = render(<MarkdownText outline>{'## One\ntext'}</MarkdownText>);
    expect(container.querySelector('aside')).toBeNull();
  });
  it('draws quotes, inline code and tables the way design system 07 describes', () => {
    const { container } = render(
      <MarkdownText>{'> note\n\nuse `x` here\n\n| A | B |\n|---|---|\n| 1 | 2 |'}</MarkdownText>,
    );
    expect(container.querySelector('blockquote')).toHaveClass('handbook-quote');
    expect(container.querySelector('blockquote')?.className).not.toMatch(/border-l|pl-/);
    expect(container.querySelector('p code')).toHaveClass('text-text-secondary');
    expect(container.querySelector('p code')?.className).not.toMatch(/bg-/);
    expect(container.querySelector('table')?.parentElement).toHaveClass('rounded-md');
  });
  it('lets a page override single elements and add its own remark plugins', () => {
    const upper = () => (tree: { children: Array<{ type: string; children?: Array<{ value?: string }> }> }) => {
      for (const node of tree.children)
        for (const child of node.children ?? []) if (child.value) child.value = child.value.toUpperCase();
    };
    const { container } = render(
      <MarkdownText remarkPlugins={[upper]} components={{ h2: ({ children }) => <h2 data-custom>{children}</h2> }}>
        {'## head\n\nbody'}
      </MarkdownText>,
    );
    expect(container.querySelector('h2[data-custom]')).toHaveTextContent('HEAD');
    expect(container.querySelector('p')).toHaveTextContent('BODY');
  });
  it('has a bubble density with one heading size, compact lists and no outline column', () => {
    const { container } = render(
      <MarkdownText density="bubble" outline>
        {'# One\n\n## Two\n\n- a\n- b\n\n---\n\ntext'}
      </MarkdownText>,
    );
    expect(container.firstElementChild).toHaveClass('bubble-prose', 'text-[14px]');
    for (const heading of container.querySelectorAll('h4')) expect(heading).toHaveClass('text-[15px]', 'font-semibold');
    expect(container.querySelectorAll('h4')).toHaveLength(2);
    expect(container.querySelector('ul')).toHaveClass('bubble-ul');
    expect(container.querySelector('hr')).toBeInTheDocument();
    expect(container.querySelector('aside')).toBeNull();
  });
});
