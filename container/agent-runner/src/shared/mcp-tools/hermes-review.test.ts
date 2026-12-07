import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import {
  handlePublishReview,
  publishReview,
  type PublishReviewInput,
  reviewBundleSection,
  reviewThreadMessages,
  submitReviewRun,
} from './hermes-review.js';
import { resultText } from './test-helpers.js';

function emitted(): Array<{ content: string }> {
  return getOutboundDb().prepare("SELECT content FROM messages_out WHERE kind = 'system'").all() as Array<{
    content: string;
  }>;
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? '').join('');
}

describe('publish_review', () => {
  beforeEach(() => initTestSessionDb());
  afterEach(() => closeSessionDb());

  it('emits one hermes_review_publish action carrying the run id and items', async () => {
    const items: PublishReviewInput['items'] = [
      { kind: 'open_loop', pattern_key: 'x-y', title: 't', body: 'b', evidence: [{ quote: 'abcd' }] },
    ];
    const result = await handlePublishReview({ run_id: '20261019-020000', items });
    expect(result.isError).toBeFalsy();
    expect(emitted().map((row) => JSON.parse(row.content))).toEqual([
      { action: 'hermes_review_publish', run_id: '20261019-020000', items },
    ]);
  });

  it('refuses a missing run id or an empty submission without emitting', async () => {
    const malformed = await publishReview.handler({ run_id: 'today', items: [{}] });
    expect(malformed.isError).toBe(true);
    expect(resultText(malformed)).toContain('Invalid arguments for publish_review: items.0');
    expect((await handlePublishReview({ run_id: '20261019-020000', items: [] })).isError).toBe(true);
    expect(emitted()).toEqual([]);
  });
});

describe('review read and submit tools', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let calls: Array<{ url: string; auth: string | null; body: unknown }>;
  let reply: { status: number; body: unknown };

  beforeEach(() => {
    calls = [];
    reply = { status: 200, body: { ok: true, text: '## Chronicle\n\n- None', rows: 1, truncated: false } };
    process.env.NANOCLAW_HOST_HERMES_REVIEW_URL = 'http://gateway.test:3001/hermes-review';
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'bearer-1';
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get('authorization'), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...env };
  });

  it('reads the evidence only through the Host review service, with the container bearer', async () => {
    const result = await reviewBundleSection.handler(
      { run_id: '20261025-015931', section: 'Chronicle', offset: 0, path: '/etc/passwd' },
      {} as never,
    );
    expect(text(result)).toBe('## Chronicle\n\n- None');
    await reviewThreadMessages.handler({ run_id: '20261025-015931', thread_id: 'cc-41', from_index: 30 }, {} as never);
    expect(calls).toEqual([
      {
        url: 'http://gateway.test:3001/hermes-review/bundle-section',
        auth: 'Bearer bearer-1',
        body: { run_id: '20261025-015931', section: 'Chronicle', offset: 0 },
      },
      {
        url: 'http://gateway.test:3001/hermes-review/thread-messages',
        auth: 'Bearer bearer-1',
        body: { run_id: '20261025-015931', thread_id: 'cc-41', from_index: 30 },
      },
    ]);
  });

  it("passes the Host's refusal of a run record back with its issues", async () => {
    reply = {
      status: 400,
      body: {
        ok: false,
        error: 'run record refused',
        issues: ['candidate 1: cites threads not read with review_thread_messages: cx-17'],
      },
    };
    const result = await submitReviewRun.handler(
      { run_id: '20261025-015931', candidates: [], conclusion: 'x' },
      {} as never,
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('cites threads not read with review_thread_messages: cx-17');
  });

  it('is unavailable in a container without the Hermes review service', async () => {
    delete process.env.NANOCLAW_HOST_HERMES_REVIEW_URL;
    const result = await reviewBundleSection.handler({ run_id: '20261025-015931' }, {} as never);
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});
