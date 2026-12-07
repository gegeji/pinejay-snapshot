import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MarkdownText } from '../../components/ui/MarkdownText';
import { remarkCjkStrong } from './cjkStrong';
import { remarkRichBlocks, richBlockComponents } from './richBlocks';

function view(text: string) {
  const { container } = render(
    <MarkdownText remarkPlugins={[remarkCjkStrong, remarkRichBlocks]} components={richBlockComponents}>
      {text}
    </MarkdownText>,
  );
  return container.querySelector('.handbook-prose')!;
}

describe('course message blocks', () => {
  it('renders a details block closed by default, with its summary and Markdown body', () => {
    const root = view(
      '定义。\n\n<details>\n<summary>算一遍：面值 1000 元</summary>\n\n30 ÷ 1000 = **3%**\n\n</details>\n\n结论。',
    );
    const details = root.querySelector('details')!;
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.querySelector('summary')?.textContent).toBe('算一遍：面值 1000 元');
    expect(details.querySelector('strong')?.textContent).toBe('3%');
    expect(root.textContent).toContain('定义。');
    expect(root.textContent).toContain('结论。');
    expect(root.textContent).not.toContain('<details');
  });

  it('opens a details block that carries the open attribute', () => {
    const root = view('<details open>\n<summary>结论依据</summary>\n\n正文\n\n</details>');
    expect(root.querySelector('details')?.hasAttribute('open')).toBe(true);
  });

  it('reads a block written on one line and nested blocks', () => {
    const root = view('<details><summary>外层</summary>里面一行</details>');
    expect(root.querySelector('details > summary')?.textContent).toBe('外层');
    expect(root.querySelector('details')?.textContent).toContain('里面一行');

    const nested = view(
      '<details>\n<summary>外层</summary>\n\n正文\n\n<details>\n<summary>内层</summary>\n\n细节\n\n</details>\n\n</details>',
    );
    expect(nested.querySelectorAll('details')).toHaveLength(2);
    expect(nested.querySelector('details details summary')?.textContent).toBe('内层');
  });

  it('keeps a block whose closing tag was cut off', () => {
    const root = view('<details>\n<summary>被截断</summary>\n\n正文还在');
    expect(root.querySelector('details')?.textContent).toContain('正文还在');
  });

  it('shows a long expandable quotation clamped, with a toggle that expands it', () => {
    const lines = ['一', '二', '三', '四', '五', '六'].map((n) => `第${n}行`).join('<br>');
    const root = view(`<blockquote expandable>${lines}<cite>《报》</cite></blockquote>`);
    const quote = root.querySelector('[data-course-expandable-quote] blockquote') as HTMLElement;
    expect(quote.textContent).toContain('第六行');
    expect(quote.textContent).toContain('— 《报》');
    expect(quote.style.webkitLineClamp || quote.style.getPropertyValue('-webkit-line-clamp')).toBe('4');
    const toggle = root.querySelector('button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(quote.style.webkitLineClamp || quote.style.getPropertyValue('-webkit-line-clamp')).toBe('');
  });

  it('shows a short expandable quotation as a plain quotation without a toggle', () => {
    const root = view('<blockquote expandable>只有一行</blockquote>');
    expect(root.querySelector('blockquote')?.textContent).toBe('只有一行');
    expect(root.querySelector('button')).toBeNull();
  });

  it('leaves ordinary Markdown and code samples alone', () => {
    const root = view('普通**文字**\n\n```html\n<details><summary>s</summary>b</details>\n```');
    expect(root.querySelector('details')).toBeNull();
    expect(root.querySelector('pre')?.textContent).toContain('<details>');
  });
});
