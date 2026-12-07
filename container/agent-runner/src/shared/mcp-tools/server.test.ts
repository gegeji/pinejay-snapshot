import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, initTestSessionDb } from '../../core/db/connection.js';
import { setCurrentTurn } from '../../core/db/current-turn.js';
import { ensurePendingDir } from '../../core/db/runtime-events-pending.js';
import { clearTestRuntimeContext, initTestRuntimeContext } from '../../core/runtime-context.js';
import { _setRuntimeEventsDirResolverForTests } from '../../core/structured-events.js';
import { _resetToolOutputTurnStateForTests } from './large-output-store.js';
import { _clearToolRegistryForTests, dispatchToolCall, listSelectedTools, registerTools } from './server.js';
import { z } from 'zod';

import { defineTool, type McpToolDefinition } from './types.js';
import { resultText } from './test-helpers.js';

let pendingDir: string;
const originalToolAllow = process.env.NANOCLAW_MCP_TOOL_ALLOW;

beforeEach(() => {
  delete process.env.NANOCLAW_MCP_TOOL_ALLOW;
  initTestSessionDb();
  pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-mcp-events-'));
  ensurePendingDir(pendingDir);
  _setRuntimeEventsDirResolverForTests(() => pendingDir);
  initTestRuntimeContext({ agentGroupId: 'ag', sessionId: 'sess', incarnationId: 'inc' });
  _clearToolRegistryForTests();
});

afterEach(() => {
  if (originalToolAllow === undefined) delete process.env.NANOCLAW_MCP_TOOL_ALLOW;
  else process.env.NANOCLAW_MCP_TOOL_ALLOW = originalToolAllow;
  _setRuntimeEventsDirResolverForTests(null);
  clearTestRuntimeContext();
  closeSessionDb();
  fs.rmSync(pendingDir, { recursive: true, force: true });
  _clearToolRegistryForTests();
});

function getEvents(): Array<{
  kind: string;
  severity: string;
  summary: string;
  taskId: string | null;
  detail: Record<string, unknown>;
}> {
  const rows = fs
    .readdirSync(pendingDir)
    .filter((name) => name.endsWith('.json'))
    .map(
      (name) =>
        JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as {
          kind: string;
          severity: string;
          summary: string;
          task_id: string | null;
          detail_json: string;
        },
    );
  return rows.map((r) => ({
    kind: r.kind,
    severity: r.severity,
    summary: r.summary,
    taskId: r.task_id,
    detail: JSON.parse(r.detail_json) as Record<string, unknown>,
  }));
}

function makeTool(name: string, handler: McpToolDefinition['handler']): McpToolDefinition {
  return {
    tool: {
      name,
      description: 'test tool',
      inputSchema: { type: 'object', properties: {} },
    },
    handler,
  };
}

describe('dispatchToolCall', () => {
  it('handler throw → isError result + structured error event', async () => {
    registerTools([
      makeTool('explode', async () => {
        throw new Error('boom');
      }),
    ]);
    const result = await dispatchToolCall('explode', { foo: 'bar' });
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(resultText(result)).toContain('Tool explode failed: boom');

    const events = getEvents();
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('agent.mcp-tool-error');
    expect(events[0].severity).toBe('error');
    expect(events[0].summary).toContain('explode');
    expect(events[0].detail.tool).toBe('explode');
    expect(events[0].detail.exceptionMessage).toBe('boom');
    expect((events[0].detail.stackTop as string).length).toBeGreaterThan(0);
    expect((events[0].detail.durationMs as number) >= 0).toBe(true);
  });

  it('redacts secret-looking args in the emit', async () => {
    registerTools([
      makeTool('explode', async () => {
        throw new Error('nope');
      }),
    ]);
    await dispatchToolCall('explode', { Authorization: 'Bearer x', input: 'visible' });
    const events = getEvents();
    const argsRedacted = events[0].detail.argsRedacted as Record<string, unknown>;
    expect(argsRedacted.Authorization).toBe('[redacted]');
    expect(argsRedacted.input).toBe('visible');
  });

  it('handler returning {isError:true} → emit but pass-through', async () => {
    registerTools([
      makeTool('softfail', async () => ({
        isError: true,
        content: [{ type: 'text', text: 'soft failure detail' }],
      })),
    ]);
    const result = await dispatchToolCall('softfail', {});
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(resultText(result)).toBe('soft failure detail');

    const events = getEvents();
    expect(events).toHaveLength(1);
    expect(events[0].summary).toContain('isError');
    expect(events[0].severity).toBe('error');
    expect(events[0].detail.exceptionMessage).toBe('soft failure detail');
  });

  it('attributes MCP failures to the task published through current_turn', async () => {
    setCurrentTurn({
      classification: 'task',
      sessionId: 'sess',
      taskId: 'task-audit',
      taskIds: ['task-audit'],
      contributorIds: ['task-audit'],
    });
    registerTools([
      makeTool('chronicle_query', async () => ({
        isError: true,
        content: [{ type: 'text', text: 'no such column: resolution (CHRONICLE_INTERNAL_ERROR)' }],
      })),
    ]);

    await dispatchToolCall('chronicle_query', { op: 'query-sql' });

    expect(getEvents()[0]).toMatchObject({
      taskId: 'task-audit',
      detail: { failureMode: 'returned-error', errorCode: 'CHRONICLE_INTERNAL_ERROR' },
    });
  });

  it('records successful completion with the tool identity while preserving the result', async () => {
    registerTools([makeTool('ok', async () => ({ content: [{ type: 'text', text: 'fine' }] }))]);
    const result = await dispatchToolCall('ok', {});
    expect((result as { isError?: boolean }).isError).toBeUndefined();
    expect(resultText(result)).toBe('fine');
    expect(getEvents()).toHaveLength(1);
    expect(getEvents()[0]).toMatchObject({
      kind: 'agent.mcp-tool-succeeded',
      severity: 'info',
      detail: { tool: 'ok' },
    });
  });

  it('a broken outbound.db during taskId attribution never rejects dispatchToolCall (returns isError, keeps the original error)', async () => {
    registerTools([
      makeTool('explode', async () => {
        throw new Error('boom');
      }),
    ]);
    closeSessionDb();
    const prevOutboundDb = process.env.NANOCLAW_OUTBOUND_DB;
    process.env.NANOCLAW_OUTBOUND_DB = '/definitely/not/a/real/directory/outbound.db';
    try {
      const result = await dispatchToolCall('explode', {});
      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(resultText(result)).toContain('Tool explode failed: boom');
    } finally {
      if (prevOutboundDb === undefined) delete process.env.NANOCLAW_OUTBOUND_DB;
      else process.env.NANOCLAW_OUTBOUND_DB = prevOutboundDb;
      initTestSessionDb();
    }
  });

  it('persists an oversized text result structurally, not just for the 2 tools that opt in', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-tool-output-'));
    const prevDir = process.env.NANOCLAW_TOOL_OUTPUT_DIR;
    process.env.NANOCLAW_TOOL_OUTPUT_DIR = outputDir;
    _resetToolOutputTurnStateForTests();
    const huge = 'x'.repeat(40_000);
    registerTools([makeTool('huge_reader', async () => ({ content: [{ type: 'text', text: huge }] }))]);
    try {
      const result = await dispatchToolCall('huge_reader', {});
      const text = resultText(result);
      expect(text).toContain('too large');
      expect(text).toContain('saved to disk');
      expect(text.length).toBeLessThan(huge.length);
    } finally {
      if (prevDir === undefined) delete process.env.NANOCLAW_TOOL_OUTPUT_DIR;
      else process.env.NANOCLAW_TOOL_OUTPUT_DIR = prevDir;
      _resetToolOutputTurnStateForTests();
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('unknown tool → warn emit with stable user text', async () => {
    const result = await dispatchToolCall('nope', { hello: 'world' });
    expect(resultText(result)).toBe('Unknown tool: nope');

    const events = getEvents();
    expect(events).toHaveLength(1);
    expect(events[0].summary).toContain('not found');
    expect(events[0].severity).toBe('error');
    expect(events[0].detail.tool).toBe('nope');
    expect(events[0].detail.exceptionMessage).toBe('unknown tool');
  });
});

describe('host-selected built-in tool catalog', () => {
  it('keeps the legacy full catalog when no selection is supplied', async () => {
    registerTools([makeTool('one', async () => ({ content: [{ type: 'text', text: 'one' }] }))]);
    registerTools([makeTool('two', async () => ({ content: [{ type: 'text', text: 'two' }] }))]);

    expect(listSelectedTools().map((tool) => tool.name)).toEqual(['one', 'two']);
    expect(resultText(await dispatchToolCall('two', {}))).toBe('two');
  });

  it('lists and dispatches exactly the selected tools', async () => {
    let disabledHandlerCalled = false;
    registerTools([makeTool('one', async () => ({ content: [{ type: 'text', text: 'one' }] }))]);
    registerTools([
      makeTool('two', async () => {
        disabledHandlerCalled = true;
        return { content: [{ type: 'text', text: 'two' }] };
      }),
    ]);
    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['one']);

    expect(listSelectedTools().map((tool) => tool.name)).toEqual(['one']);
    expect(resultText(await dispatchToolCall('one', {}))).toBe('one');
    const disabled = await dispatchToolCall('two', {});
    expect(disabled.isError).toBe(true);
    expect(resultText(disabled)).toBe('Tool is not enabled for this agent: two');
    expect(disabledHandlerCalled).toBe(false);
  });

  it('records every refused call to an unselected tool with its group, session, tool and time', async () => {
    registerTools([
      makeTool('one', async () => ({ content: [{ type: 'text', text: 'one' }] })),
      makeTool('two', async () => ({ content: [{ type: 'text', text: 'two' }] })),
    ]);
    registerTools([], ['curate_only']);
    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['one', 'curate_only']);

    await dispatchToolCall('one', {});
    await dispatchToolCall('curate_only', {});
    expect(getEvents().filter((event) => event.kind === 'agent.mcp-tool-not-selected')).toEqual([]);

    await dispatchToolCall('two', {});
    await dispatchToolCall('two', {});
    const rows = fs
      .readdirSync(pendingDir)
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, string>)
      .filter((row) => row.kind === 'agent.mcp-tool-not-selected');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ severity: 'warn', agent_group_id: 'ag', session_id: 'sess' });
      expect(JSON.parse(row.detail_json)).toEqual({ kind: 'agent.mcp-tool-not-selected', tool: 'two' });
      expect(Number.isNaN(Date.parse(row.occurred_at))).toBe(false);
    }
  });

  it('grants a tool that follows one the allowlist names, and only then', async () => {
    const text = (value: string) => async () => ({ content: [{ type: 'text' as const, text: value }] });
    registerTools([
      makeTool('base', text('base')),
      { ...makeTool('follower', text('follower')), follows: 'base' },
      makeTool('other', text('other')),
    ]);
    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['base']);
    expect(listSelectedTools().map((tool) => tool.name)).toEqual(['base', 'follower']);
    expect(resultText(await dispatchToolCall('follower', {}))).toBe('follower');

    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['other']);
    expect(listSelectedTools().map((tool) => tool.name)).toEqual(['other']);
    expect((await dispatchToolCall('follower', {})).isError).toBe(true);
  });

  it('refuses a tool that follows itself', () => {
    expect(() => registerTools([{ ...makeTool('loop', async () => ({ content: [] })), follows: 'loop' }])).toThrow(
      'cannot follow itself',
    );
  });

  it('treats an explicit empty selection as no built-in tools', async () => {
    registerTools([makeTool('one', async () => ({ content: [{ type: 'text', text: 'one' }] }))]);
    process.env.NANOCLAW_MCP_TOOL_ALLOW = '[]';

    expect(listSelectedTools().map((tool) => tool.name)).toEqual([]);
    const result = await dispatchToolCall('one', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('Tool is not enabled for this agent: one');
  });

  it('keeps a legal but capability-disabled tool out of both listing and dispatch', async () => {
    let called = false;
    registerTools([], ['curate_only']);
    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['curate_only']);

    expect(listSelectedTools().map((tool) => tool.name)).toEqual([]);
    const result = await dispatchToolCall('curate_only', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('Tool is not enabled for this agent: curate_only');
    expect(called).toBe(false);
  });

  it('fails closed when the selection names an unregistered tool', () => {
    registerTools([makeTool('one', async () => ({ content: [{ type: 'text', text: 'one' }] }))]);
    process.env.NANOCLAW_MCP_TOOL_ALLOW = JSON.stringify(['missing']);

    expect(() => listSelectedTools()).toThrow('NANOCLAW_MCP_TOOL_ALLOW names are not registered: missing');
  });
});

describe('tools defined from a zod schema', () => {
  const lookup = defineTool({
    name: 'lookup',
    description: 'test tool',
    input: z.object({
      query: z.string().min(1).describe('What to look up'),
      limit: z.int().optional(),
      mode: z.literal('exact').optional(),
      extra: z.looseObject({}).optional(),
      state: z.record(z.string(), z.unknown()).optional(),
    }),
    handler: async (input) => ({ content: [{ type: 'text', text: JSON.stringify(input) }] }),
  });

  it('advertises the JSON Schema generated from the zod parameters', () => {
    registerTools([lookup]);
    expect(listSelectedTools()).toEqual([
      {
        name: 'lookup',
        description: 'test tool',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', minLength: 1, description: 'What to look up' },
            limit: { type: 'integer' },
            mode: { const: 'exact' },
            extra: { type: 'object', additionalProperties: true },
            state: { type: 'object' },
          },
          required: ['query'],
        },
      },
    ]);
  });

  it('answers arguments that do not match the schema with an error naming each one, without running the handler', async () => {
    let ran = false;
    registerTools([
      defineTool({
        name: 'strict',
        description: 'test tool',
        input: z.object({ query: z.string(), limit: z.int().max(5) }),
        handler: async () => {
          ran = true;
          return { content: [{ type: 'text', text: 'ran' }] };
        },
      }),
    ]);
    const result = await dispatchToolCall('strict', { limit: 9 });
    expect(ran).toBe(false);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      'Error: Invalid arguments for strict: query: Invalid input: expected string, received undefined; limit: Too big: expected number to be <=5',
    );
    const events = getEvents();
    expect(events).toHaveLength(1);
    expect(events[0].detail.failureMode).toBe('returned-error');
  });

  it('reads null on an optional argument as not given, and still rejects null where a value is required', async () => {
    registerTools([lookup]);
    const omitted = await dispatchToolCall('lookup', { query: 'pine', limit: null });
    expect(resultText(omitted)).toBe('{"query":"pine"}');
    const missing = await dispatchToolCall('lookup', { query: null });
    expect(missing.isError).toBe(true);
    expect(resultText(missing)).toContain('Invalid arguments for lookup: query');
  });

  it('hands the handler only the declared keys', async () => {
    registerTools([lookup]);
    const result = await dispatchToolCall('lookup', { query: 'pine', undeclared: true });
    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toBe('{"query":"pine"}');
  });
});
