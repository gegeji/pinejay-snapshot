import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { ChatMessageContent } from './ChatMessageContent';

describe('ChatMessageContent', () => {
  it('replaces a [[widget:<id>]] marker with a same-origin viewer iframe, keeping surrounding text', () => {
    render(<ChatMessageContent content={'五月时间线如下：\n[[widget:widget_ab12]]\n需要展开吗？'} />);
    const frame = screen.getByTitle('互动内容 widget_ab12');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame).toHaveAttribute('src', '/widget/widget_ab12');
    expect(screen.getByText(/五月时间线如下/)).toBeInTheDocument();
    expect(screen.getByText(/需要展开吗/)).toBeInTheDocument();
  });

  it('renders plain text unchanged when there is no marker', () => {
    render(<ChatMessageContent content="张三是你的同事。" />);
    expect(screen.getByText('张三是你的同事。')).toBeInTheDocument();
    expect(screen.queryByTitle(/^widget-/)).toBeNull();
  });
});
