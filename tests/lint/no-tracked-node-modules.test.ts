import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('repository dependency directories', () => {
  it('never tracks a node_modules path', () => {
    const trackedPaths = execFileSync('git', ['ls-files', '-z'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean);

    expect(trackedPaths.filter((file) => file.split('/').includes('node_modules'))).toEqual([]);
  });
});
