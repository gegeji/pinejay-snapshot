import { describe, expect, it } from 'bun:test';

import '../shared/providers/index.js';
import { createProvider } from '../shared/providers/factory.js';
import { effectiveMcpServers } from '../shared/providers/mcp-tool-filter.js';
import type { McpServerConfig } from '../shared/providers/types.js';
import { buildLookbackInstructions, callableNmemTools, lookbackRoutes } from './lookback-instructions.js';

const nmemServer: Record<string, McpServerConfig> = {
  'nowledge-mem': { type: 'streamableHttp', url: 'http://nmem.invalid/mcp/' },
};
const readTools = ['memory_search', 'mem_fs', 'thread_search', 'read_context_bundle'];

function render(
  servers: Record<string, McpServerConfig>,
  allow: Record<string, string[]> | undefined,
  archivesConversations: boolean,
) {
  const mounted = effectiveMcpServers(servers, allow);
  return buildLookbackInstructions(
    lookbackRoutes(callableNmemTools(mounted.mcpServers, mounted.mcpServerToolAllow), archivesConversations),
  );
}

describe('looking-back rule', () => {
  it('points at conversation search, reading and memory search when the read tools are pinned', () => {
    const text = render(nmemServer, { 'nowledge-mem': readTools }, false);
    expect(text).toContain('`thread_search`');
    expect(text).toContain('from every topic');
    expect(text).toContain('`mem_fs` under `/threads`');
    expect(text).toContain('`memory_search`');
    expect(text).toContain('tell the user where you looked');
    expect(text).not.toContain('thread_fetch_messages');
    expect(text).not.toContain('conversations/');
  });

  it('leaves the rule out when nothing can be searched', () => {
    expect(render({}, undefined, false)).toBe('');
    expect(render(nmemServer, { 'nowledge-mem': [] }, false)).toBe('');
    expect(render(nmemServer, undefined, false)).toBe('');
  });

  it('names only the archive folder on a runtime that writes it and has no memory tools', () => {
    const text = render({}, undefined, true);
    expect(text).toContain('`conversations/`');
    expect(text).not.toContain('nowledge-mem');
    expect(text).not.toContain('thread_search');
    expect(text).not.toContain('memory_search');
  });

  it('adds the archive folder beside the memory tools on a runtime that writes it', () => {
    const text = render(nmemServer, { 'nowledge-mem': readTools }, true);
    expect(text).toContain('`thread_search`');
    expect(text).toContain('`conversations/`');
  });

  it('names only the tools the list allows', () => {
    const text = render(nmemServer, { 'nowledge-mem': ['memory_search'] }, false);
    expect(text).toContain('`memory_search`');
    expect(text).not.toContain('thread_search');
    expect(text).not.toContain('mem_fs');
    const searchOnly = render(nmemServer, { 'nowledge-mem': ['thread_search'] }, false);
    expect(searchOnly).toContain('`thread_search`');
    expect(searchOnly).not.toContain('mem_fs');
  });

  it('ties the archive folder to the runtime that writes it', () => {
    expect(createProvider('claude').archivesConversations).toBe(true);
    expect(createProvider('codex').archivesConversations ?? false).toBe(false);
  });
});
