import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ActionMenu, ActionMenuItem, ActionMenuSeparator, SelectMenu } from './Menu';
import { Tooltip } from './Tooltip';

describe('ActionMenu', () => {
  it('opens from its trigger and runs an item', async () => {
    const onCopy = vi.fn();
    render(
      <ActionMenu trigger={<button type="button">更多</button>}>
        <ActionMenuItem onClick={onCopy}>复制编号</ActionMenuItem>
        <ActionMenuSeparator />
        <ActionMenuItem danger>删除</ActionMenuItem>
      </ActionMenu>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '更多' }));
    const menu = await screen.findByRole('menu');
    expect(menu.className).toContain('rounded-md');
    expect(menu.className).toContain('var(--menu-shadow)');
    expect(screen.getByRole('menuitem', { name: '删除' })).toHaveClass('text-danger-text');
    await user.click(screen.getByRole('menuitem', { name: '复制编号' }));
    expect(onCopy).toHaveBeenCalledOnce();
  });

  it('greys an unavailable item', async () => {
    render(
      <ActionMenu trigger={<button type="button">更多</button>}>
        <ActionMenuItem disabled>邮件（未接入）</ActionMenuItem>
      </ActionMenu>,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '更多' }));
    expect((await screen.findByRole('menuitem')).className).toContain('data-[disabled]:text-text-disabled');
  });
});

describe('SelectMenu', () => {
  const options = [
    { value: 'all', label: '全部' },
    { value: 'tg', label: 'Telegram' },
    { value: 'mail', label: '邮件（未接入）', disabled: true },
  ];

  it('shows the label with the current value and changes it from the menu', async () => {
    const onChange = vi.fn();
    render(<SelectMenu label="渠道" value="all" options={options} onChange={onChange} />);
    const trigger = screen.getByRole('button', { name: '渠道' });
    expect(trigger).toHaveTextContent('渠道');
    expect(trigger).toHaveTextContent('全部');
    const user = userEvent.setup();
    await user.click(trigger);
    expect(await screen.findByRole('menuitemradio', { name: 'Telegram' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitemradio', { name: 'Telegram' }));
    expect(onChange).toHaveBeenCalledWith('tg');
  });

  it('marks the current item with the weak current ground and a check', async () => {
    render(<SelectMenu label="渠道" value="tg" options={options} onChange={() => undefined} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '渠道' }));
    const current = await screen.findByRole('menuitemradio', { name: 'Telegram' });
    expect(current).toHaveAttribute('aria-checked', 'true');
    expect(current.className).toContain('data-[checked]:bg-nav-current');
    expect(current.className).toContain('data-[checked]:text-accent-text');
    expect(current.querySelector('svg.lucide-check')).not.toBeNull();
  });

  it('is disabled as a whole', () => {
    render(<SelectMenu label="渠道" value="all" options={options} onChange={() => undefined} disabled />);
    expect(screen.getByRole('button', { name: '渠道' })).toBeDisabled();
  });
});

describe('Tooltip', () => {
  it('shows supplementary text on hover in the dark ground', async () => {
    render(
      <Tooltip content="2026-10-30 14:41:07" delay={0}>
        <span>3 分钟前</span>
      </Tooltip>,
    );
    await userEvent.setup().hover(screen.getByText('3 分钟前'));
    const tip = await screen.findByText('2026-10-30 14:41:07');
    expect(tip).toHaveClass('bg-text', 'text-canvas', 'rounded-xs');
  });
});
