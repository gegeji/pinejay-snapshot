import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _clearToolRegistryForTests, dispatchToolCall, listSelectedTools, registerModuleTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function tool(name: string): McpToolDefinition {
  return {
    tool: { name, description: name, inputSchema: { type: 'object', properties: {} } },
    handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  } as McpToolDefinition;
}

beforeEach(() => {
  _clearToolRegistryForTests();
});

afterEach(() => {
  _clearToolRegistryForTests();
  delete process.env.NANOCLAW_DISABLED_EXTENSIONS;
  delete process.env.NANOCLAW_MCP_TOOL_ALLOW;
});

describe('MCP tools of disabled Host extensions', () => {
  it('leaves out the tools of a disabled extension but keeps their names known', async () => {
    process.env.NANOCLAW_DISABLED_EXTENSIONS = 'wiki,tts';
    registerModuleTools('core', null, [tool('send_message')]);
    registerModuleTools('wiki', 'wiki', [tool('wiki_status')]);
    registerModuleTools('voice', 'tts', [tool('send_voice_message')]);
    expect(listSelectedTools().map((entry) => entry.name)).toEqual(['send_message']);

    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['send_message', 'wiki_status']);
    expect(listSelectedTools().map((entry) => entry.name)).toEqual(['send_message']);
    const result = await dispatchToolCall('wiki_status', {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Tool is not enabled for this agent: wiki_status');
  });

  it('keeps the tools of the container itself whatever is disabled', () => {
    process.env.NANOCLAW_DISABLED_EXTENSIONS = 'core,wiki';
    registerModuleTools('core', null, [tool('send_message')]);
    registerModuleTools('wiki', 'wiki', [tool('wiki_status')]);
    expect(listSelectedTools().map((entry) => entry.name)).toEqual(['send_message']);
  });

  it('registers every module when nothing is disabled', () => {
    registerModuleTools('core', null, [tool('send_message')]);
    registerModuleTools('wiki', 'wiki', [tool('wiki_status')]);
    expect(listSelectedTools().map((entry) => entry.name)).toEqual(['send_message', 'wiki_status']);
  });
});
