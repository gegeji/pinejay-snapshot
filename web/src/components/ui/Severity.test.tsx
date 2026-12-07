import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Bug } from 'lucide-react';
import { Severity } from './Severity';

describe('Severity three-channel rendering', () => {
  it('renders label visibly and severity in sr-only span', () => {
    render(<Severity level="error" label="Boom" />);
    expect(screen.getByText('Boom')).toBeInTheDocument();
    expect(screen.getByText('severity: error')).toHaveClass('sr-only');
  });

  it.each(['info', 'warn', 'error', 'critical'] as const)('sets data-severity="%s"', (level) => {
    render(<Severity level={level} label="x" />);
    expect(screen.getByText('x').parentElement).toHaveAttribute('data-severity', level);
  });

  it('renders editorial text appearance without the legacy bordered chip', () => {
    render(<Severity level="warn" label="投递 · 重试" appearance="text" />);
    const root = screen.getByRole('status');
    expect(root).not.toHaveClass('border');
    expect(root).toHaveClass('text-text');
  });

  it('puts only critical on a soft red ground with a heavier label', () => {
    render(
      <>
        <Severity level="critical" label="严重" />
        <Severity level="error" label="错误" />
      </>,
    );
    expect(screen.getByRole('alert')).toHaveClass('bg-danger-soft');
    expect(screen.getByText('严重')).toHaveClass('font-semibold');
    expect(screen.getByText('错误').parentElement).not.toHaveClass('bg-danger-soft');
  });

  it('uses role="status" for non-critical and "alert" for critical', () => {
    render(<Severity level="warn" label="warn" />);
    expect(screen.getByRole('status')).toBeInTheDocument();

    render(<Severity level="critical" label="crit" />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('sets aria-live=polite by default for non-critical, assertive for critical', () => {
    render(<Severity level="info" label="info" />);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');

    render(<Severity level="critical" label="crit2" />);
    expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'assertive');
  });

  it('respects an explicit live-region override', () => {
    render(<Severity level="error" label="muted" live="off" />);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'off');
  });

  it('renders override icon when provided', () => {
    const { container } = render(<Severity level="info" label="bug" icon={Bug} />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
  });

  it('applies size variants without adding badge padding', () => {
    const sm = render(<Severity level="info" label="s" size="sm" />);
    const md = render(<Severity level="info" label="m" size="md" />);
    expect(sm.container.firstChild).toHaveClass('text-meta');
    expect(md.container.firstChild).toHaveClass('text-row');
    expect(sm.container.firstChild).not.toHaveClass('rounded-sm');
  });
});
