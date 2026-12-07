import { describe, expect, it } from 'vitest';

import { hostShutdownExitCode } from './shutdown-exit.js';

describe('Host shutdown exit policy', () => {
  it('keeps an authenticated operator stop successful when internal cleanup reports an error', () => {
    expect(hostShutdownExitCode(false, true)).toBe(0);
  });

  it('still exposes an unclean signal shutdown to crash-only supervision', () => {
    expect(hostShutdownExitCode(false, false)).toBe(1);
    expect(hostShutdownExitCode(true, false)).toBe(0);
  });
});
