import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';

describe('production bundles exclude test routes', () => {
  it('__test route paths only appear in test-routes.* or server.* files in dist/', () => {
    if (!existsSync('dist')) return;
    const out = execSync('grep -rl "/__test/" dist/ || true', { encoding: 'utf8' });
    const files = out.split('\n').filter(Boolean);
    const ALLOWED = /(^|\/)(test-routes|server)\.(js|d\.ts|js\.map)$/;
    const offenders = files.filter((f) => !ALLOWED.test(f));
    expect(offenders, `__test/ leaked outside the allowlist:\n${offenders.join('\n')}`).toEqual([]);
  }, 30_000);
});
