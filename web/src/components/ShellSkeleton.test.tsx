import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '../i18n';
import { ContentSkeleton, ShellSkeleton } from './ShellSkeleton';

describe('ShellSkeleton', () => {
  it('draws the six tab bar entries with their labels and hides the whole shell from assistive technology', () => {
    render(<ShellSkeleton />);
    const shell = screen.getByTestId('shell-skeleton');
    for (const label of ['总览', '运维', '智能体', '编年史', '服务器登录', '更多']) {
      expect(shell).toHaveTextContent(label);
    }
    expect(shell.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
    expect(shell.querySelector('[role="main"]')).toBeNull();
  });

  it('keeps the rail to five icons and carries no loading sentence', () => {
    render(<ShellSkeleton />);
    const rail = screen.getByTestId('shell-skeleton').firstElementChild;
    expect(rail?.querySelectorAll('svg')).toHaveLength(5);
    expect(screen.queryByText('加载中')).toBeNull();
  });

  it('renders the content placeholder without any navigation', () => {
    const { container } = render(<ContentSkeleton />);
    expect(container.querySelectorAll('svg')).toHaveLength(0);
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
  });
});
