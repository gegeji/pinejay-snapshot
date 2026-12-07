import { describe, expect, it } from 'bun:test';

import { resolveClaudeCodeExecutable } from './claude-executable.js';

describe('resolveClaudeCodeExecutable', () => {
  it('uses an explicit override first', () => {
    const path = resolveClaudeCodeExecutable({ NANOCLAW_CLAUDE_CODE_EXECUTABLE: '/custom/claude' }, () => false);

    expect(path).toBe('/custom/claude');
  });

  it('supports the pnpm 10 global bin layout', () => {
    const path = resolveClaudeCodeExecutable({}, (file) => file === '/pnpm/bin/claude');

    expect(path).toBe('/pnpm/bin/claude');
  });

  it('falls back to the pnpm 9 global bin layout used by existing images', () => {
    const path = resolveClaudeCodeExecutable({}, (file) => file === '/pnpm/claude');

    expect(path).toBe('/pnpm/claude');
  });
});
