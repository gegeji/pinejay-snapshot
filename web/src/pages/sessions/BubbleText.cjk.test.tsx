import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { BubbleText } from './BubbleText';

function bubble(text: string) {
  const { container } = render(<BubbleText text={text} sessionId="sess-test" />);
  return { root: container, bold: [...container.querySelectorAll('strong')].map((node) => node.textContent) };
}

describe('bold text next to Chinese punctuation', () => {
  it.each([
    ['接下来学习**完全竞争（perfect competition）**的核心', ['完全竞争（perfect competition）']],
    ['你区分了**“市场整体”和“一家店”**两个层次', ['“市场整体”和“一家店”']],
    ['**多收到的钱：**留下来的人多付了两元', ['多收到的钱：']],
    ['把**“参与者摸了什么”**和**“实验结果怎样”**放在了一起', ['“参与者摸了什么”', '“实验结果怎样”']],
    ['学习**完全竞争（x）**的核心，以及**“市场整体”和“一家店”**两个层次', ['完全竞争（x）', '“市场整体”和“一家店”']],
  ])('renders %s', (text, expected) => {
    const { root, bold } = bubble(text);
    expect(bold).toEqual(expected);
    expect(root.textContent).not.toContain('**');
    expect(root.textContent).not.toContain('​');
  });

  it('leaves code as written', () => {
    const { root, bold } = bubble(
      '先看 `**完全竞争（x）**的` 这段\n\n```\n**“甲”**和**“乙”**\n```\n\n然后**“丙”**的结果',
    );
    expect(root.querySelector('code')?.textContent).toBe('**完全竞争（x）**的');
    expect(root.querySelector('pre')?.textContent).toContain('**“甲”**和**“乙”**');
    expect(bold).toEqual(['“丙”']);
    expect(root.textContent).not.toContain('​');
  });

  it('keeps ordinary bold working', () => {
    expect(bubble('这是 **plain bold** 和 **中文粗体** 两处').bold).toEqual(['plain bold', '中文粗体']);
  });
});
