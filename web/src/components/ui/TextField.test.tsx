import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SearchField, TextArea, TextField } from './TextField';
import { FormField } from './FormField';

describe('TextField family', () => {
  it('is a 32px, 8px-radius field whose edge is an inset line', () => {
    render(<TextField aria-label="触发词" defaultValue="@pinejay" />);
    const wrapper = screen.getByLabelText('触发词').parentElement!;
    expect(wrapper).toHaveClass('h-[32px]', 'rounded-sm');
    expect(wrapper.className).toContain('shadow-[inset_0_0_0_1px_var(--border-strong)]');
    expect(wrapper.className).toContain('focus-within:shadow-[inset_0_0_0_2px_var(--accent)]');
  });

  it('marks an invalid field for the red edge and for assistive technology', () => {
    render(<TextField aria-label="路径" invalid />);
    const input = screen.getByLabelText('路径');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.parentElement!.className).toContain(
      'has-[[aria-invalid=true]]:shadow-[inset_0_0_0_2px_var(--danger)]',
    );
  });

  it('swaps a disabled field to the sidebar ground without fading it', () => {
    render(<TextField aria-label="日期" disabled />);
    const input = screen.getByLabelText('日期');
    expect(input).toBeDisabled();
    expect(input.parentElement!.className).toContain('has-[:disabled]:bg-inset');
    expect(input.className).toContain('disabled:text-text-disabled');
    expect(input.className).not.toMatch(/opacity/);
  });

  it('types into the field', async () => {
    render(<TextField aria-label="名" />);
    await userEvent.setup().type(screen.getByLabelText('名'), 'abc');
    expect(screen.getByLabelText('名')).toHaveValue('abc');
  });

  it('puts a magnifier before the search placeholder', () => {
    const { container } = render(<SearchField aria-label="搜索" placeholder="搜索实体" />);
    expect(container.querySelector('svg.lucide-search')).not.toBeNull();
    expect(screen.getByPlaceholderText('搜索实体')).toHaveAttribute('type', 'search');
  });

  it('gives a textarea at least three rows of 13px text on 20px lines, resizable vertically', () => {
    render(<TextArea aria-label="理由" />);
    const area = screen.getByLabelText('理由');
    expect(area).toHaveAttribute('rows', '3');
    expect(area).toHaveClass('text-row', 'leading-[20px]', 'min-h-[60px]', 'resize-y');
    const wrapper = area.parentElement!;
    expect(wrapper).toHaveClass('bg-surface', 'rounded-sm');
    expect(wrapper.className).toContain('shadow-[inset_0_0_0_1px_var(--border-strong)]');
    expect(wrapper.className).toContain('focus-within:shadow-[inset_0_0_0_2px_var(--accent)]');
  });

  it('marks an invalid or disabled textarea for the red edge and the disabled ground', () => {
    render(
      <>
        <TextArea aria-label="坏" invalid />
        <TextArea aria-label="停" disabled />
      </>,
    );
    expect(screen.getByLabelText('坏')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('停')).toBeDisabled();
    expect(screen.getByLabelText('停').parentElement!.className).toContain('has-[:disabled]:bg-inset');
  });
});

describe('FormField', () => {
  it('puts the label in a 112px column and the hint under the control', () => {
    render(
      <FormField label="触发词" htmlFor="t" hint="群里有人提到这个词时才回复">
        <TextField id="t" />
      </FormField>,
    );
    expect(screen.getByText('触发词')).toHaveClass('sm:w-[112px]');
    expect(screen.getByText('群里有人提到这个词时才回复')).toHaveClass('text-text-muted');
    expect(screen.getByLabelText('触发词')).toBeInTheDocument();
  });

  it('replaces the hint with the error reason', () => {
    render(
      <FormField label="额外挂载" hint="提示" error="路径不在允许挂载的目录里">
        <TextField aria-label="挂载" invalid />
      </FormField>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('路径不在允许挂载的目录里');
    expect(screen.getByRole('alert')).toHaveClass('text-danger-text');
    expect(screen.queryByText('提示')).toBeNull();
  });
});
