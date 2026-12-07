import { describe, it, expect, beforeEach } from 'vitest';
import {
  applyInflowGuards,
  __resetInflowGuardStateForTest,
  ATTACHMENT_SIZE_LIMIT_BYTES,
  ATTACHMENT_RATE_LIMIT_PER_WINDOW,
  ATTACHMENT_RATE_WINDOW_MS,
} from './inflow-guard.js';

const SESSION = 'sess-test';

function attachment(dataBytes: number, mime = 'image/jpeg', name = 'photo.jpg') {
  return {
    type: 'image',
    name,
    mime_type: mime,
    data: Buffer.alloc(dataBytes, 0x42).toString('base64'),
  };
}

function content(...atts: ReturnType<typeof attachment>[]) {
  return JSON.stringify({ text: 'hi', attachments: atts });
}

describe('applyInflowGuards', () => {
  beforeEach(() => {
    __resetInflowGuardStateForTest();
  });

  it('passes small attachments through unchanged', () => {
    const result = applyInflowGuards(SESSION, 'm1', content(attachment(1024)));
    expect(result.rejections).toEqual([]);
    const parsed = JSON.parse(result.content);
    expect(parsed.attachments).toHaveLength(1);
  });

  it('rejects oversized single attachment, replaces with placeholder', () => {
    const oversized = ATTACHMENT_SIZE_LIMIT_BYTES + 1024;
    const result = applyInflowGuards(SESSION, 'm1', content(attachment(oversized)));
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0].reason).toBe('size');
    expect(result.rejections[0].observed).toBeGreaterThanOrEqual(oversized);
    expect(result.rejections[0].limit).toBe(ATTACHMENT_SIZE_LIMIT_BYTES);
    const parsed = JSON.parse(result.content);
    expect(parsed.attachments).toHaveLength(0);
    expect(parsed.text).toBe('hi');
  });

  it('mixed batch: keeps small, drops oversized', () => {
    const result = applyInflowGuards(
      SESSION,
      'm1',
      content(attachment(1024), attachment(ATTACHMENT_SIZE_LIMIT_BYTES + 1024), attachment(2048)),
    );
    expect(result.rejections).toHaveLength(1);
    const parsed = JSON.parse(result.content);
    expect(parsed.attachments).toHaveLength(2);
  });

  it('rejects beyond rate limit within window', () => {
    let rejections = 0;
    for (let i = 0; i < ATTACHMENT_RATE_LIMIT_PER_WINDOW + 5; i++) {
      const r = applyInflowGuards(SESSION, `m${i}`, content(attachment(512)));
      rejections += r.rejections.filter((rj) => rj.reason === 'rate').length;
    }
    expect(rejections).toBe(5);
  });

  it('rate window slides — old timestamps drop out', () => {
    for (let i = 0; i < ATTACHMENT_RATE_LIMIT_PER_WINDOW; i++) {
      applyInflowGuards(SESSION, `m${i}`, content(attachment(512)));
    }
    const now = Date.now();
    const future = now + ATTACHMENT_RATE_WINDOW_MS + 1000;
    const r = applyInflowGuards(SESSION, 'm-late', content(attachment(512)), future);
    expect(r.rejections).toEqual([]);
  });

  it('rate limit is per-session — different sessions independent', () => {
    for (let i = 0; i < ATTACHMENT_RATE_LIMIT_PER_WINDOW; i++) {
      applyInflowGuards('sess-A', `mA${i}`, content(attachment(512)));
    }
    const r = applyInflowGuards('sess-B', 'mB1', content(attachment(512)));
    expect(r.rejections).toEqual([]);
  });

  it('returns content unchanged when no attachments present', () => {
    const c = JSON.stringify({ text: 'no attachments' });
    const result = applyInflowGuards(SESSION, 'm1', c);
    expect(result.content).toBe(c);
    expect(result.rejections).toEqual([]);
  });

  it('returns content unchanged when content not parseable as JSON', () => {
    const result = applyInflowGuards(SESSION, 'm1', 'not json');
    expect(result.content).toBe('not json');
    expect(result.rejections).toEqual([]);
  });
});
