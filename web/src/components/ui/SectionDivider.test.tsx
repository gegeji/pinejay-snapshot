import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SectionDivider } from './SectionDivider';

describe('SectionDivider', () => {
  it('default tone is a quiet faint label', () => {
    render(<SectionDivider>即将执行 · 按最近优先</SectionDivider>);
    const label = screen.getByText('即将执行 · 按最近优先');
    expect(label.parentElement).toHaveClass('text-text-muted');
  });

  it('alarm tone announces with the error channel', () => {
    render(<SectionDivider tone="alarm">需要处理</SectionDivider>);
    const label = screen.getByText('需要处理');
    expect(label.parentElement).toHaveClass('text-danger-text');
  });
});
