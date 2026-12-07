import { describe, expect, it } from 'bun:test';

import { TraceToolCalls } from './tool-calls.js';

const call = (toolName: string, startedAt: string, input: unknown = null) => ({ toolName, startedAt, input });

describe('TraceToolCalls', () => {
  it('returns null when no tool ran, and drains what it collected', () => {
    const calls = new TraceToolCalls();
    expect(calls.drainJson()).toBeNull();
    calls.record(call('Bash', '2026-10-30T00:00:01.000Z', { command: 'ls' }));
    expect(JSON.parse(calls.drainJson()!)).toEqual([
      { tool: 'Bash', input: '{"command":"ls"}', started_at: '2026-10-30T00:00:01.000Z' },
    ]);
    expect(calls.drainJson()).toBeNull();
  });

  it('lists calls in dispatch order even when they ended out of order', () => {
    const calls = new TraceToolCalls();
    calls.record(call('Read', '2026-10-30T00:00:02.000Z'));
    calls.record(call('Bash', '2026-10-30T00:00:01.000Z'));
    calls.record(call('Grep', '2026-10-30T00:00:02.000Z'));
    expect((JSON.parse(calls.drainJson()!) as Array<{ tool: string }>).map((c) => c.tool)).toEqual([
      'Bash',
      'Read',
      'Grep',
    ]);
  });

  it('caps inputs at 500 bytes and the list at 200 calls with an explicit drop marker', () => {
    const calls = new TraceToolCalls();
    calls.record(call('Read', '2026-10-30T00:00:00.000Z', { file_path: '/x'.repeat(600) }));
    for (let i = 0; i < 230; i++) calls.record(call('Bash', '2026-10-30T00:00:01.000Z', { i }));
    const out = JSON.parse(calls.drainJson()!) as Array<Record<string, unknown>>;
    expect(out).toHaveLength(201);
    expect(Buffer.byteLength(out[0]!.input as string, 'utf8')).toBeLessThanOrEqual(500);
    expect(out[200]).toEqual({ dropped_over_cap: 31 });
  });

  it('never throws on an input it cannot serialize, and reset clears a crashed turn', () => {
    const calls = new TraceToolCalls();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    calls.record(call('Cyclic', '2026-10-30T00:00:00.000Z', cyclic));
    expect(calls.drainJson()).toBeNull();
    calls.record(call('Bash', '2026-10-30T00:00:00.000Z'));
    calls.reset();
    expect(calls.drainJson()).toBeNull();
  });
});
