import { describe, it, expect } from 'bun:test';
import { makeOutboxBaseline, type OutboxBaseline } from './baseline-outbox.ts';

describe('outbox baseline', () => {
  it('starts empty and accumulates entries', () => {
    const baseline = makeOutboxBaseline();
    baseline.record({ id: 'msg-1', channel: 'telegram', threadId: 't', contentExcerpt: 'hi' });
    baseline.record({ id: 'msg-2', channel: 'slack', threadId: 'c', contentExcerpt: 'hello' });
    expect(baseline.collect()).toEqual([
      { id: 'msg-1', channel: 'telegram', threadId: 't', contentExcerpt: 'hi' },
      { id: 'msg-2', channel: 'slack', threadId: 'c', contentExcerpt: 'hello' },
    ]);
  });

  it('produces artifacts mapping channel:thread → detail', () => {
    const baseline = makeOutboxBaseline();
    baseline.record({ id: 'msg-1', channel: 'telegram', threadId: 't-1', contentExcerpt: 'a' });
    baseline.record({ id: 'msg-2', channel: 'telegram', threadId: 't-1', contentExcerpt: 'b' });
    baseline.record({ id: 'msg-3', channel: null, threadId: null, contentExcerpt: 'no channel' });

    const artifacts = baseline.toArtifacts();
    expect(artifacts).toEqual([
      { type: 'message_sent', target: 'telegram:t-1', detail: '2 messages: a; b' },
      { type: 'message_sent', target: '(internal)', detail: '1 message: no channel' },
    ]);
  });

  it('toArtifacts returns empty array when nothing recorded', () => {
    expect(makeOutboxBaseline().toArtifacts()).toEqual([]);
  });
});
