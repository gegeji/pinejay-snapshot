import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';

import { buildMcpAllowedTools, claudeToolOptions, mcpAllowPatternsForServer, TOOL_ALLOWLIST } from './claude.js';
import type { McpServerConfig } from './types.js';

const NMEM_READ_TOOLS = ['memory_search', 'read_working_memory', 'list_crystals'];

function httpServer(url: string): McpServerConfig {
  return { type: 'streamableHttp', url };
}

describe('mcpAllowPatternsForServer', () => {
  test('defaults to the whole-server wildcard when no tool list is given, and to nothing for an empty list', () => {
    expect(mcpAllowPatternsForServer('nowledge-mem')).toEqual(['mcp__nowledge-mem__*']);
    expect(mcpAllowPatternsForServer('nowledge-mem', [])).toEqual([]);
  });

  test('narrows to named tools and drops the wildcard when a tool list is given', () => {
    const patterns = mcpAllowPatternsForServer('nowledge-mem', [...NMEM_READ_TOOLS, 'memory_add', 'memory_update']);
    expect(patterns).toContain('mcp__nowledge-mem__memory_add');
    expect(patterns).toContain('mcp__nowledge-mem__memory_update');
    expect(patterns).not.toContain('mcp__nowledge-mem__*');
    expect(patterns).not.toContain('mcp__nowledge-mem__memory_delete');
  });

  test('sanitizes the server name the same way the SDK does when forming the prefix', () => {
    expect(mcpAllowPatternsForServer('some.server', ['do_thing'])).toEqual(['mcp__some_server__do_thing']);
  });
});

describe('buildMcpAllowedTools (the list ClaudeProvider.query feeds the SDK)', () => {
  const servers: Record<string, McpServerConfig> = {
    'nowledge-mem': httpServer('http://nmem/mcp/'),
    other: httpServer('http://other/mcp/'),
  };

  test('write-enabled: nowledge-mem exposes read + add/update named tools, never the wildcard or delete', () => {
    const allowed = buildMcpAllowedTools(servers, {
      'nowledge-mem': [...NMEM_READ_TOOLS, 'memory_add', 'memory_update'],
    });

    expect(allowed).toContain('mcp__nowledge-mem__memory_add');
    expect(allowed).toContain('mcp__nowledge-mem__memory_update');
    expect(allowed).toContain('mcp__nowledge-mem__memory_search');
    expect(allowed).not.toContain('mcp__nowledge-mem__*');
    expect(allowed).not.toContain('mcp__nowledge-mem__memory_delete');
    expect(allowed).toContain('mcp__other__*');
  });

  test('read-only: nowledge-mem exposes only the read tools, no add/update/delete', () => {
    const allowed = buildMcpAllowedTools(servers, { 'nowledge-mem': [...NMEM_READ_TOOLS] });

    expect(allowed).toContain('mcp__nowledge-mem__memory_search');
    expect(allowed).not.toContain('mcp__nowledge-mem__memory_add');
    expect(allowed).not.toContain('mcp__nowledge-mem__memory_update');
    expect(allowed).not.toContain('mcp__nowledge-mem__memory_delete');
    expect(allowed).not.toContain('mcp__nowledge-mem__*');
  });

  test('no narrowing map ⇒ every server keeps its wildcard (unchanged legacy behavior)', () => {
    const allowed = buildMcpAllowedTools(servers);
    expect(allowed).toEqual(['mcp__nowledge-mem__*', 'mcp__other__*']);
  });
});

describe('ClaudeProvider.query wires the narrowing builder', () => {
  const src = readFileSync(new URL('./claude.ts', import.meta.url), 'utf8');

  test('allowedTools and mcpServers come from claudeToolOptions(profile, this.mcpServers, this.mcpServerToolAllow)', () => {
    expect(src).toMatch(/claudeToolOptions\(profile,\s*this\.mcpServers,\s*this\.mcpServerToolAllow\)/);
    expect(src).toMatch(/buildMcpAllowedTools\(mcpServers,\s*mcpServerToolAllow\)/);
    expect(src).toMatch(/claudeMcpServers\(mcpServers,\s*mcpServerToolAllow\)/);
  });

  test('the constructor stores options.mcpServerToolAllow', () => {
    expect(src).toMatch(/this\.mcpServerToolAllow\s*=\s*options\.mcpServerToolAllow\s*\?\?\s*\{\}/);
  });

  test('the system prompt append opts out of SDK prompt recording', () => {
    expect(src).toMatch(/preset: 'claude_code' as const, append: instructions, snapshot: false/);
  });
});

describe('claudeToolOptions (which tools a turn may see)', () => {
  const nanoclaw: McpServerConfig = { command: 'bun', args: ['run', 'mcp-tools/index.ts'] };

  test('mcp-only keeps the MCP servers and removes every built-in, web and skill tool', () => {
    const options = claudeToolOptions('mcp-only', { nanoclaw }, undefined);
    expect(options.tools).toEqual([]);
    expect(options.allowedTools).toEqual(['mcp__nanoclaw__*']);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(['nanoclaw']);
    for (const builtin of [
      'Bash',
      'Read',
      'Write',
      'Edit',
      'WebFetch',
      'WebSearch',
      'Skill',
      'Task',
      ...TOOL_ALLOWLIST,
    ])
      expect(options.disallowedTools).toContain(builtin);
  });

  test('review has no tool at all, and the normal profile keeps the built-ins', () => {
    expect(claudeToolOptions('review', { nanoclaw }, undefined)).toMatchObject({
      tools: [],
      allowedTools: [],
      mcpServers: {},
    });
    const normal = claudeToolOptions('normal', { nanoclaw }, undefined);
    expect(normal.tools).toBeUndefined();
    expect(normal.allowedTools).toEqual([...TOOL_ALLOWLIST, 'mcp__nanoclaw__*']);
  });
});
