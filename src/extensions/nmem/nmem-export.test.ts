import { afterEach, describe, expect, it } from 'vitest';

import {
  _setProbeCacheForTest,
  buildMissingThreadRepairBatch,
  buildMessages,
  cachedNmemAvailability,
  classifyNmemPushFailure,
  chunkMessages,
  extractInboundText,
  extractOutboundText,
  isSessionResetMarker,
  segmentByEpoch,
  shouldDeferExport,
  threadIdForEpoch,
  type SeqMessage,
} from './nmem-export.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { nmemSettings } from './host-context.js';

nmemSettings.set(hostExtensionSettings);

describe('extractInboundText', () => {
  it('takes text from chat-sdk shape and prefixes a non-self sender', () => {
    const c = JSON.stringify({
      _type: 'chat:Message',
      text: 'hello',
      author: { fullName: 'Alice', isMe: false },
    });
    expect(extractInboundText(c)).toBe('Alice: hello');
  });

  it('does not prefix self messages', () => {
    const c = JSON.stringify({ text: 'hi', sender: 'Me', isFromMe: true });
    expect(extractInboundText(c)).toBe('hi');
  });

  it('skips attachment-only / empty-text rows', () => {
    expect(extractInboundText(JSON.stringify({ text: '   ', attachments: [{}] }))).toBeNull();
    expect(extractInboundText('not json')).toBeNull();
  });
});

describe('extractOutboundText', () => {
  it('takes plain text', () => {
    expect(extractOutboundText(JSON.stringify({ text: 'LGTM' }))).toBe('LGTM');
  });

  it('skips control messages (edit / reaction / system action)', () => {
    expect(extractOutboundText(JSON.stringify({ operation: 'edit', messageId: '3', text: 'x' }))).toBeNull();
    expect(extractOutboundText(JSON.stringify({ operation: 'reaction', emoji: 'thumbs_up' }))).toBeNull();
    expect(extractOutboundText(JSON.stringify({ action: 'reset_session' }))).toBeNull();
  });

  it('uses a card fallbackText', () => {
    expect(extractOutboundText(JSON.stringify({ card: {}, fallbackText: 'Approve?' }))).toBe('Approve?');
    expect(extractOutboundText(JSON.stringify({ card: {} }))).toBeNull();
  });
});

describe('buildMessages', () => {
  it('merges inbound/outbound by seq with correct roles', () => {
    const inRows = [
      { seq: 2, content: JSON.stringify({ text: 'q1' }) },
      { seq: 4, content: JSON.stringify({ text: 'q2' }) },
    ];
    const outRows = [{ seq: 3, content: JSON.stringify({ text: 'a1' }) }];
    const { messages, maxSeq } = buildMessages(inRows, outRows);
    expect(messages.map(({ seq, role, content }) => ({ seq, role, content }))).toEqual([
      { seq: 2, role: 'user', content: 'q1' },
      { seq: 3, role: 'assistant', content: 'a1' },
      { seq: 4, role: 'user', content: 'q2' },
    ]);
    expect(maxSeq).toBe(4);
  });

  it('advances maxSeq past skipped control rows so the cursor never stalls', () => {
    const inRows: Array<{ seq: number; content: string }> = [];
    const outRows = [
      { seq: 3, content: JSON.stringify({ text: 'hi' }) },
      { seq: 5, content: JSON.stringify({ operation: 'reaction', emoji: 'x' }) },
    ];
    const { messages, maxSeq } = buildMessages(inRows, outRows);
    expect(messages).toHaveLength(1);
    expect(maxSeq).toBe(5);
  });

  it('orders independent inbound/outbound seq spaces by event time and tracks both source frontiers', () => {
    const inRows = [
      { seq: 2, timestamp: '2026-08-03T10:00:00.000Z', content: JSON.stringify({ text: 'q1' }) },
      { seq: 4, timestamp: '2026-08-03T10:02:00.000Z', content: JSON.stringify({ text: 'q2' }) },
    ];
    const outRows = [
      { seq: 101, timestamp: '2026-08-03T10:01:00.000Z', content: JSON.stringify({ text: 'a1' }) },
      {
        seq: 103,
        timestamp: '2026-08-03T10:01:30.000Z',
        content: JSON.stringify({ operation: 'reaction', emoji: 'x' }),
      },
    ];

    const batch = buildMessages(inRows, outRows);

    expect(batch.messages.map((message) => message.content)).toEqual(['q1', 'a1', 'q2']);
    expect(batch.position).toEqual({ inSeq: 4, outSeq: 103 });
    expect(batch.messages.map((message) => message.positionAfter)).toEqual([
      { inSeq: 2, outSeq: 0 },
      { inSeq: 2, outSeq: 101 },
      { inSeq: 4, outSeq: 103 },
    ]);
  });
});

describe('chunkMessages', () => {
  it('splits by message count', () => {
    const msgs = Array.from({ length: 120 }, (_, i) => ({
      seq: i + 1,
      source: 'in' as const,
      order: i + 1,
      role: 'user' as const,
      content: `m${i}`,
      positionAfter: { inSeq: i + 1, outSeq: 0 },
    }));
    const chunks = chunkMessages(msgs, 50);
    expect(chunks.map((c) => c.length)).toEqual([50, 50, 20]);
  });

  it('splits by byte budget', () => {
    const big = 'x'.repeat(150_000);
    const msgs = [
      {
        seq: 1,
        source: 'in' as const,
        order: 1,
        role: 'user' as const,
        content: big,
        positionAfter: { inSeq: 1, outSeq: 0 },
      },
      {
        seq: 2,
        source: 'out' as const,
        order: 2,
        role: 'assistant' as const,
        content: big,
        positionAfter: { inSeq: 1, outSeq: 2 },
      },
    ];
    const chunks = chunkMessages(msgs, 50, 200_000);
    expect(chunks).toHaveLength(2);
  });
});

describe('isSessionResetMarker', () => {
  it('is true only for the /clear ack carrying sessionReset:true', () => {
    expect(isSessionResetMarker(JSON.stringify({ text: 'Session cleared.', sessionReset: true }))).toBe(true);
    expect(isSessionResetMarker(JSON.stringify({ text: 'Session cleared.' }))).toBe(false);
    expect(isSessionResetMarker(JSON.stringify({ sessionReset: false }))).toBe(false);
    expect(isSessionResetMarker(JSON.stringify({ sessionReset: 'true' }))).toBe(false);
    expect(isSessionResetMarker('not json')).toBe(false);
  });
});

describe('buildMessages reset boundaries', () => {
  it('collects the reset marker seq AND keeps its text as content', () => {
    const inRows = [{ seq: 1, content: JSON.stringify({ text: 'hi' }) }];
    const outRows = [
      { seq: 2, content: JSON.stringify({ text: 'reply' }) },
      { seq: 3, content: JSON.stringify({ text: 'Session cleared.', sessionReset: true }) },
      { seq: 4, content: JSON.stringify({ text: 'after clear' }) },
    ];
    const { messages, maxSeq, resetSeqs } = buildMessages(inRows, outRows);
    expect(resetSeqs).toEqual([3]);
    expect(maxSeq).toBe(4);
    expect(messages.map((m) => m.content)).toEqual(['hi', 'reply', 'Session cleared.', 'after clear']);
  });
});

describe('buildMissingThreadRepairBatch', () => {
  it('rebuilds epoch zero from the beginning of the transcript', () => {
    const batch = buildMissingThreadRepairBatch(
      [{ seq: 2, content: JSON.stringify({ text: 'first question' }) }],
      [{ seq: 3, content: JSON.stringify({ text: 'first answer' }) }],
      0,
    );

    expect(batch.messages.map((m) => [m.seq, m.content])).toEqual([
      [2, 'first question'],
      [3, 'first answer'],
    ]);
    expect(batch.rewindSeq).toBe(0);
  });

  it('rebuilds only the current clear-epoch and preserves later boundaries', () => {
    const inRows = [
      { seq: 1, content: JSON.stringify({ text: 'old question' }) },
      { seq: 5, content: JSON.stringify({ text: 'current question' }) },
      { seq: 10, content: JSON.stringify({ text: 'next question' }) },
    ];
    const outRows = [
      { seq: 2, content: JSON.stringify({ text: 'old answer' }) },
      { seq: 3, content: JSON.stringify({ text: 'Session cleared.', sessionReset: true }) },
      { seq: 6, content: JSON.stringify({ text: 'current answer' }) },
      { seq: 7, content: JSON.stringify({ text: 'Session cleared.', sessionReset: true }) },
      { seq: 8, content: JSON.stringify({ text: 'next answer' }) },
      { seq: 11, content: JSON.stringify({ operation: 'reaction', emoji: 'x' }) },
    ];

    const batch = buildMissingThreadRepairBatch(inRows, outRows, 1);

    expect(batch.messages.map((m) => [m.seq, m.content])).toEqual([
      [5, 'current question'],
      [6, 'current answer'],
      [7, 'Session cleared.'],
      [8, 'next answer'],
      [10, 'next question'],
    ]);
    expect(batch.resetSeqs).toEqual([7]);
    expect(batch.rewindSeq).toBe(3);
    expect(batch.maxSeq).toBe(11);
  });

  it('fails closed when the persisted epoch has no matching clear boundary', () => {
    expect(() =>
      buildMissingThreadRepairBatch(
        [{ seq: 1, content: JSON.stringify({ text: 'question' }) }],
        [{ seq: 2, content: JSON.stringify({ text: 'answer' }) }],
        1,
      ),
    ).toThrow('cannot locate clear boundary for epoch 1');
  });

  it('uses the reset event time instead of comparing seq values across the two databases', () => {
    const batch = buildMissingThreadRepairBatch(
      [
        { seq: 2, timestamp: '2026-08-03T10:00:00.000Z', content: JSON.stringify({ text: 'old question' }) },
        { seq: 4, timestamp: '2026-08-03T10:03:00.000Z', content: JSON.stringify({ text: 'current question' }) },
      ],
      [
        { seq: 101, timestamp: '2026-08-03T10:01:00.000Z', content: JSON.stringify({ text: 'old answer' }) },
        {
          seq: 103,
          timestamp: '2026-08-03T10:02:00.000Z',
          content: JSON.stringify({ text: 'Session cleared.', sessionReset: true }),
        },
        { seq: 105, timestamp: '2026-08-03T10:04:00.000Z', content: JSON.stringify({ text: 'current answer' }) },
      ],
      1,
    );

    expect(batch.messages.map((message) => message.content)).toEqual(['current question', 'current answer']);
    expect(batch.rewindPosition).toEqual({ inSeq: 2, outSeq: 103 });
    expect(batch.position).toEqual({ inSeq: 4, outSeq: 105 });
  });
});

describe('classifyNmemPushFailure', () => {
  it('recognizes a missing remote thread without retaining the private command payload', () => {
    const err = Object.assign(new Error('Command failed: nmem threads append -m PRIVATE_CONVERSATION'), {
      code: 1,
      stderr: 'error: /threads/thread-404/append returned 400: Thread not found: thread-404',
    });

    const failure = classifyNmemPushFailure(err);

    expect(failure).toEqual({
      kind: 'missing-thread',
      evidence: {
        error: 'error: /threads/thread-404/append returned 400: Thread not found: thread-404',
        exitCode: 1,
      },
    });
    expect(JSON.stringify(failure)).not.toContain('PRIVATE_CONVERSATION');
  });

  it('keeps a bounded stderr summary for other CLI failures', () => {
    const err = Object.assign(new Error('Command failed with private argv'), {
      code: 'ETIMEDOUT',
      stderr: 'error: request timed out',
    });

    expect(classifyNmemPushFailure(err)).toEqual({
      kind: 'other',
      evidence: { error: 'error: request timed out', exitCode: 'ETIMEDOUT' },
    });
  });

  it('does not fall back to an execFile message when stderr is absent', () => {
    const err = new Error('Command failed: nmem threads append -m PRIVATE_CONVERSATION');

    expect(classifyNmemPushFailure(err)).toEqual({
      kind: 'other',
      evidence: { error: 'nmem CLI failed without stderr' },
    });
  });

  it('names the missing binary when execFile reports ENOENT', () => {
    const err = Object.assign(new Error('spawn nmem ENOENT'), { code: 'ENOENT' });

    const failure = classifyNmemPushFailure(err);

    expect(failure.kind).toBe('missing-cli');
    expect(failure.evidence.exitCode).toBe('ENOENT');
    expect(failure.evidence.error).toContain('nmem CLI not found at ');
    expect(failure.evidence.error).toContain('NMEM_BIN');
  });

  it('caps stderr evidence so repeated failures cannot recreate an unbounded log', () => {
    const err = Object.assign(new Error('failed'), { stderr: `prefix-${'x'.repeat(5_000)}` });

    const failure = classifyNmemPushFailure(err);

    expect(failure.evidence.error).toHaveLength(1_000);
    expect(failure.evidence.error.startsWith('prefix-')).toBe(true);
  });
});

describe('segmentByEpoch', () => {
  const m = (seq: number, content = `m${seq}`): SeqMessage => ({
    seq,
    source: 'in',
    order: seq,
    role: 'user',
    content,
    positionAfter: { inSeq: seq, outSeq: 0 },
  });

  it('returns one segment at the base epoch when there are no clears', () => {
    const segs = segmentByEpoch([m(1), m(2), m(3)], [], 0);
    expect(segs).toEqual([{ epoch: 0, messages: [m(1), m(2), m(3)] }]);
  });

  it('keeps the marker row in the old epoch and rotates messages after it', () => {
    const segs = segmentByEpoch([m(1), m(2), m(3, 'Session cleared.'), m(4), m(5)], [3], 0);
    expect(segs).toEqual([
      { epoch: 0, messages: [m(1), m(2), m(3, 'Session cleared.')] },
      { epoch: 1, messages: [m(4), m(5)] },
    ]);
  });

  it('carries the base epoch through (resumed cursor)', () => {
    const segs = segmentByEpoch([m(10), m(12)], [11], 4);
    expect(segs).toEqual([
      { epoch: 4, messages: [m(10)] },
      { epoch: 5, messages: [m(12)] },
    ]);
  });

  it('advances the epoch across consecutive clears without emitting empty segments', () => {
    const segs = segmentByEpoch([m(1), m(3, 'Session cleared.'), m(5)], [3, 4], 0);
    expect(segs).toEqual([
      { epoch: 0, messages: [m(1), m(3, 'Session cleared.')] },
      { epoch: 2, messages: [m(5)] },
    ]);
  });
});

describe('threadIdForEpoch', () => {
  it('keeps the bare session id at epoch 0 and suffixes later epochs', () => {
    expect(threadIdForEpoch('sess-abc', 0)).toBe('sess-abc');
    expect(threadIdForEpoch('sess-abc', 1)).toBe('sess-abc#1');
    expect(threadIdForEpoch('sess-abc', 7)).toBe('sess-abc#7');
  });
});

describe('cachedNmemAvailability', () => {
  afterEach(() => _setProbeCacheForTest(null));

  it('returns null (unknown) when no probe has ever run', () => {
    expect(cachedNmemAvailability()).toBeNull();
  });

  it('still trusts a down reading a full sweep tick (60s) later', () => {
    _setProbeCacheForTest({ at: 1_000, ok: false });
    expect(cachedNmemAvailability(1_000 + 60_000)).toBe(false);
  });

  it('still trusts an up reading a full sweep tick (60s) later', () => {
    _setProbeCacheForTest({ at: 1_000, ok: true });
    expect(cachedNmemAvailability(1_000 + 60_000)).toBe(true);
  });

  it('reverts to unknown once the reading ages past PROBE_TTL_MS', () => {
    _setProbeCacheForTest({ at: 1_000, ok: false });
    expect(cachedNmemAvailability(1_000 + 90_000)).toBeNull();
  });
});

describe('shouldDeferExport', () => {
  const cursor = { inSeq: 10, outSeq: 10 };

  it('does not defer when there is nothing pending', () => {
    const state = new Map();
    expect(shouldDeferExport('s', cursor, { inSeq: 10, outSeq: 10 }, 0, state)).toBe(false);
    expect(state.size).toBe(0);
  });

  it('defers the first tick of a burst, then releases once the frontier stalls', () => {
    const state = new Map();
    expect(shouldDeferExport('s', cursor, { inSeq: 11, outSeq: 10 }, 0, state)).toBe(true);
    expect(shouldDeferExport('s', cursor, { inSeq: 11, outSeq: 12 }, 60_000, state)).toBe(true);
    expect(shouldDeferExport('s', cursor, { inSeq: 11, outSeq: 12 }, 120_000, state)).toBe(false);
    expect(state.size).toBe(0);
  });

  it('releases when the pending batch grows past the size ceiling', () => {
    const state = new Map();
    expect(shouldDeferExport('s', cursor, { inSeq: 40, outSeq: 10 }, 0, state)).toBe(true);
    expect(shouldDeferExport('s', cursor, { inSeq: 80, outSeq: 10 }, 60_000, state)).toBe(false);
  });

  it('releases at the staleness deadline even while the burst continues', () => {
    const state = new Map();
    expect(shouldDeferExport('s', cursor, { inSeq: 11, outSeq: 10 }, 0, state)).toBe(true);
    expect(shouldDeferExport('s', cursor, { inSeq: 12, outSeq: 10 }, 9 * 60_000, state)).toBe(true);
    expect(shouldDeferExport('s', cursor, { inSeq: 13, outSeq: 10 }, 10 * 60_000, state)).toBe(false);
  });

  it('keeps sessions independent', () => {
    const state = new Map();
    expect(shouldDeferExport('a', cursor, { inSeq: 11, outSeq: 10 }, 0, state)).toBe(true);
    expect(shouldDeferExport('b', cursor, { inSeq: 11, outSeq: 10 }, 0, state)).toBe(true);
    expect(shouldDeferExport('a', cursor, { inSeq: 11, outSeq: 10 }, 60_000, state)).toBe(false);
    expect(state.has('b')).toBe(true);
  });
});
