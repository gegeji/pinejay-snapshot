import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import {
  inspectWidgetScreenshot,
  publishReviewedWidget,
  requestIndependentWidgetReview,
  reviseWidget,
  widgetVisualReviewToolDefs,
  withdrawPublishedWidget,
} from './widget-visual-review.js';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  initTestSessionDb();
  process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
  process.env.NANOCLAW_WIDGET_WRITE_BEARER = 'review-bearer';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionDb();
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
  delete process.env.NANOCLAW_WIDGET_WRITE_BEARER;
});

const DESIGN_LAYER = {
  followsDirection: { answer: false, justification: 'The widget was made without a style set.' },
  resemblesRecent: { answer: false, justification: 'No recent widgets of this group were attached.' },
  advice: '',
};

const WIDGET = 'widget_00000000000000000000000000000000';
const REQUEST = `review_${'a'.repeat(32)}`;

function hostReview(result: Record<string, unknown>, options: { pending?: number; start?: Response } = {}) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  let polls = 0;
  const fetchImpl = mock(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    calls.push({ url: target, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    if (target.endsWith('/review-requests')) {
      return options.start ?? Response.json({ requestId: REQUEST, status: 'queued' }, { status: 202 });
    }
    polls += 1;
    if (polls <= (options.pending ?? 1)) return Response.json({ requestId: REQUEST, status: 'running' });
    return Response.json({ requestId: REQUEST, ...result });
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const FAST = { pollIntervalMs: 1 };

describe('widget screenshot review tools', () => {
  test('returns the fresh PNG as MCP image content with screenshot identity', async () => {
    let posted: any;
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body));
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'x-nanoclaw-screenshot-id': 'screenshot_00000000000000000000000000000000',
          'x-nanoclaw-html-revision': '3',
          'x-nanoclaw-state-version': '2',
        },
      });
    }) as unknown as typeof fetch;

    const result = await inspectWidgetScreenshot('widget_00000000000000000000000000000000', 'map-overview');
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.type).toBe('text');
    expect(JSON.stringify(result.content[0])).toContain('screenshot_00000000000000000000000000000000');
    expect(result.content[1]).toEqual(
      expect.objectContaining({ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }),
    );
    expect(posted).toEqual({ reviewKind: 'map-overview' });
  });

  test('asks the Host for a review and returns the verdict the Host recorded', async () => {
    const host = hostReview({
      status: 'completed',
      review: {
        status: 'revise',
        screenshotId: 'screenshot_host',
        revisionInstructions: 'Move the clipped final card back into row one.',
        aesthetics: { status: 'pass', justification: 'Typography and contrast remain consistently legible.' },
        designLayer: DESIGN_LAYER,
        feedback: [{ id: 'F1', kind: 'blocking', dimension: 'design', text: 'Move the clipped card back.' }],
        reopened: [],
      },
    });
    const result = await requestIndependentWidgetReview(
      { widgetId: WIDGET, reviewKind: 'map-detail' },
      { ...FAST, fetchImpl: host.fetchImpl },
    );
    expect(result.isError).toBeFalsy();
    const text = JSON.stringify(result.content);
    expect(text).toContain('REVISE required');
    expect(text).toContain('Move the clipped final card back into row one.');
    expect(text).toContain('F1 [blocking, design]');
    expect(host.calls[0]).toEqual({
      url: `http://host:3200/api/widgets/${WIDGET}/review-requests`,
      method: 'POST',
      body: { reviewKind: 'map-detail' },
    });
    expect(host.calls.slice(1).every((call) => call.url.endsWith(`/review-requests/${REQUEST}`))).toBe(true);
  });

  test('never captures, runs a reviewer or posts a verdict itself', async () => {
    const host = hostReview({ status: 'completed', review: { status: 'pass', designLayer: DESIGN_LAYER } });
    await requestIndependentWidgetReview({ widgetId: WIDGET }, { ...FAST, fetchImpl: host.fetchImpl });
    expect(host.calls.some((call) => call.url.endsWith('/visual-review'))).toBe(false);
    expect(host.calls.some((call) => call.url.endsWith('/review-screenshot'))).toBe(false);
    expect(host.calls.filter((call) => call.method === 'POST').map((call) => Object.keys(call.body))).toEqual([
      ['reviewKind'],
    ]);
    const tool = widgetVisualReviewToolDefs.find(
      (definition) => definition.tool.name === 'request_independent_widget_review',
    )!;
    expect(Object.keys((tool.tool.inputSchema as any).properties).sort()).toEqual([
      'reviewKind',
      'reviewViews',
      'widgetId',
    ]);
  });

  test('a pass returns the design advice and numbered items, and declared views go to the Host', async () => {
    const host = hostReview({
      status: 'completed',
      review: {
        status: 'pass',
        screenshotId: 'screenshot_host',
        aesthetics: { status: 'revise', justification: 'The palette is timid next to its direction.' },
        designLayer: {
          ...DESIGN_LAYER,
          resemblesRecent: { answer: true, justification: 'Same title stack and bars as the last widget.' },
          advice: 'Push the accent into the headline bar.',
        },
        feedback: [{ id: 'F3', kind: 'advice', dimension: 'designLayer', text: 'Push the bold diagonal further.' }],
      },
    });
    const views = [
      { label: 'zero', state: { discount: 0 } },
      { label: 'thirty', state: { discount: 30 } },
    ];
    const result = await requestIndependentWidgetReview(
      { widgetId: WIDGET, reviewViews: views },
      { ...FAST, fetchImpl: host.fetchImpl },
    );
    expect(host.calls[0]!.body).toEqual({ reviewKind: 'standard', reviewViews: views });
    const text = JSON.stringify(result.content);
    expect(text).toContain('passed');
    expect(text).toContain('screenshot_host');
    expect(text).toContain('does not block publishing');
    expect(text).toContain('Push the accent');
    expect(text).toContain('does not carry out the drawn style set and ruled design case');
    expect(text).toContain('resembles recent widgets: Same title stack');
    expect(text).toContain('F3 [advice, designLayer]');
    expect(text).toContain('declinedAdvice');
  });

  test('more than four views, or views on a map review, are refused without asking the Host', async () => {
    const host = hostReview({ status: 'completed', review: { status: 'pass' } });
    const five = Array.from({ length: 5 }, (_, index) => ({ label: `v${index}`, state: { v: index } }));
    expect(
      (await requestIndependentWidgetReview({ widgetId: WIDGET, reviewViews: five }, { fetchImpl: host.fetchImpl }))
        .isError,
    ).toBe(true);
    expect(
      (
        await requestIndependentWidgetReview(
          { widgetId: WIDGET, reviewKind: 'map-detail', reviewViews: [{ label: 'a', state: {} }] },
          { fetchImpl: host.fetchImpl },
        )
      ).isError,
    ).toBe(true);
    expect(host.calls).toHaveLength(0);
  });

  test('a Host-side reviewer failure fails the tool closed with its reason', async () => {
    const host = hostReview({
      status: 'failed',
      error: { code: 'REVIEW_FAILED', message: 'independent reviewer failed (rate_limit): Claude usage limit reached' },
    });
    const result = await requestIndependentWidgetReview({ widgetId: WIDGET }, { ...FAST, fetchImpl: host.fetchImpl });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain('failed closed');
    expect(text).toContain('rate_limit');
  });

  test('an unanswered review item is reported without starting a review', async () => {
    const host = hostReview(
      { status: 'completed' },
      {
        start: Response.json(
          {
            error: { code: 'FEEDBACK_RESPONSE_REQUIRED', message: 'answer F1 with revise_widget' },
            feedbackAwaitingResponse: [
              { id: 'F1', kind: 'blocking', dimension: 'copyTone', text: 'Delete the footer sentence.' },
            ],
          },
          { status: 409 },
        ),
      },
    );
    const result = await requestIndependentWidgetReview({ widgetId: WIDGET }, { ...FAST, fetchImpl: host.fetchImpl });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('F1 [blocking, copyTone]');
    expect(JSON.stringify(result.content)).toContain('feedbackResponses');
    expect(host.calls).toHaveLength(1);
  });

  test('a review already running for the widget is awaited instead of started again', async () => {
    const host = hostReview(
      { status: 'completed', review: { status: 'pass' } },
      {
        start: Response.json(
          { error: { code: 'REVIEW_IN_PROGRESS', message: 'already running' }, requestId: REQUEST },
          { status: 409 },
        ),
      },
    );
    const result = await requestIndependentWidgetReview({ widgetId: WIDGET }, { ...FAST, fetchImpl: host.fetchImpl });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('passed');
  });

  test('other Host refusals are tool errors carrying the Host message', async () => {
    const host = hostReview(
      { status: 'completed' },
      {
        start: Response.json(
          { error: { code: 'VISUAL_CONTRACT_INVALID', message: 'declare data-nanoclaw-kind' } },
          { status: 409 },
        ),
      },
    );
    const result = await requestIndependentWidgetReview({ widgetId: WIDGET }, { ...FAST, fetchImpl: host.fetchImpl });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('declare data-nanoclaw-kind');
  });

  test('a draft the Host style checks send back is reported to the author, not as a tool fault', async () => {
    const message = '色值：#123456 不在 04 期刊图版 的色值表里。 字号行高：有 12px 的字，低于下限 16px。';
    const atRequest = hostReview(
      { status: 'completed' },
      {
        start: Response.json(
          {
            error: { code: 'STYLE_CHECK_FAILED', message },
            styleChecks: [{ key: 'colorValues', passed: false, detail: '#123456 不在色值表里' }],
          },
          { status: 409 },
        ),
      },
    );
    const early = await requestIndependentWidgetReview(
      { widgetId: WIDGET },
      { ...FAST, fetchImpl: atRequest.fetchImpl },
    );
    expect(early.isError).toBeFalsy();
    expect(JSON.stringify(early.content)).toContain('not a review');
    expect(JSON.stringify(early.content)).toContain('#123456');
    expect(JSON.stringify(early.content)).toContain('12px');
    expect(atRequest.calls).toHaveLength(1);

    const atCapture = hostReview({
      status: 'failed',
      error: { code: 'STYLE_CHECK_FAILED', message: '固定纸面：画面宽 1040px，超出 900px 的纸面，内容横向溢出。' },
    });
    const late = await requestIndependentWidgetReview(
      { widgetId: WIDGET },
      { ...FAST, fetchImpl: atCapture.fetchImpl },
    );
    expect(late.isError).toBeFalsy();
    expect(JSON.stringify(late.content)).toContain('not a review');
    expect(JSON.stringify(late.content)).toContain('画面宽 1040px');
  });

  test('a widget out of reviews is told so without a review starting', async () => {
    const host = hostReview(
      { status: 'completed' },
      {
        start: Response.json(
          {
            error: {
              code: 'REVIEW_LIMIT_REACHED',
              message: 'this widget has had its 4 reviews; blocking feedback is still open: F5 (copyTone)',
            },
          },
          { status: 409 },
        ),
      },
    );
    const result = await requestIndependentWidgetReview({ widgetId: WIDGET }, { ...FAST, fetchImpl: host.fetchImpl });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('F5 (copyTone)');
    expect(host.calls).toHaveLength(1);
  });

  test('a dropped poll is retried; a lost request and the deadline fail closed', async () => {
    let polls = 0;
    const flaky = mock(async (url: string | URL) => {
      if (String(url).endsWith('/review-requests')) return Response.json({ requestId: REQUEST }, { status: 202 });
      polls += 1;
      if (polls === 1) throw new Error('socket hang up');
      return Response.json({ status: 'completed', review: { status: 'pass' } });
    });
    const recovered = await requestIndependentWidgetReview(
      { widgetId: WIDGET },
      { ...FAST, fetchImpl: flaky as unknown as typeof fetch },
    );
    expect(recovered.isError).toBeFalsy();
    expect(polls).toBe(2);

    const lost = mock(async (url: string | URL) =>
      String(url).endsWith('/review-requests')
        ? Response.json({ requestId: REQUEST }, { status: 202 })
        : Response.json(
            {
              error: {
                code: 'REVIEW_REQUEST_NOT_FOUND',
                message: 'review request not found; the Host may have restarted.',
              },
            },
            { status: 404 },
          ),
    );
    const gone = await requestIndependentWidgetReview(
      { widgetId: WIDGET },
      { ...FAST, fetchImpl: lost as unknown as typeof fetch },
    );
    expect(gone.isError).toBe(true);
    expect(JSON.stringify(gone.content)).toContain('may have restarted');

    let clock = 0;
    const stuck = hostReview({ status: 'completed' }, { pending: Number.POSITIVE_INFINITY });
    const late = await requestIndependentWidgetReview(
      { widgetId: WIDGET },
      { pollIntervalMs: 1, deadlineMs: 10, now: () => (clock += 4), fetchImpl: stuck.fetchImpl },
    );
    expect(late.isError).toBe(true);
    expect(JSON.stringify(late.content)).toContain('no result from the Host');
  });

  test('revises HTML and optional semantic state before requiring a recapture', async () => {
    const urls: string[] = [];
    globalThis.fetch = mock(async (url: string | URL) => {
      urls.push(String(url));
      return Response.json({ ok: true, version: 4 });
    }) as unknown as typeof fetch;
    const result = await reviseWidget({
      widgetId: 'widget_00000000000000000000000000000000',
      html: '<h1>Revised</h1>',
      artifactKind: 'chart',
      state: { values: [1, 2] },
    });
    expect(result.isError).toBeFalsy();
    expect(urls).toEqual([
      'http://host:3200/api/widgets/widget_00000000000000000000000000000000',
      'http://host:3200/api/widgets/widget_00000000000000000000000000000000/state',
    ]);
    expect(JSON.stringify(result.content)).toContain('stale');
  });

  test('preserves the Host-owned directed infographic contract on revision', async () => {
    const bodies: any[] = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('/html')) return Response.json({ styleSet: '{"set":"04 期刊图版"}' });
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const result = await reviseWidget({
      widgetId: 'widget_00000000000000000000000000000000',
      html: '<h1>Revised pictogram count</h1>',
      artifactKind: 'infographic',
    });
    expect(result.isError).toBeFalsy();
    expect(bodies[0].html).toContain('data-nanoclaw-style="directed"');
    expect(bodies[0].html).not.toContain('editorial-specimen');
  });

  test('surfaces a revise_widget theme-contract rejection as a soft prompt, not a tool fault', async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        { error: { code: 'THEME_TOKEN_REQUIRED', message: 'Widget HTML must use theme tokens.' } },
        { status: 400 },
      ),
    ) as unknown as typeof fetch;
    const result = await reviseWidget({
      widgetId: 'widget_00000000000000000000000000000000',
      html: '<div style="background:#fff">x</div>',
      artifactKind: 'chart',
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('must use theme tokens');
  });

  test('surfaces inspect_widget_screenshot\'s "already finalized" 409 as a soft prompt, not a tool fault', async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ error: { code: 'FINALIZED', message: 'widget is already finalized' } }, { status: 409 }),
    ) as unknown as typeof fetch;
    const result = await inspectWidgetScreenshot('widget_00000000000000000000000000000000');
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('already finalized');
  });

  test('still fails closed (isError) on a genuine screenshot rasterize failure', async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ error: { code: 'RASTERIZE_FAILED', message: 'puppeteer crashed' } }, { status: 503 }),
    ) as unknown as typeof fetch;
    const result = await inspectWidgetScreenshot('widget_00000000000000000000000000000000');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('puppeteer crashed');
  });

  const widgetId = 'widget_00000000000000000000000000000000';
  const publicationId = `pub_${'1'.repeat(32)}`;
  function mockHostPublication(publishingBearer?: string): { calls: number } {
    const counter = { calls: 0 };
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      counter.calls += 1;
      const authorization = new Headers(init?.headers).get('authorization');
      return Response.json({
        didFinalize: counter.calls === 1,
        ...(publishingBearer ? { attachmentOwner: authorization === `Bearer ${publishingBearer}` } : {}),
        publication: {
          id: publicationId,
          htmlRevision: 3,
          stateVersion: 2,
          attachmentMessageId: `msg-${publicationId}`,
        },
      });
    }) as unknown as typeof fetch;
    return counter;
  }
  function attachmentRows(): Array<{ id: string; content: string }> {
    return getOutboundDb()
      .prepare("SELECT id, content FROM messages_out WHERE kind='widget_attachment'")
      .all() as Array<{ id: string; content: string }>;
  }

  test('publishes and writes the attachment under the id the publication determines', async () => {
    process.env.NANOCLAW_SESSION_ID = 'sess_test';
    mockHostPublication();
    const result = await publishReviewedWidget({ widgetId, title: 'Reviewed chart' });
    expect(result.isError).toBeFalsy();
    const rows = attachmentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(`msg-${publicationId}`);
    expect(JSON.parse(rows[0].content)).toEqual({
      widget_id: widgetId,
      publication_id: publicationId,
      title: 'Reviewed chart',
    });
  });

  test('a failure after the Host published is repaired by a retry, with exactly one attachment', async () => {
    process.env.NANOCLAW_SESSION_ID = 'sess_test';
    const host = mockHostPublication();
    getOutboundDb().exec('ALTER TABLE messages_out RENAME TO messages_out_unavailable');
    const failed = await publishReviewedWidget({ widgetId, title: 'Reviewed chart' });
    expect(failed.isError).toBe(true);
    getOutboundDb().exec('ALTER TABLE messages_out_unavailable RENAME TO messages_out');
    expect(attachmentRows()).toHaveLength(0);

    const retried = await publishReviewedWidget({ widgetId, title: 'Reviewed chart' });
    expect(retried.isError).toBeFalsy();
    expect(JSON.stringify(retried.content)).toContain('missing chat attachment is now queued');
    const again = await publishReviewedWidget({ widgetId, title: 'A different title' });
    expect(JSON.stringify(again.content)).toContain('already queued');
    expect(host.calls).toBe(3);
    const rows = attachmentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(`msg-${publicationId}`);
    expect(JSON.parse(rows[0].content).title).toBe('Reviewed chart');
  });

  test('another session publishing the same widget gets the publication but writes no second attachment', async () => {
    const host = mockHostPublication('review-bearer');
    const first = await publishReviewedWidget({ widgetId, title: 'Reviewed chart' });
    expect(first.isError).toBeFalsy();
    expect(attachmentRows()).toHaveLength(1);

    closeSessionDb();
    initTestSessionDb();
    process.env.NANOCLAW_WIDGET_WRITE_BEARER = 'other-session-bearer';
    const other = await publishReviewedWidget({ widgetId, title: 'Reviewed chart' });
    expect(other.isError).toBeFalsy();
    expect(JSON.stringify(other.content)).toContain('already queued');
    expect(attachmentRows()).toHaveLength(0);
    expect(host.calls).toBe(2);
  });

  test('a widget out of reviews with open blocking items is reported for the user to decide, not published', async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          error: {
            code: 'REVIEW_LIMIT_BLOCKED',
            message: 'this widget has had its 4 reviews and blocking feedback is still open: F5 (copyTone)',
          },
        },
        { status: 409 },
      ),
    ) as unknown as typeof fetch;
    const result = await publishReviewedWidget({ widgetId });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('not published');
    expect(JSON.stringify(result.content)).toContain('F5 (copyTone)');
    expect(attachmentRows()).toHaveLength(0);
  });

  test('a Host answer without a publication record is an error and writes nothing', async () => {
    globalThis.fetch = mock(async () => Response.json({ didFinalize: true })) as unknown as typeof fetch;
    const result = await publishReviewedWidget({ widgetId });
    expect(result.isError).toBe(true);
    expect(attachmentRows()).toHaveLength(0);
  });

  test('registers the four non-bypassable workflow tools and withdraw', () => {
    expect(widgetVisualReviewToolDefs.map((definition) => definition.tool.name).sort()).toEqual([
      'inspect_widget_screenshot',
      'publish_reviewed_widget',
      'request_independent_widget_review',
      'revise_widget',
      'withdraw_published_widget',
    ]);
  });

  test('revise_widget sends its answers with the HTML, and publishing sends declined advice', async () => {
    const bodies: Array<{ url: string; body: any }> = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      bodies.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      if (String(url).endsWith('/finalize')) {
        return Response.json({
          didFinalize: true,
          publication: { id: 'pub_1', attachmentMessageId: 'msg-pub_1', htmlRevision: 2, stateVersion: 0 },
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    await reviseWidget({
      widgetId: 'widget_00000000000000000000000000000000',
      html: '<p>v2</p>',
      artifactKind: 'chart',
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    expect(bodies[0]!.body.feedbackResponses).toEqual([{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }]);
    await publishReviewedWidget({
      widgetId: 'widget_00000000000000000000000000000000',
      declinedAdvice: [{ id: 'F2', note: 'The headline stays ink.' }],
    });
    expect(bodies.find((entry) => entry.url.endsWith('/finalize'))!.body).toEqual({
      declinedAdvice: [{ id: 'F2', note: 'The headline stays ink.' }],
    });
  });
});

describe('publishing a rewrite takes the replaced widget\x27s image out of the chat', () => {
  const rewrite = 'widget_11111111111111111111111111111111';
  const replaced = 'widget_22222222222222222222222222222222';
  const oldImage = `msg-pub_${'2'.repeat(32)}`;
  const publication = `pub_${'3'.repeat(32)}`;

  function hostPublishesRewrite(sessionId: string | null): void {
    globalThis.fetch = mock(async () =>
      Response.json({
        didFinalize: true,
        attachmentOwner: true,
        publication: { id: publication, htmlRevision: 2, stateVersion: 0, attachmentMessageId: `msg-${publication}` },
        replaced: { widgetId: replaced, attachmentMessageId: oldImage, sessionId },
      }),
    ) as unknown as typeof fetch;
  }
  function oldImageSent(channelType: string, deliveredAt: string): void {
    getOutboundDb()
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES (?, 2, datetime(\x27now\x27), \x27widget_attachment\x27, \x27telegram:-100\x27, ?, \x27telegram:-100:7\x27, \x27{}\x27)`,
      )
      .run(oldImage, channelType);
    getInboundDb()
      .prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, \x27-100:41\x27, \x27delivered\x27, ?)`,
      )
      .run(oldImage, deliveredAt);
  }
  function deleteRows(): Array<{ id: string; channel_type: string; thread_id: string; content: string }> {
    return getOutboundDb()
      .prepare('SELECT id, channel_type, thread_id, content FROM messages_out WHERE id LIKE \x27%-delete\x27')
      .all() as Array<{ id: string; channel_type: string; thread_id: string; content: string }>;
  }

  beforeEach(() => {
    process.env.NANOCLAW_SESSION_ID = 'sess_test';
  });

  test('a recent Telegram image from this session is deleted, once across retries', async () => {
    oldImageSent('telegram', new Date(Date.now() - 60_000).toISOString());
    hostPublishesRewrite('sess_test');
    const result = await publishReviewedWidget({ widgetId: rewrite });
    expect(JSON.stringify(result.content)).toContain('being deleted from the chat');
    await publishReviewedWidget({ widgetId: rewrite });
    const rows = deleteRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: `${oldImage}-delete`, channel_type: 'telegram', thread_id: 'telegram:-100:7' });
    expect(JSON.parse(rows[0].content)).toEqual({ operation: 'delete', messageId: '-100:41' });
  });

  test('an image older than Telegram allows deleting stays, and the author is told', async () => {
    oldImageSent('telegram', '2026-01-01 00:00:00');
    hostPublishesRewrite('sess_test');
    const result = await publishReviewedWidget({ widgetId: rewrite });
    expect(JSON.stringify(result.content)).toContain('more than 48 hours ago');
    expect(deleteRows()).toHaveLength(0);
  });

  test('an image another session sent, or one on another channel, stays', async () => {
    oldImageSent('web', new Date().toISOString());
    hostPublishesRewrite('sess_test');
    expect(JSON.stringify((await publishReviewedWidget({ widgetId: rewrite })).content)).toContain('stays in the chat');
    hostPublishesRewrite('sess_other');
    expect(JSON.stringify((await publishReviewedWidget({ widgetId: rewrite })).content)).toContain('stays in the chat');
    expect(deleteRows()).toHaveLength(0);
  });
});

describe("withdrawing a published widget at the user's request", () => {
  const newest = 'widget_11111111111111111111111111111111';
  const older = 'widget_22222222222222222222222222222222';
  const recentImage = `msg-pub_${'1'.repeat(32)}`;
  const oldImage = `msg-pub_${'2'.repeat(32)}`;

  function imageSent(id: string, seq: number, deliveredAt: string): void {
    getOutboundDb()
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES (?, ?, datetime('now'), 'widget_attachment', 'telegram:-100', 'telegram', 'telegram:-100:7', '{}')`,
      )
      .run(id, seq);
    getInboundDb()
      .prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, ?, 'delivered', ?)`,
      )
      .run(id, `-100:${seq}`, deliveredAt);
  }
  function deleteRows(): Array<{ id: string; content: string }> {
    return getOutboundDb()
      .prepare("SELECT id, content FROM messages_out WHERE id LIKE '%-delete' ORDER BY id")
      .all() as Array<{ id: string; content: string }>;
  }

  beforeEach(() => {
    process.env.NANOCLAW_SESSION_ID = 'sess_test';
    process.env.NANOCLAW_AGENT_GROUP_ID = 'ag_test';
  });
  afterEach(() => {
    delete process.env.NANOCLAW_AGENT_GROUP_ID;
  });

  test('asks the Host with the group, deletes the images it still can and names the rest', async () => {
    imageSent(recentImage, 2, new Date(Date.now() - 60_000).toISOString());
    imageSent(oldImage, 4, '2026-01-01 00:00:00');
    const calls: Array<{ url: string; body: any }> = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({
        widgetIds: [newest, older],
        title: 'T',
        alreadyWithdrawn: false,
        images: [
          { widgetId: newest, attachmentMessageId: recentImage, sessionId: 'sess_test' },
          { widgetId: older, attachmentMessageId: oldImage, sessionId: 'sess_test' },
        ],
      });
    }) as unknown as typeof fetch;
    const result = await withdrawPublishedWidget({ widgetId: older });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      { url: `http://host:3200/api/widgets/${older}/withdraw`, body: { agentGroupId: 'ag_test' } },
    ]);
    const text = JSON.stringify(result.content);
    expect(text).toContain(`Withdrew ${newest}, ${older}`);
    expect(text).toContain('1 chat image(s) are being deleted');
    expect(text).toContain('more than 48 hours ago');
    const rows = deleteRows();
    expect(rows.map((row) => row.id)).toEqual([`${recentImage}-delete`]);
    expect(JSON.parse(rows[0].content)).toEqual({ operation: 'delete', messageId: '-100:2' });
    await withdrawPublishedWidget({ widgetId: older });
    expect(deleteRows()).toHaveLength(1);
  });

  test('a draft or a widget of another group is reported, not a tool fault', async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ error: { code: 'NOT_PUBLISHED', message: 'widget is still a draft' } }, { status: 409 }),
    ) as unknown as typeof fetch;
    const result = await withdrawPublishedWidget({ widgetId: newest });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('was not withdrawn');
    expect(deleteRows()).toHaveLength(0);
  });
});
