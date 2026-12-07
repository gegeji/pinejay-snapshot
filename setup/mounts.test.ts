import { describe, it, expect } from 'vitest';

import { parseArgs } from './mounts.js';

describe('parseArgs', () => {
  it('defaults to no flags set', () => {
    expect(parseArgs([])).toEqual({ empty: false, json: '', force: false });
  });

  it('recognizes --empty and --force independently of each other', () => {
    expect(parseArgs(['--empty'])).toEqual({ empty: true, json: '', force: false });
    expect(parseArgs(['--force'])).toEqual({ empty: false, json: '', force: true });
    expect(parseArgs(['--empty', '--force'])).toEqual({ empty: true, json: '', force: true });
  });

  it('captures the --json value and advances past it', () => {
    const result = parseArgs(['--json', '{"allowedRoots":[]}', '--force']);
    expect(result).toEqual({ empty: false, json: '{"allowedRoots":[]}', force: true });
  });

  it('ignores a trailing --json with no value rather than consuming the next flag', () => {
    const result = parseArgs(['--force', '--json']);
    expect(result).toEqual({ empty: false, json: '', force: true });
  });

  it('does not let a --json value that looks like a flag get treated as one', () => {
    const result = parseArgs(['--json', '--empty']);
    expect(result).toEqual({ empty: false, json: '--empty', force: false });
  });
});
