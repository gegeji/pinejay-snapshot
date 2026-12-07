import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';

import { agentDefs } from '../agent-defs/index.js';

describe('ClaudeProvider agent-defs wiring', () => {
  const src = readFileSync(new URL('./claude.ts', import.meta.url), 'utf8');

  test('imports agentDefs from the registry barrel', () => {
    expect(src).toMatch(/import\s*\{\s*agentDefs\s*\}\s*from\s*['"]\.\.\/agent-defs\/index\.js['"]/);
  });

  test('passes agentDefs normally but removes subagents from the review and mcp-only profiles', () => {
    expect(src).toMatch(/const bare = profile !== 'normal';/);
    expect(src).toMatch(/agents:\s*bare\s*\?\s*\{\}\s*:\s*agentDefs/);
  });

  test('uses the SDK availability boundary to disable every builtin outside the normal profile', () => {
    expect(src).toMatch(/\.\.\.claudeToolOptions\(profile,/);
  });

  test('agent-defs registry is a non-empty object whose values look like AgentDefinitions', () => {
    expect(typeof agentDefs).toBe('object');
    expect(agentDefs).not.toBeNull();
    const keys = Object.keys(agentDefs);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const def = agentDefs[key]!;
      expect(typeof def.description).toBe('string');
      expect(typeof def.prompt).toBe('string');
    }
  });
});
