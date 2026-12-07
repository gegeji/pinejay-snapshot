import { describe, it, expect } from 'vitest';

import { formatTransportError } from './transport-errors.js';

describe('formatTransportError', () => {
  it('routes ENOENT recovery through the canonical lifecycle scripts', () => {
    const out = formatTransportError(new Error('connect ENOENT /tmp/nanoclaw.sock'));

    expect(out).toContain('bash stop.sh && bash start.sh');
    expect(out).not.toContain('launchctl');
    expect(out).not.toContain('systemctl');
  });

  it('renders the same on ECONNREFUSED', () => {
    const out = formatTransportError(new Error('connect ECONNREFUSED'));
    expect(out).toContain('bash stop.sh && bash start.sh');
  });

  it('points operators at bash start.sh, not the foreground `pnpm run dev`', () => {
    const out = formatTransportError(new Error('connect ENOENT /tmp/nanoclaw.sock'));
    expect(out).toContain('bash start.sh');
    expect(out).not.toContain('pnpm run dev');
  });

  it('falls back to a generic transport error for other failures', () => {
    const out = formatTransportError(new Error('some unrelated failure'));
    expect(out).toBe('ncl: transport error: some unrelated failure\n');
    expect(out).not.toContain('launchctl');
    expect(out).not.toContain('systemctl');
  });
});
