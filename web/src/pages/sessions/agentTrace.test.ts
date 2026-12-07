import { describe, expect, it } from 'vitest';

import { parseClaudeJsonl } from '../../../../src/core/runtime-board/claude-transcript';
import { parseRolloutJsonl } from '../../../../src/core/runtime-board/transcript';
import type { TranscriptItemView } from '../../hooks/useSessionDetail';
import {
  buildAgentTrace,
  callLabel,
  runIdInText,
  runIdOf,
  runWindowEnd,
  traceScale,
  traceTicks,
  type TraceStep,
  type AgentTrace,
} from './agentTrace';

const T0 = Date.parse('2026-11-05T12:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

let n = 0;
function tool(seconds: number, name: string, args: unknown, output: unknown = 'ok'): TranscriptItemView {
  n += 1;
  return {
    kind: 'tool_call',
    timestamp: at(seconds),
    tool: {
      name,
      callId: `call-${n}`,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
      argumentsValue: args,
      output: typeof output === 'string' ? output : JSON.stringify(output),
      outputValue: output,
    },
  };
}
const other = (seconds: number, type: string, extra: Record<string, unknown> = {}): TranscriptItemView =>
  ({ kind: 'other', timestamp: at(seconds), semantic: { type, data: {}, ...extra } }) as TranscriptItemView;
const message = (seconds: number, text = 'synthetic reply'): TranscriptItemView => ({
  kind: 'agent_message',
  timestamp: at(seconds),
  text,
});
const exec = (seconds: number, source: string, wall: number) =>
  tool(seconds, 'exec', { code: source }, `Script completed\nWall time ${wall} seconds\nOutput: ok`);
const failed = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

const steps = (trace: AgentTrace) => trace.rows.filter((row): row is TraceStep => row.kind === 'step');

describe('Codex MCP calls with a separate completion record', () => {
  const completed = (seconds: number, callId: string, status: 'success' | 'failure'): TranscriptItemView =>
    ({
      kind: 'other',
      timestamp: at(seconds),
      semantic: {
        type: 'mcp_tool_completed',
        callId,
        server: 'nanoclaw',
        tool: 'chronicle_query',
        arguments: {},
        durationMs: 200,
        status,
        result: null,
        data: {},
      },
    }) as TranscriptItemView;

  it('takes the reported outcome, marks the failed call and counts it in the summary', () => {
    const exec1 = exec(30, 'await tools.mcp__nanoclaw__chronicle_query({op:"query-a"});', 0.3);
    const ok = tool(30.1, 'mcp__nanoclaw__chronicle_query', { op: 'query-a' }, null);
    const exec2 = exec(32, 'await tools.mcp__nanoclaw__chronicle_query({op:"query-b"});', 0.3);
    const bad = tool(32.1, 'mcp__nanoclaw__chronicle_query', { op: 'query-b' }, null);
    const trace = buildAgentTrace({
      items: [
        other(29, 'turn_started'),
        exec1,
        ok,
        completed(30.3, ok.tool!.callId!, 'success'),
        exec2,
        bad,
        completed(32.3, bad.tool!.callId!, 'failure'),
        message(34),
      ],
      start: T0,
      trigger: 'schedule',
    });

    const calls = steps(trace).flatMap((step) => step.calls);
    const byOp = new Map(calls.map((call) => [call.op, call]));
    expect(byOp.get('query-a')).toMatchObject({ status: 'success', failed: false });
    expect(byOp.get('query-b')).toMatchObject({ status: 'failure', failed: true });
    expect(trace.summary.failures).toBe(1);
  });
});

describe('Codex turns', () => {
  const items = [
    other(20, 'turn_started'),
    other(20, 'turn_context', { model: 'synthetic-model-1' }),
    exec(25, 'const r = await tools.command(["/usr/bin/bash","-lc","cat /workspace/agent/RECORDING.md"]);', 0.4),
    tool(25.1, 'command', ['/usr/bin/bash', '-lc', 'cat /workspace/agent/RECORDING.md']),
    other(26, 'token_usage', { lastUsage: { input_tokens: 1000, output_tokens: 40 } }),
    exec(
      31,
      'const [b,d]=await Promise.all([tools.mcp__nanoclaw__chronicle_query({op:"query-fragment-batches",argv:["8"]}), tools.mcp__nanoclaw__chronicle_query({op:"query-entity-summary-due",argv:["3"]})]);',
      0.2,
    ),
    tool(31.1, 'mcp__nanoclaw__chronicle_query', { op: 'query-fragment-batches', argv: ['8'] }),
    tool(31.1, 'mcp__nanoclaw__chronicle_query', { op: 'query-entity-summary-due', argv: ['3'] }),
    exec(40, 'await tools.mcp__nanoclaw__chronicle_write({op:"set-entity-summary"})', 0.3),
    tool(
      40.2,
      'mcp__nanoclaw__chronicle_write',
      { op: 'set-entity-summary', fields: { entity_id: 9001 } },
      failed('Error: chronicle write failed: SUMMARY_NOT_DUE: only 0 new statements (CHRONICLE_INVALID_INPUT)'),
    ),
    other(41, 'token_usage', { lastUsage: { input_tokens: 2000, output_tokens: 60 } }),
    message(46),
    other(46, 'turn_completed'),
  ];
  const trace = buildAgentTrace({ items, start: T0, trigger: 'schedule' });

  it('makes each script a step with the calls it made under it, thinking before and wall time after', () => {
    const [first, second, third] = steps(trace);
    expect(steps(trace)).toHaveLength(3);
    expect(first.label).toBe('cat RECORDING.md');
    expect(first.think).toEqual({ from: T0 + 20_000, to: T0 + 25_000 });
    expect(first.tool).toEqual({ from: T0 + 25_000, to: T0 + 25_400 });
    expect(first.toolMs).toBe(400);
    expect(first.nested).toBe(false);
    expect(steps(trace)[1].nested).toBe(true);
    expect(second.think?.from).toBe(T0 + 25_400);
    expect(second.thinkMs).toBeCloseTo(5_600);
    expect(second.calls.map((call) => call.label)).toEqual(['query-fragment-batches', 'query-entity-summary-due']);
    expect(third.calls[0].op).toBe('set-entity-summary');
  });

  it('marks the failed call and its script, with the error line', () => {
    const third = steps(trace)[2];
    expect(third.failed).toBe(true);
    expect(third.calls[0].failed).toBe(true);
    expect(third.calls[0].error).toMatch(/^Error: chronicle write failed: SUMMARY_NOT_DUE/);
    expect(steps(trace)[0].failed).toBe(false);
    expect(trace.summary.failures).toBe(1);
  });

  it('closes with the reply as its own row and sums the turn', () => {
    const final = trace.rows.find((row) => row.kind === 'final');
    expect(final).toMatchObject({ think: { from: T0 + 40_300, to: T0 + 46_000 } });
    expect(trace.summary).toMatchObject({
      totalMs: 46_000,
      steps: 3,
      calls: 4,
      model: 'synthetic-model-1',
      tokensIn: 3000,
      tokensOut: 100,
    });
  });

  it('names the unrecorded opening of a task without guessing why, and compresses it', () => {
    const gap = trace.rows[0];
    expect(gap).toMatchObject({ kind: 'gap', reason: 'beforeSchedule', span: { from: T0, to: T0 + 20_000 } });
    expect(trace.summary.unrecordedStartMs).toBe(20_000);
    expect(trace.compressed).toEqual([{ from: T0, to: T0 + 20_000 }]);
  });

  it('splits the opening at the container event when the host recorded one', () => {
    const withEvents = buildAgentTrace({
      items,
      start: T0,
      trigger: 'message',
      events: [{ at: T0 + 17_000, kind: 'container.spawned' }],
    });
    expect(withEvents.rows.slice(0, 2)).toMatchObject([
      { kind: 'gap', reason: 'queue', span: { from: T0, to: T0 + 17_000 } },
      { kind: 'gap', reason: 'container', span: { from: T0 + 17_000, to: T0 + 20_000 } },
    ]);
    expect(withEvents.summary.queueMs).toBe(17_000);
    const message = buildAgentTrace({ items, start: T0, trigger: 'message' });
    expect(message.rows[0]).toMatchObject({ kind: 'gap', reason: 'beforeMessage' });
  });
});

describe('Claude turns', () => {
  const items = [
    other(2, 'model_request', { model: 'synthetic-claude', requestId: 'r1' }),
    other(6, 'token_usage', {
      requestId: 'r1',
      lastUsage: { input_tokens: 1000, cached_input_tokens: 990, uncached_input_tokens: 10, output_tokens: 30 },
    }),
    other(6, 'token_usage', {
      requestId: 'r1',
      lastUsage: { input_tokens: 1000, cached_input_tokens: 990, uncached_input_tokens: 10, output_tokens: 30 },
    }),
    tool(6, 'Read', { file_path: '/workspace/agent/AUDIT.md' }),
    tool(6, 'mcp__nanoclaw__chronicle_query', { op: 'claim-check', run_id: 1305 }),
    other(9, 'model_request', { model: 'synthetic-claude', requestId: 'r2' }),
    other(14, 'token_usage', { requestId: 'r2', lastUsage: { input_tokens: 20, output_tokens: 50 } }),
    tool(14, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', run_id: 1306 }),
    other(15, 'model_request', { requestId: 'r3' }),
    other(19, 'token_usage', { requestId: 'r3', lastUsage: { input_tokens: 5, output_tokens: 80 } }),
    message(19),
  ];
  const trace = buildAgentTrace({ items, start: T0, end: T0 + 20_000, trigger: 'run', runId: 1305 });

  it('makes each model request a step: request to usage is thinking, calls to the next request are tools', () => {
    const [first, second] = steps(trace);
    expect(first.think).toEqual({ from: T0 + 2_000, to: T0 + 6_000 });
    expect(first.tool).toEqual({ from: T0 + 6_000, to: T0 + 9_000 });
    expect(first.toolMs).toBe(3_000);
    expect(first.calls.map((call) => call.label)).toEqual(['Read AUDIT.md', 'claim-check']);
    expect(first.nested).toBe(true);
    expect(second.nested).toBe(false);
    expect(trace.rows.at(-1)).toMatchObject({ kind: 'final', think: { from: T0 + 15_000, to: T0 + 19_000 } });
    expect(trace.summary).toMatchObject({ tokensIn: 1025, tokensOut: 160, steps: 1, calls: 2 });
  });

  it('marks calls that name another run of the same session', () => {
    const [first, second] = steps(trace);
    expect(first.calls[1].otherRun).toBeNull();
    expect(second.calls[0].otherRun).toBe(1306);
    expect(second.otherRun).toBe(1306);
    expect(first.otherRun).toBeNull();
  });

  it('leaves a call whose results never came back without a duration', () => {
    const last = buildAgentTrace({
      items: [other(0, 'model_request'), other(1, 'token_usage'), tool(1, 'Grep', { pattern: 'synthetic' })],
      start: T0,
      trigger: 'message',
    });
    expect(steps(last)[0]).toMatchObject({ toolMs: null, label: 'Grep synthetic' });
  });
});

describe('check runs', () => {
  it('cuts a shared session to the run window and names the uncovered stretches', () => {
    const items = [
      tool(1, 'command', ['bash', '-lc', 'echo before']),
      other(30, 'model_request'),
      other(34, 'token_usage'),
      tool(34, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', run_id: 7 }),
      other(36, 'model_request'),
    ];
    const trace = buildAgentTrace({ items, start: T0 + 20_000, end: T0 + 60_000, trigger: 'run', runId: 7 });
    expect(steps(trace).map((step) => step.label)).toEqual(['submit-check']);
    expect(trace.rows[0]).toMatchObject({
      kind: 'gap',
      reason: 'unrecorded',
      span: { from: T0 + 20_000, to: T0 + 30_000 },
    });
    expect(trace.compressed.map((span) => span.from)).toContain(T0 + 20_000);
  });

  it('falls back to recorded phases at their real times, with the rest unrecorded', () => {
    const trace = buildAgentTrace({
      items: [],
      start: T0,
      end: T0 + 42_000,
      trigger: 'run',
      phases: [{ name: 'claim', from: T0, to: T0 + 200 }],
    });
    expect(trace.rows).toMatchObject([
      { kind: 'phase', name: 'claim', span: { from: T0, to: T0 + 200 } },
      { kind: 'gap', reason: 'unrecorded', span: { from: T0 + 200, to: T0 + 42_000 } },
    ]);
    expect(trace.summary.totalMs).toBe(42_000);
  });

  it('draws a run with nothing at all as one unrecorded stretch', () => {
    const trace = buildAgentTrace({ items: [], start: T0, end: T0 + 5_000, trigger: 'run' });
    expect(trace.rows).toMatchObject([{ kind: 'gap', reason: 'unrecorded' }]);
    expect(trace.compressed).toEqual([]);
  });

  it('keeps records without a time out of the trace instead of failing', () => {
    const broken = { ...tool(0, 'command', ['ls']), timestamp: null };
    expect(() => buildAgentTrace({ items: [broken], start: null, trigger: 'message' })).not.toThrow();
  });
});

describe('labels', () => {
  it('names a call by its op, its command, or its tool and shortest argument', () => {
    expect(callLabel('mcp__nanoclaw__chronicle_query', { op: 'query-sql', argv: [] }).label).toBe('query-sql');
    expect(callLabel('mcp__nanoclaw__chronicle_write', '{"op":"add-compiler-run"}').label).toBe('add-compiler-run');
    expect(callLabel('command', ['/usr/bin/bash', '-lc', 'sed -n 1,40p /workspace/agent/notes/RULES.md']).label).toBe(
      'sed -n 1,40p RULES.md',
    );
    expect(callLabel('Bash', { command: 'ls /workspace/agent' }).label).toBe('ls agent');
    expect(callLabel('ToolSearch', { query: 'select:Read' }).label).toBe('ToolSearch select:Read');
    expect(callLabel('TodoWrite', {}).label).toBe('TodoWrite');
  });

  it('finds the run a call names in its arguments', () => {
    expect(runIdOf({ op: 'submit-check', run_id: 12 })).toBe(12);
    expect(runIdOf('{"op":"x","payload":{"runId":"34"}}')).toBe(34);
    expect(runIdOf({ op: 'x', argv: ['--run-id', '56'] })).toBe(56);
    expect(runIdOf({ op: 'x' })).toBeNull();
  });
});

describe('drawing', () => {
  const trace = { start: T0, end: T0 + 100_000, compressed: [{ from: T0, to: T0 + 20_000 }] };

  it('draws a compressed stretch narrow and the rest to scale', () => {
    const scale = traceScale(trace, 828);
    expect(scale.x(T0)).toBe(0);
    expect(scale.x(T0 + 20_000)).toBe(28);
    expect(scale.x(T0 + 60_000)).toBeCloseTo(28 + 400);
    expect(scale.x(T0 + 100_000)).toBeCloseTo(828);
  });

  it('puts lines every 15 seconds outside the band, widening them when they crowd', () => {
    const wide = traceTicks(trace, traceScale(trace, 828));
    expect(wide.map((tick) => tick.offsetMs / 1000)).toEqual([30, 45, 60, 75, 90]);
    const narrow = traceTicks(trace, traceScale(trace, 228));
    expect(narrow.map((tick) => tick.offsetMs / 1000)).toEqual([60, 90]);
    const long = { start: T0, end: T0 + 30 * 60_000, compressed: [] };
    const minutes = traceTicks(long, traceScale(long, 600));
    expect(minutes.length).toBeLessThanOrEqual(13);
    expect(minutes[0].offsetMs).toBeGreaterThanOrEqual(120_000);
  });
});

describe('turn ends', () => {
  const codexTurn = (tail: TranscriptItemView[]) => [
    other(0, 'turn_started'),
    exec(5, 'await tools.command(["bash","-lc","ls"])', 0.2),
    tool(5.1, 'command', ['bash', '-lc', 'ls']),
    message(40),
    ...tail,
  ];

  it('ends a turn at turn_completed and leaves the next turn bookkeeping out', () => {
    const trace = buildAgentTrace({
      items: codexTurn([other(47, 'turn_completed'), other(7221, 'thread_settings'), other(7221, 'thread_settings')]),
      start: T0,
      trigger: 'schedule',
    });
    expect(trace.end).toBe(T0 + 47_000);
    expect(trace.summary.totalMs).toBe(47_000);
    expect(trace.rows.at(-1)).toMatchObject({ kind: 'final', think: { from: T0 + 5_200, to: T0 + 47_000 } });
  });

  it('without turn_completed, ends at the last meaningful record or the usage row, whichever is later', () => {
    const tail = [other(7221, 'thread_settings')];
    expect(buildAgentTrace({ items: codexTurn(tail), start: T0, trigger: 'message' }).end).toBe(T0 + 40_000);
    expect(buildAgentTrace({ items: codexTurn(tail), start: T0, trigger: 'message', usageAt: T0 + 43_000 }).end).toBe(
      T0 + 43_000,
    );
  });
});

describe('Claude output after usage', () => {
  it('keeps the model writing until its first call, with no unrecorded gap', () => {
    const trace = buildAgentTrace({
      items: [
        other(0, 'model_request'),
        other(24.8, 'token_usage'),
        message(30.8),
        tool(32.7, 'Read', { file_path: '/workspace/agent/AUDIT.md' }),
        tool(35.2, 'Grep', { pattern: 'synthetic' }),
        other(40, 'model_request'),
        other(44, 'token_usage'),
        message(45),
      ],
      start: T0,
      trigger: 'message',
    });
    const [step] = steps(trace);
    expect(step.think).toEqual({ from: T0, to: T0 + 32_700 });
    expect(step.tool).toEqual({ from: T0 + 32_700, to: T0 + 40_000 });
    expect(step.toolMs).toBe(7_300);
    expect(trace.rows.some((row) => row.kind === 'gap')).toBe(false);
    expect(trace.rows.at(-1)).toMatchObject({ kind: 'final', think: { from: T0 + 40_000, to: T0 + 45_000 } });
  });
});

describe('shared sessions', () => {
  const failedOther = { content: [{ type: 'text', text: 'Error: synthetic rejection' }], isError: true };

  it('shows a step with any call of this run as this run, and counts only this run', () => {
    const trace = buildAgentTrace({
      items: [
        other(0, 'turn_started'),
        exec(2, 'await Promise.all([submit({run_id: 1304}), submit({run_id: 1305})])', 0.3),
        tool(2.1, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', run_id: 1304 }, failedOther),
        tool(2.1, 'mcp__nanoclaw__chronicle_write', { op: 'submit-verdict', run_id: 1305 }),
        exec(9, 'await submit({run_id: 1304})', 0.3),
        tool(9.1, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', run_id: 1304 }, failedOther),
      ],
      start: T0,
      end: T0 + 20_000,
      trigger: 'run',
      runId: 1305,
    });
    const [mixed, foreign] = steps(trace);
    expect(mixed.otherRun).toBeNull();
    expect(mixed.label).toBe('submit-verdict');
    expect(mixed.failed).toBe(false);
    expect(mixed.calls[0].failed).toBe(true);
    expect(mixed.calls.map((call) => call.otherRun)).toEqual([1304, null]);
    expect(foreign.otherRun).toBe(1304);
    expect(trace.summary).toMatchObject({ steps: 1, calls: 1, failures: 0 });
  });

  it('keeps a script naming only this run as its own even when no call was logged under it', () => {
    const trace = buildAgentTrace({
      items: [exec(1, 'await tools.x({op:"submit-check", run_id: 1305})', 0.2)],
      start: T0,
      end: T0 + 5_000,
      trigger: 'run',
      runId: 1305,
    });
    expect(steps(trace)[0].otherRun).toBeNull();
  });

  it('does not mark a script step of this run failed for another run rejected call', () => {
    const source = 'await Promise.allSettled([submit({run_id: 1304}), submit({run_id: 1305})])';
    const settled = JSON.stringify([
      { status: 'rejected', reason: 'Error: synthetic rejection' },
      { status: 'fulfilled', value: 'ok' },
    ]);
    const items = [
      other(0, 'turn_started'),
      tool(2, 'exec', { code: source }, `Script completed\nWall time 0.3 seconds\nOutput:\n${settled}`),
      tool(2.1, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', run_id: 1304 }, failedOther),
      tool(2.1, 'mcp__nanoclaw__chronicle_write', { op: 'submit-verdict', run_id: 1305 }),
    ];
    const view = (runId: number) => buildAgentTrace({ items, start: T0, end: T0 + 10_000, trigger: 'run', runId });

    const mine = view(1305);
    expect(steps(mine)[0]).toMatchObject({ otherRun: null, failed: false, scriptFailed: false });
    expect(mine.summary).toMatchObject({ steps: 1, calls: 1, failures: 0 });

    const theirs = view(1304);
    expect(steps(theirs)[0]).toMatchObject({ otherRun: null, failed: true, scriptFailed: false });
    expect(theirs.summary).toMatchObject({ failures: 1 });
  });

  it('does not mark a step failed when only another run call failed in a script that names this run', () => {
    const trace = buildAgentTrace({
      items: [
        other(0, 'turn_started'),
        exec(2, 'const r = await submit({run_id: 1304}); await submit({run_id: 1305, after: r})', 0.3),
        tool(2.1, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', run_id: 1304 }, failedOther),
      ],
      start: T0,
      end: T0 + 10_000,
      trigger: 'run',
      runId: 1305,
    });
    const [step] = steps(trace);
    expect(step).toMatchObject({ otherRun: null, failed: false, scriptFailed: false });
    expect(step.calls[0]).toMatchObject({ otherRun: 1304, failed: true });
    expect(trace.summary.failures).toBe(0);
  });

  it('states the drawn tool time of a step cut by the window, and counts a failed script without failed calls', () => {
    const trace = buildAgentTrace({
      items: [
        other(-30, 'model_request'),
        other(-26, 'token_usage'),
        tool(-25, 'mcp__nanoclaw__chronicle_query', { op: 'claim-check', run_id: 1305 }),
        other(1, 'model_request'),
        other(3, 'token_usage'),
      ],
      start: T0,
      end: T0 + 42_000,
      trigger: 'run',
      runId: 1305,
    });
    expect(steps(trace)[0]).toMatchObject({ tool: { from: T0, to: T0 + 1_000 }, toolMs: 1_000 });

    const script = buildAgentTrace({
      items: [exec(1, 'await tools.a()', 0.2), tool(1.1, 'command', ['bash', '-lc', 'ls'])].map((item, index) =>
        index === 0
          ? {
              ...item,
              tool: {
                ...item.tool!,
                output: 'Script failed\nWall time 0.2 seconds',
                outputValue: 'Script failed\nWall time 0.2 seconds',
              },
            }
          : item,
      ),
      start: T0,
      end: T0 + 5_000,
      trigger: 'run',
    });
    expect(steps(script)[0]).toMatchObject({ failed: true, scriptFailed: true });
    expect(script.summary.failures).toBe(1);
  });
});

describe('runs a model wrote loosely', () => {
  it('reads the run id from fields written as a JSON string, and counts only this run failures', () => {
    const asString = (runId: number) => ({
      op: 'submit-check',
      fields: JSON.stringify({ run_id: runId, results: [{ verdict: 'synthetic' }] }),
    });
    expect(runIdOf(asString(1304))).toBe(1304);
    expect(runIdOf({ op: 'x', fields: '{not json' })).toBeNull();
    const rejected = { content: [{ type: 'text', text: 'Error: synthetic rejection' }], isError: true };
    const trace = buildAgentTrace({
      items: [
        other(0, 'model_request'),
        other(2, 'token_usage'),
        tool(3, 'mcp__nanoclaw__chronicle_write', asString(1304), rejected),
        tool(3, 'mcp__nanoclaw__chronicle_write', asString(1305), rejected),
        other(6, 'model_request'),
      ],
      start: T0,
      end: T0 + 10_000,
      trigger: 'run',
      runId: 1305,
    });
    expect(steps(trace)[0].calls.map((call) => call.otherRun)).toEqual([1304, null]);
    expect(trace.summary.failures).toBe(1);
  });

  it('reaches to the end of a finish recorded to the whole second', () => {
    expect(runWindowEnd(T0 + 54_000)).toBe(T0 + 54_999);
    expect(runWindowEnd(T0 + 54_321)).toBe(T0 + 54_321);
  });
});

describe('fields that are not valid JSON', () => {
  const broken = (runId: number) =>
    `{"run_id": ${runId}, "results": [{"targetId": "287", "verdict": "clean", "note": "片段 #19：原文"甲是乙的堂弟"逐字支持内容"甲是乙的堂弟"，归属正确。"}]}`;

  it('reads the run id from the text when the string does not parse', () => {
    expect(() => JSON.parse(broken(1304))).toThrow(SyntaxError);
    expect(runIdOf({ op: 'submit-check', fields: broken(1304) })).toBe(1304);
    expect(runIdInText('{"auditor_run_id": 7, "last_run_id": 8, "note": "x"y"}')).toBeNull();
    expect(runIdInText('{"run_id": 1304, "other": {"run_id": 1305}, "note": "x"y"}')).toBeNull();
    expect(runIdInText('{"run_id": 1304, "again": {"run_id": 1304}, "note": "x"y"}')).toBe(1304);
  });

  it('counts only this run failure when both rejected calls carry broken fields', () => {
    const rejected = {
      content: [{ type: 'text', text: 'Error: synthetic rejection: fields is not valid JSON' }],
      isError: true,
    };
    const trace = buildAgentTrace({
      items: [
        other(0, 'model_request'),
        other(2, 'token_usage'),
        tool(3, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', fields: broken(1304) }, rejected),
        tool(3, 'mcp__nanoclaw__chronicle_write', { op: 'submit-check', fields: broken(1305) }, rejected),
        other(6, 'model_request'),
      ],
      start: T0,
      end: T0 + 10_000,
      trigger: 'run',
      runId: 1305,
    });
    expect(steps(trace)[0].calls.map((call) => call.otherRun)).toEqual([1304, null]);
    expect(trace.summary.failures).toBe(1);
  });
});

describe('records as the session reader parses them', () => {
  const asView = (items: unknown) => items as TranscriptItemView[];
  const line = (seconds: number, type: string, payload: Record<string, unknown>) =>
    JSON.stringify({ timestamp: at(seconds), type, payload });

  it('draws a Codex command call for the time its output records, with no script around it', () => {
    const rollout = [
      line(0, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      line(1, 'response_item', {
        type: 'function_call',
        name: 'exec_command',
        arguments: '{"cmd":"pnpm test"}',
        call_id: 'call-a',
      }),
      line(5, 'response_item', {
        type: 'function_call_output',
        call_id: 'call-a',
        output:
          'Chunk ID: 0a1b2c\nWall time: 3.5 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\nok',
      }),
      line(6, 'response_item', {
        type: 'function_call',
        name: 'shell',
        arguments: '{"command":["bash","-lc","ls"]}',
        call_id: 'call-b',
      }),
      line(9, 'response_item', {
        type: 'function_call_output',
        call_id: 'call-b',
        output: '{"output":"a\\nb","metadata":{"exit_code":0,"duration_seconds":2}}',
      }),
      line(12, 'event_msg', { type: 'agent_message', message: 'synthetic reply' }),
      line(12, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n');
    const trace = buildAgentTrace({ items: asView(parseRolloutJsonl(rollout).items), start: T0, trigger: 'message' });
    const [command, shell] = steps(trace);
    expect(command.tool).toEqual({ from: T0 + 1_000, to: T0 + 4_500 });
    expect(command.toolMs).toBe(3_500);
    expect(command.think).toEqual({ from: T0, to: T0 + 1_000 });
    expect(shell.tool).toEqual({ from: T0 + 6_000, to: T0 + 8_000 });
    expect(shell.toolMs).toBe(2_000);
    expect(trace.rows.find((row) => row.kind === 'final')).toMatchObject({
      think: { from: T0 + 8_000, to: T0 + 12_000 },
    });
  });

  it('draws each Codex terminal poll for the wall time its own result reports', () => {
    const items = [
      other(0, 'turn_started'),
      tool(
        1,
        'write_stdin',
        { session_id: 42, chars: '' },
        'Wall time: 2.5 seconds\nProcess running with session ID 42\nOutput:\nworking',
      ),
      tool(5, 'functions.write_stdin', { session_id: 42, chars: '' }, { wall_time_seconds: 1.25, output: 'done' }),
      tool(8, 'write_stdin', { session_id: 42, chars: '' }, 'Output:\nWall time: 7 seconds'),
      tool(9, 'write_stdin', { session_id: 42, chars: '' }, { output: 'Wall time: 7 seconds' }),
    ];
    const trace = buildAgentTrace({ items, start: T0, trigger: 'message' });
    const [running, finished, untimed, stdoutOnly] = steps(trace);
    expect(running.tool).toEqual({ from: T0 + 1000, to: T0 + 3500 });
    expect(running.toolMs).toBe(2500);
    expect(finished.tool).toEqual({ from: T0 + 5000, to: T0 + 6250 });
    expect(finished.toolMs).toBe(1250);
    expect(finished.think?.from).toBe(T0 + 3500);
    expect(untimed.toolMs).toBeNull();
    expect(stdoutOnly.toolMs).toBeNull();
  });

  it('sums a Claude run input as the record states it, cache writes counted once', () => {
    const assistant = (seconds: number, requestId: string, block: Record<string, unknown>) =>
      JSON.stringify({
        type: 'assistant',
        uuid: `${requestId}-${seconds}`,
        parentUuid: null,
        sessionId: 'synthetic',
        timestamp: at(seconds),
        requestId,
        message: {
          id: `msg-${requestId}`,
          role: 'assistant',
          model: 'synthetic-claude',
          content: [block],
          usage: {
            input_tokens: 12,
            cache_read_input_tokens: 9_000,
            cache_creation_input_tokens: 300,
            output_tokens: 80,
          },
        },
      });
    const records = [
      assistant(2, 'req-1', { type: 'text', text: 'synthetic plan' }),
      assistant(2, 'req-1', { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/workspace/a.md' } }),
      assistant(8, 'req-2', { type: 'text', text: 'synthetic reply' }),
    ].join('\n');
    const items = asView(parseClaudeJsonl(records).items);
    const trace = buildAgentTrace({ items, start: T0, end: T0 + 10_000, trigger: 'run', runId: 1 });
    expect(trace.summary).toMatchObject({ tokensIn: 2 * 9_312, tokensOut: 160 });
  });
});
