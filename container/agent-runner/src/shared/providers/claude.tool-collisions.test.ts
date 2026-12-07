import { describe, it, expect } from 'bun:test';

import { SDK_DISALLOWED_TOOLS, TOOL_ALLOWLIST } from './claude.js';

const COLLIDES_WITH_NANOCLAW_MCP: Array<[builtin: string, mcpEquivalent: string]> = [
  ['SendMessage', 'mcp__nanoclaw__send_message'],
  ['AskUserQuestion', 'mcp__nanoclaw__ask_user_question'],
];

describe('built-in tools that collide with NanoClaw MCP tools', () => {
  for (const [builtin, mcpEquivalent] of COLLIDES_WITH_NANOCLAW_MCP) {
    it(`${builtin} is disallowed in favour of ${mcpEquivalent}`, () => {
      expect(SDK_DISALLOWED_TOOLS).toContain(builtin);
      expect(TOOL_ALLOWLIST).not.toContain(builtin);
    });
  }

  it('no tool is both allowlisted and disallowed', () => {
    const overlap = TOOL_ALLOWLIST.filter((t) => SDK_DISALLOWED_TOOLS.includes(t));
    expect(overlap).toEqual([]);
  });
});
