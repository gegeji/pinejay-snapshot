import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Checkbox, Radio, RadioGroup, Switch } from './Choice';

describe('Checkbox', () => {
  it('toggles and reports the new value', async () => {
    const onChange = vi.fn();
    render(<Checkbox onCheckedChange={onChange}>只看未处理</Checkbox>);
    await userEvent.setup().click(screen.getByRole('checkbox', { name: '只看未处理' }));
    expect(onChange).toHaveBeenCalledWith(true, expect.anything());
  });

  it('draws the selected state in the accent text colour with a check', () => {
    render(<Checkbox defaultChecked>选中</Checkbox>);
    const box = screen.getByRole('checkbox', { name: '选中' });
    expect(box).toHaveAttribute('aria-checked', 'true');
    expect(box.className).toContain('data-[checked]:bg-accent-text');
    expect(box.querySelector('svg.lucide-check')).not.toBeNull();
  });

  it('uses disabled colours, not opacity, and refuses clicks', async () => {
    const onChange = vi.fn();
    render(
      <Checkbox disabled onCheckedChange={onChange}>
        禁用
      </Checkbox>,
    );
    const box = screen.getByRole('checkbox', { name: '禁用' });
    expect(box.className).toContain('data-[disabled]:bg-inset');
    expect(box.className).not.toMatch(/opacity/);
    await userEvent.setup().click(box);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Radio', () => {
  it('selects one option of the group', async () => {
    const onChange = vi.fn();
    render(
      <RadioGroup value="keep" onValueChange={onChange} aria-label="改写">
        <Radio value="keep">保留原句</Radio>
        <Radio value="suggest">改写为建议</Radio>
      </RadioGroup>,
    );
    expect(screen.getByRole('radio', { name: '保留原句' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.setup().click(screen.getByRole('radio', { name: '改写为建议' }));
    expect(onChange).toHaveBeenCalledWith('suggest');
  });

  it('draws the dot with an inset ring in the accent text colour', () => {
    render(
      <RadioGroup value="a" onValueChange={() => undefined}>
        <Radio value="a">甲</Radio>
      </RadioGroup>,
    );
    expect(screen.getByRole('radio', { name: '甲' }).className).toContain(
      'data-[checked]:shadow-[inset_0_0_0_5px_var(--accent-text)]',
    );
  });
});

describe('Switch', () => {
  it('flips on click and carries the 32 by 18 track', async () => {
    const onChange = vi.fn();
    render(<Switch onCheckedChange={onChange}>写前审批</Switch>);
    const toggle = screen.getByRole('switch', { name: '写前审批' });
    expect(toggle).toHaveClass('h-[18px]', 'w-[32px]');
    expect(toggle.className).toContain('data-[checked]:bg-accent-text');
    await userEvent.setup().click(toggle);
    expect(onChange).toHaveBeenCalledWith(true, expect.anything());
  });

  it('greys a disabled switch and ignores clicks', async () => {
    const onChange = vi.fn();
    render(
      <Switch disabled onCheckedChange={onChange}>
        禁用
      </Switch>,
    );
    const toggle = screen.getByRole('switch', { name: '禁用' });
    expect(toggle.className).toContain('data-[disabled]:bg-border');
    await userEvent.setup().click(toggle);
    expect(onChange).not.toHaveBeenCalled();
  });
});
