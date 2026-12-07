import { describe, it, expect } from 'bun:test';

import {
  decideResultDelivery,
  decidePostLoopNotice,
  type ResultDeliverySnapshot,
  type PostLoopNoticeSnapshot,
  type DeliveryDecision,
  type PostLoopNoticeDecision,
} from './delivery-decision.js';
import type { ProviderEvent } from '../shared/providers/types.js';

type ResultEvent = Extract<ProviderEvent, { type: 'result' }>;

function resultEvent(overrides: Partial<ResultEvent> = {}): ResultEvent {
  return { type: 'result', text: null, ...overrides };
}

const BASE_RESULT_SNAPSHOT: ResultDeliverySnapshot = {
  suppressNow: false,
  hasFirstOutboundId: false,
  hasVisibleOutboundSinceTurnStart: false,
  lastErrorMessage: null,
  visibleRowsFirstId: null,
  extensionSuppression: null,
  duplicateOutboundId: null,
};

function resultSnapshot(overrides: Partial<ResultDeliverySnapshot> = {}): ResultDeliverySnapshot {
  return { ...BASE_RESULT_SNAPSHOT, ...overrides };
}

const BASE_POST_LOOP_SNAPSHOT: PostLoopNoticeSnapshot = {
  suppressNow: false,
  hasFirstOutboundId: false,
  hasVisibleOutboundSinceTurnStart: false,
  lastErrorMessage: null,
  failureNoticeSent: false,
};

function postLoopSnapshot(overrides: Partial<PostLoopNoticeSnapshot> = {}): PostLoopNoticeSnapshot {
  return { ...BASE_POST_LOOP_SNAPSHOT, ...overrides };
}

describe('decideResultDelivery', () => {
  const rows: Array<{
    name: string;
    snapshot: ResultDeliverySnapshot;
    event: ResultEvent;
    expected: DeliveryDecision;
  }> = [
    {
      name: 'aa1d24d5: budget/billing isError result delivers verbatim',
      snapshot: resultSnapshot(),
      event: resultEvent({ text: 'Monthly spending limit of $500 reached.', isError: true }),
      expected: { kind: 'deliver-error-verbatim', text: 'Monthly spending limit of $500 reached.' },
    },
    {
      name: 'codex parity: a codex-originated isError result (same event shape as claude) also delivers verbatim',
      snapshot: resultSnapshot(),
      event: resultEvent({ text: 'context length exceeded — reduce input or start a new session', isError: true }),
      expected: {
        kind: 'deliver-error-verbatim',
        text: 'context length exceeded — reduce input or start a new session',
      },
    },
    {
      name: 'isError text on a suppressed/silent task falls through to silent, not verbatim delivery',
      snapshot: resultSnapshot({ suppressNow: true }),
      event: resultEvent({ text: 'Monthly spending limit of $500 reached.', isError: true }),
      expected: { kind: 'silent', text: 'Monthly spending limit of $500 reached.' },
    },

    {
      name: 'extension suppressed the final text — the first visible row stays the first writer',
      snapshot: resultSnapshot({
        visibleRowsFirstId: 'earlier-plain-reply',
        extensionSuppression: { owner: 'learning', reason: 'card already sent' },
        duplicateOutboundId: null,
      }),
      event: resultEvent({ text: '模型自己的收尾评论，与练习卡片文字不同' }),
      expected: {
        kind: 'suppress-by-extension',
        firstOutboundId: 'earlier-plain-reply',
        owner: 'learning',
        reason: 'card already sent',
      },
    },
    {
      name: 'extension suppression is checked before the duplicate dedupe',
      snapshot: resultSnapshot({
        extensionSuppression: { owner: 'learning', reason: 'card already sent' },
        duplicateOutboundId: 'dup-row',
      }),
      event: resultEvent({ text: 'commentary' }),
      expected: {
        kind: 'suppress-by-extension',
        firstOutboundId: null,
        owner: 'learning',
        reason: 'card already sent',
      },
    },

    {
      name: '59c849cb: final-result text byte-matches a send_message row this turn — deduped',
      snapshot: resultSnapshot({ duplicateOutboundId: 'send-msg-row' }),
      event: resultEvent({ text: '这看起来像甲老师一早占位，等他说清楚再判断。' }),
      expected: { kind: 'dedupe-outbound', firstOutboundId: 'send-msg-row' },
    },
    {
      name: '59c849cb: a distinct final reply after a send_message ack is not deduped',
      snapshot: resultSnapshot(),
      event: resultEvent({ text: '完整判断：先确认是不是只是去听一下。' }),
      expected: { kind: 'dispatch', text: '完整判断：先确认是不是只是去听一下。' },
    },

    {
      name: '2d6d8cc0/8c4b61a8 boundary: unknown-destination normalization is out of decision-layer scope — decision is still dispatch',
      snapshot: resultSnapshot(),
      event: resultEvent({ text: '<message to="unknown:telegram:someone-else">leak?</message>' }),
      expected: { kind: 'dispatch', text: '<message to="unknown:telegram:someone-else">leak?</message>' },
    },

    {
      name: 'pure silent task: suppressed turn with real non-error text is dropped, not dispatched',
      snapshot: resultSnapshot({ suppressNow: true }),
      event: resultEvent({ text: 'No instructions provided.' }),
      expected: { kind: 'silent', text: 'No instructions provided.' },
    },

    {
      name: '714cc0a2: empty result after an MCP-tool reply (visible outbound already written) — no false notice',
      snapshot: resultSnapshot({ hasVisibleOutboundSinceTurnStart: true }),
      event: resultEvent({ text: null }),
      expected: { kind: 'none' },
    },
    {
      name: '80b1bb51: empty result after a notification already set firstOutboundId — no false notice',
      snapshot: resultSnapshot({ hasFirstOutboundId: true }),
      event: resultEvent({ text: null }),
      expected: { kind: 'none' },
    },
    {
      name: 'faceb42a: genuinely empty result with no visible outbound anywhere — notice surfaces with the captured error detail',
      snapshot: resultSnapshot({ lastErrorMessage: 'request failed (code 402): quote_exceeded' }),
      event: resultEvent({ text: null }),
      expected: { kind: 'empty-turn-notice', detail: 'request failed (code 402): quote_exceeded' },
    },
    {
      name: 'empty result with no error event captured at all — notice uses the generic fallback detail',
      snapshot: resultSnapshot(),
      event: resultEvent({ text: null }),
      expected: { kind: 'empty-turn-notice', detail: 'the model returned no output' },
    },
    {
      name: 'empty result on a suppressed/silent task — no notice (suppression invariant)',
      snapshot: resultSnapshot({ suppressNow: true }),
      event: resultEvent({ text: null }),
      expected: { kind: 'none' },
    },
  ];

  it.each(rows.map((r) => [r.name, r.snapshot, r.event, r.expected] as const))(
    '%s',
    (_name, snapshot, event, expected) => {
      expect(decideResultDelivery(snapshot, event)).toEqual(expected);
    },
  );

  it('is pure: the same snapshot+event produce the same decision on repeated calls, and neither is mutated', () => {
    const snapshot = Object.freeze(resultSnapshot({ lastErrorMessage: 'request failed (code 402): quote_exceeded' }));
    const event = Object.freeze(resultEvent({ text: null }));

    const first = decideResultDelivery(snapshot, event);
    const second = decideResultDelivery(snapshot, event);
    const third = decideResultDelivery(snapshot, event);

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(snapshot.lastErrorMessage).toBe('request failed (code 402): quote_exceeded');
    expect(event.text).toBeNull();
  });
});

describe('decidePostLoopNotice', () => {
  const rows: Array<{ name: string; snapshot: PostLoopNoticeSnapshot; expected: PostLoopNoticeDecision }> = [
    {
      name: 'faceb42a: stream closed on a provider error with nothing delivered — notice surfaces',
      snapshot: postLoopSnapshot({ lastErrorMessage: 'connect ECONNREFUSED 127.0.0.1:443' }),
      expected: { kind: 'empty-turn-notice', detail: 'connect ECONNREFUSED 127.0.0.1:443' },
    },
    {
      name: '714cc0a2: stream closed on error after a visible MCP-tool reply — no false notice',
      snapshot: postLoopSnapshot({
        lastErrorMessage: 'connect ECONNREFUSED 127.0.0.1:443',
        hasVisibleOutboundSinceTurnStart: true,
      }),
      expected: { kind: 'none' },
    },
    {
      name: 'stream closed on error after firstOutboundId was already set — no false notice',
      snapshot: postLoopSnapshot({
        lastErrorMessage: 'connect ECONNREFUSED 127.0.0.1:443',
        hasFirstOutboundId: true,
      }),
      expected: { kind: 'none' },
    },
    {
      name: 'suppressed/silent task, stream closed on error — no notice',
      snapshot: postLoopSnapshot({ lastErrorMessage: 'connect ECONNREFUSED 127.0.0.1:443', suppressNow: true }),
      expected: { kind: 'none' },
    },
    {
      name: 'stream closed with no error event ever captured — no notice',
      snapshot: postLoopSnapshot(),
      expected: { kind: 'none' },
    },
    {
      name: 'a notice already sent this turn — not duplicated',
      snapshot: postLoopSnapshot({
        lastErrorMessage: 'connect ECONNREFUSED 127.0.0.1:443',
        failureNoticeSent: true,
      }),
      expected: { kind: 'none' },
    },
  ];

  it.each(rows.map((r) => [r.name, r.snapshot, r.expected] as const))('%s', (_name, snapshot, expected) => {
    expect(decidePostLoopNotice(snapshot)).toEqual(expected);
  });

  it('is pure: the same snapshot produces the same decision on repeated calls, and is not mutated', () => {
    const snapshot = Object.freeze(postLoopSnapshot({ lastErrorMessage: 'connect ECONNREFUSED 127.0.0.1:443' }));

    const first = decidePostLoopNotice(snapshot);
    const second = decidePostLoopNotice(snapshot);

    expect(second).toEqual(first);
    expect(snapshot.lastErrorMessage).toBe('connect ECONNREFUSED 127.0.0.1:443');
  });
});
