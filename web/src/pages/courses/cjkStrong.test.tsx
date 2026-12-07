import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MarkdownText } from '../../components/ui/MarkdownText';
import { remarkCjkStrong } from './cjkStrong';

function html(text: string) {
  const { container } = render(<MarkdownText remarkPlugins={[remarkCjkStrong]}>{text}</MarkdownText>);
  return container.querySelector('.handbook-prose')!;
}

describe('remarkCjkStrong', () => {
  it('bolds a pair whose closing marker follows CJK punctuation and precedes text', () => {
    const root = html('一句话：**稳定的布局……的对象。**两边的数据');
    expect(root.querySelector('strong')?.textContent).toBe('稳定的布局……的对象。');
    expect(root.textContent).not.toContain('*');
  });

  it('bolds a pair whose opening marker precedes CJK punctuation', () => {
    const root = html('他说**“放大”**之后');
    expect(root.querySelector('strong')?.textContent).toBe('“放大”');
    expect(root.textContent).not.toContain('*');
  });

  it('leaves code spans and code blocks as written', () => {
    const root = html('代码 `**甲。**乙` 之后\n\n```\n**甲。**乙\n```');
    expect(root.querySelector('strong')).toBeNull();
    expect(root.textContent).toContain('**甲。**乙');
  });

  it('keeps ordinary bold and non-CJK asterisks unchanged', () => {
    const root = html('这是**普通加粗**文字，3 ** 4 ** 5 不变');
    expect(root.querySelector('strong')?.textContent).toBe('普通加粗');
    expect(root.textContent).toContain('3 ** 4 ** 5');
  });

  it('bolds a pair inside curly quotes next to Latin text', () => {
    const root = html('see **“quoted”**ok and **‘one’**two');
    expect([...root.querySelectorAll('strong')].map((node) => node.textContent)).toEqual(['“quoted”', '‘one’']);
    expect(root.textContent).not.toContain('*');
  });
});
