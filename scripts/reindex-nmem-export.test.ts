import { describe, expect, it } from 'vitest';

import { messageDigest, reconstructHistoricalTranscript, remoteBaseId } from './reindex-nmem-export.js';

describe('reconstructHistoricalTranscript', () => {
  it('keeps independent source sequence spaces and orders by timestamp', () => {
    const rebuilt = reconstructHistoricalTranscript(
      'sess-a',
      [
        { seq: 1, timestamp: '2026-08-03T00:00:02Z', content: JSON.stringify({ text: 'later user' }) },
        { seq: 2, timestamp: '2026-08-03T00:00:04Z', content: JSON.stringify({ text: 'new epoch user' }) },
      ],
      [
        { seq: 100, timestamp: '2026-08-03T00:00:01Z', content: JSON.stringify({ text: 'earlier assistant' }) },
        {
          seq: 101,
          timestamp: '2026-08-03T00:00:03Z',
          content: JSON.stringify({ text: 'Session cleared.', sessionReset: true }),
        },
      ],
    );

    expect(rebuilt.position).toEqual({ inSeq: 2, outSeq: 101 });
    expect(rebuilt.epoch).toBe(1);
    expect(rebuilt.threadCreated).toBe(1);
    expect(rebuilt.epochs.map((epoch) => epoch.threadId)).toEqual(['sess-a', 'sess-a#1']);
    expect(rebuilt.epochs[0].messages.map((message) => message.content)).toEqual([
      'earlier assistant',
      'later user',
      'Session cleared.',
    ]);
    expect(rebuilt.epochs[1].messages.map((message) => message.content)).toEqual(['new epoch user']);
    expect(rebuilt.epochs[0].messages[0].timestamp).toBe('2026-08-03T00:00:01.000Z');
  });

  it('advances across trailing control rows and an empty current epoch', () => {
    const rebuilt = reconstructHistoricalTranscript(
      'sess-b',
      [{ seq: 7, timestamp: '2026-08-03T00:00:01Z', content: JSON.stringify({ text: 'hello' }) }],
      [
        {
          seq: 50,
          timestamp: '2026-08-03T00:00:02Z',
          content: JSON.stringify({ text: 'Session cleared.', sessionReset: true }),
        },
        { seq: 51, timestamp: '2026-08-03T00:00:03Z', content: JSON.stringify({ action: 'system' }) },
      ],
    );

    expect(rebuilt.position).toEqual({ inSeq: 7, outSeq: 51 });
    expect(rebuilt.epoch).toBe(1);
    expect(rebuilt.threadCreated).toBe(0);
    expect(rebuilt.epochs).toHaveLength(1);
    expect(rebuilt.epochs[0].threadId).toBe('sess-b');
  });
});

describe('reindex helpers', () => {
  it('only strips a numeric clear-epoch suffix', () => {
    expect(remoteBaseId('sess-a#12')).toBe('sess-a');
    expect(remoteBaseId('sess-a#draft')).toBe('sess-a#draft');
  });

  it('hashes ordered role/content pairs deterministically', () => {
    const a = messageDigest([
      { role: 'user', content: 'same' },
      { role: 'assistant', content: 'reply' },
    ]);
    const b = messageDigest([
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'same' },
    ]);
    expect(a).toHaveLength(64);
    expect(a).not.toBe(b);
  });
});
