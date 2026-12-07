import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { HeartbeatDot, heartbeatState } from './HeartbeatDot';

describe('heartbeatState thresholds', () => {
  it('null age → missing', () => {
    expect(heartbeatState(null)).toBe('missing');
  });

  it('< 60s → live', () => {
    expect(heartbeatState(0)).toBe('live');
    expect(heartbeatState(59_000)).toBe('live');
  });

  it('60s boundary flips to idle', () => {
    expect(heartbeatState(60_000)).toBe('idle');
  });

  it('60s..5min → idle', () => {
    expect(heartbeatState(299_999)).toBe('idle');
  });

  it('5min boundary flips to stale', () => {
    expect(heartbeatState(300_000)).toBe('stale');
    expect(heartbeatState(60 * 60 * 1000)).toBe('stale');
  });
});

describe('HeartbeatDot rendering', () => {
  it('exposes role=img + data-heartbeat-state + aria-label', () => {
    render(<HeartbeatDot ageMs={42_000} />);
    const dot = screen.getByRole('img');
    expect(dot).toHaveAttribute('data-heartbeat-state', 'live');
    expect(dot).toHaveAttribute('aria-label', expect.stringContaining('心跳正常'));
    expect(dot).toHaveAttribute('aria-label', expect.stringContaining('42 秒前'));
  });

  it('null age → missing state with "never" age caption', () => {
    render(<HeartbeatDot ageMs={null} />);
    const dot = screen.getByRole('img');
    expect(dot).toHaveAttribute('data-heartbeat-state', 'missing');
    expect(dot).toHaveAttribute('aria-label', '心跳缺失（从未记录）');
  });

  it('stale state carries the error-token background', () => {
    render(<HeartbeatDot ageMs={6 * 60_000} />);
    const dot = screen.getByRole('img');
    expect(dot).toHaveClass('bg-danger');
  });
});
