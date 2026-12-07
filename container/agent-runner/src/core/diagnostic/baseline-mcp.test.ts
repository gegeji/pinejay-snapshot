import { describe, it, expect } from 'bun:test';
import { makeMcpCallBaseline } from './baseline-mcp.ts';

describe('mcp-call baseline', () => {
  it('accumulates and groups by tool name', () => {
    const b = makeMcpCallBaseline();
    b.record('mcp__feed__write_feed_score');
    b.record('mcp__feed__write_feed_score');
    b.record('mcp__nanoclaw__send_message');

    expect(b.toArtifacts()).toEqual([
      { type: 'mcp_tool_call', target: 'mcp__feed__write_feed_score', detail: '2 calls' },
      { type: 'mcp_tool_call', target: 'mcp__nanoclaw__send_message', detail: '1 call' },
    ]);
  });

  it('empty baseline produces empty artifacts', () => {
    expect(makeMcpCallBaseline().toArtifacts()).toEqual([]);
  });

  it('collect returns a defensive copy', () => {
    const b = makeMcpCallBaseline();
    b.record('mcp__feed__write_feed_score');
    const collected = b.collect();
    collected.push('mcp__feed__mutated-after-collect');
    expect(b.collect()).toEqual(['mcp__feed__write_feed_score']);
  });
});
