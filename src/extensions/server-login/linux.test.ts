import { describe, expect, it } from 'vitest';
import { extendUnitArgs } from './linux.js';

describe('login unit time limit', () => {
  it('sets the runtime limit from the unit start with a margin behind the new expiry', () => {
    const start = 1_000_000;
    expect(extendUnitArgs('nanoclaw-login-abc', start, start + 60 * 60_000)).toEqual([
      '--user',
      'set-property',
      '--runtime',
      'nanoclaw-login-abc.service',
      'RuntimeMaxSec=3660',
    ]);
    expect(extendUnitArgs('u', start, start + 1500).at(-1)).toBe('RuntimeMaxSec=62');
  });
});
