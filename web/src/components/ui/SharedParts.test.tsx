import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { BackLink } from './BackLink';
import { ConfirmHint } from './ConfirmHint';
import { Drawer } from './Drawer';
import { InlineAction } from './InlineAction';

describe('BackLink', () => {
  it('shows a chevron icon and only the list name', () => {
    render(
      <MemoryRouter>
        <BackLink to="/m/chronicle/clarifications">史库核对请求</BackLink>
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: '史库核对请求' });
    expect(link).toHaveAttribute('href', '/m/chronicle/clarifications');
    expect(link.querySelector('svg.lucide-chevron-left')).not.toBeNull();
    expect(link.querySelector('svg.lucide-arrow-left')).toBeNull();
    expect(link).toHaveTextContent(/^史库核对请求$/);
  });

  it('renders a button when it only has a handler', async () => {
    const onClick = vi.fn();
    render(<BackLink onClick={onClick}>可视化</BackLink>);
    await userEvent.click(screen.getByRole('button', { name: '可视化' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('lets a link handler keep the page from leaving', async () => {
    render(
      <MemoryRouter>
        <BackLink to="/groups/g1" onClick={(event) => event.preventDefault()}>
          Demo
        </BackLink>
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole('link', { name: 'Demo' }));
    expect(screen.getByRole('link', { name: 'Demo' })).toBeInTheDocument();
  });
});

describe('ConfirmHint', () => {
  it('is a gray shield icon with gray text, not a capsule', () => {
    const { container } = render(<ConfirmHint>保存时需二次确认</ConfirmHint>);
    const hint = container.querySelector('[data-confirm-hint]')!;
    expect(hint).toHaveTextContent('保存时需二次确认');
    expect(hint.querySelector('svg.lucide-shield')).not.toBeNull();
    expect(hint).toHaveClass('text-text-muted');
    expect(hint.className).not.toMatch(/rounded-full|bg-/);
  });
});

describe('InlineAction', () => {
  it('is borderless text that only runs its handler', async () => {
    const onClick = vi.fn();
    render(<InlineAction onClick={onClick}>改名</InlineAction>);
    const button = screen.getByRole('button', { name: '改名' });
    expect(button.className).not.toMatch(/border|bg-(?!transparent)|danger/);
    await userEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('marks the open row action as current', () => {
    render(<InlineAction aria-current="true">修改</InlineAction>);
    expect(screen.getByRole('button', { name: '修改' })).toHaveAttribute('aria-current', 'true');
  });
});

describe('Drawer placement', () => {
  it('sits flush right at full height with rounded left corners over a scrim', () => {
    render(
      <Drawer open onClose={() => undefined} title="来源文档">
        正文
      </Drawer>,
    );
    const panel = screen.getByRole('dialog', { name: '来源文档' });
    expect(panel).toHaveClass('inset-y-0', 'right-0', 'rounded-l-[12px]');
    expect(panel.className).not.toMatch(/\bbottom-3\b|\bright-3\b|\btop-3\b|rounded-lg/);
    expect(screen.getByTestId('drawer-backdrop')).toHaveClass('bg-scrim');
  });
});
