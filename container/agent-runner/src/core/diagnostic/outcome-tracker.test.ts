import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startOutcomeTracking } from './outcome-tracker.ts';
import { closeSessionDb, initTestSessionDb } from '../db/connection.ts';
import { writeMessageOut } from '../db/messages-out.ts';

let workdir: string;
beforeEach(() => {
  initTestSessionDb();
  workdir = mkdtempSync(path.join(tmpdir(), 'sub12-out-'));
});
afterEach(() => {
  closeSessionDb();
  rmSync(workdir, { recursive: true, force: true });
});

describe('OutcomeTracker', () => {
  it('emits empty=true when no side-effects occurred', async () => {
    const emitted: unknown[] = [];
    const tracker = await startOutcomeTracking({
      taskId: 't-1',
      seriesId: 's-1',
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      workspaceRoot: workdir,
      ignorePaths: [],
      emit: (e) => {
        emitted.push(e);
      },
    });
    await tracker.finalize();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      taskId: 't-1',
      seriesId: 's-1',
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      artifacts: [],
      empty: true,
    });
  });

  it('captures outbox + file changes + mcp tool calls into artifacts', async () => {
    const emitted: Array<{ artifacts: Array<{ type: string; target: string }> }> = [];
    const tracker = await startOutcomeTracking({
      taskId: 't-2',
      seriesId: 's-2',
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      workspaceRoot: workdir,
      ignorePaths: [],
      emit: (e) => {
        emitted.push(e as { artifacts: Array<{ type: string; target: string }> });
      },
    });
    tracker.recordOutboxWrite({ id: 'msg-1', channel: 'telegram', threadId: 't-1', contentExcerpt: 'hello' });
    tracker.recordMcpToolCall('mcp__feed__write_feed_score');
    writeFileSync(path.join(workdir, 'note.md'), 'new');
    await tracker.finalize();

    const artifacts = emitted[0].artifacts;
    const types = artifacts.map((a) => a.type).sort();
    expect(types).toEqual(['file_changed', 'mcp_tool_call', 'message_sent'].sort());
    expect(emitted[0]).toMatchObject({ empty: false });
  });

  it('captures a committed parent-process outbox write from the sequence watermark', async () => {
    const emitted: Array<{ artifacts: Array<{ type: string; target: string; detail: string }> }> = [];
    const tracker = await startOutcomeTracking({
      taskId: 't-parent',
      seriesId: null,
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      workspaceRoot: workdir,
      ignorePaths: [],
      emit: (e) => {
        emitted.push(e as { artifacts: Array<{ type: string; target: string; detail: string }> });
      },
    });
    writeMessageOut({
      id: 'parent-outbox',
      kind: 'chat',
      content: 'parent committed write',
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: null,
      channel_type: 'telegram',
      thread_id: 'topic-1',
    });
    await tracker.finalize();

    expect(emitted[0]?.artifacts).toEqual([
      { type: 'message_sent', target: 'telegram:topic-1', detail: '1 message: parent committed write' },
    ]);
  });

  it('emits empty=false for a task whose only output is an MCP tool call (feed_intel.hourly_score regression)', async () => {
    const emitted: Array<{ artifacts: Array<{ type: string; target: string; detail: string }>; empty: boolean }> = [];
    const tracker = await startOutcomeTracking({
      taskId: 't-5',
      seriesId: 'feed_intel.hourly_score',
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      workspaceRoot: workdir,
      ignorePaths: [],
      emit: (e) => {
        emitted.push(e as { artifacts: Array<{ type: string; target: string; detail: string }>; empty: boolean });
      },
    });
    tracker.recordMcpToolCall('mcp__feed__write_feed_score');
    tracker.recordMcpToolCall('mcp__feed__write_feed_score');
    tracker.recordMcpToolCall('mcp__feed__write_feed_score');
    await tracker.finalize();

    expect(emitted[0].empty).toBe(false);
    expect(emitted[0].artifacts).toEqual([
      { type: 'mcp_tool_call', target: 'mcp__feed__write_feed_score', detail: '3 calls' },
    ]);
  });

  it('reports durationMs', async () => {
    const emitted: Array<{ durationMs: number }> = [];
    const tracker = await startOutcomeTracking({
      taskId: 't-3',
      seriesId: null,
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      workspaceRoot: workdir,
      ignorePaths: [],
      emit: (e) => {
        emitted.push(e as { durationMs: number });
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    await tracker.finalize();
    expect(emitted[0].durationMs).toBeGreaterThanOrEqual(10);
  });

  it('finalize is idempotent (second call is a no-op)', async () => {
    const emitted: unknown[] = [];
    const tracker = await startOutcomeTracking({
      taskId: 't-4',
      seriesId: null,
      sessionId: 'sess-1',
      agentGroupId: 'ag-1',
      workspaceRoot: workdir,
      ignorePaths: [],
      emit: (e) => {
        emitted.push(e);
      },
    });
    await tracker.finalize();
    await tracker.finalize();
    expect(emitted).toHaveLength(1);
  });
});
