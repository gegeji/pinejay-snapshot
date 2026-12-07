import { beforeEach, describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { Buffer } from 'node:buffer';

import { createWidget as insertWidget, getStyleDraw, getWidget, publishWidget } from './db.js';
import { handleWidgetRequest, type WidgetRouteContext } from './routes.js';
import { pngSize, WidgetReviewRequests, type RunDesignCaseRuler, type RunReviewer } from './review-requests.js';
import {
  runIndependentReviewAgent,
  type IndependentReview,
  type ReviewAgentInput,
  type ModelIdentity,
  type ReviewerCredential,
} from './reviewer.js';
import { styleSet, type StyleChoice } from './style-sets/catalog.js';
import type { DesignCaseRulings } from './style-sets/design-case.js';
import { describeStyleSetForPrompt } from './style-sets/design-case.js';
import { variantSample } from './style-sets/present.js';
import { ruledTestDraw, styledTestHtml, TEST_DESIGN_CASE, TEST_RULINGS } from './test-helpers.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const BEARER = 'container-bearer-test';
const OUTLET = 'http://127.0.0.1:3001/claude-oauth';

const pass = { status: 'pass' as const, justification: 'The rendered capture is clear, accurate and legible.' };
const DESIGN_LAYER = {
  followsDirection: { answer: true, justification: 'The capture carries out the drawn set and its ruled case.' },
  resemblesRecent: { answer: false, justification: 'No recent widgets of this group were attached.' },
  advice: '',
};

function passingAnswer(overrides: Partial<IndependentReview> = {}): IndependentReview {
  return {
    design: pass,
    informationAccuracy: pass,
    aesthetics: pass,
    kindClassification: {
      observedKind: 'interactive',
      matchesDeclaredKind: true,
      justification: 'The rendered interaction matches the declared interactive kind.',
    },
    styleCompliance: {
      status: 'pass',
      almaLikeComposition: false,
      justification: 'The composition does not use the frozen card-grid grammar.',
    },
    copyTone: { status: 'pass', justification: 'Labels state the finding; no disclaimer footer is visible.' },
    designLayer: DESIGN_LAYER,
    revisionInstructions: '',
    feedback: [],
    priorFeedbackChecks: [],
    ...overrides,
  };
}

const copyRevise = {
  copyTone: { status: 'revise' as const, justification: 'The footer reads 教学假设，非实测 under the chart.' },
  revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
  feedback: [{ dimension: 'copyTone' as const, text: 'Delete the footer sentence 教学假设，非实测.' }],
};

let ctx: WidgetRouteContext;
let requests: WidgetReviewRequests;
let reviewerCalls: Array<{ input: ReviewAgentInput; credential: ReviewerCredential }>;
let answer: (input: ReviewAgentInput) => Promise<IndependentReview>;
let shots: string[];
let rulerCalls: Array<Parameters<RunDesignCaseRuler>[0]>;
let rule: (input: Parameters<RunDesignCaseRuler>[0]) => Promise<DesignCaseRulings>;

let authorOf: (bearer: string | undefined) => ModelIdentity | null;

function useRequests(options: { runReviewer?: RunReviewer; maxConcurrent?: number; reviewerBaseUrl?: string } = {}) {
  requests = new WidgetReviewRequests({
    reviewerBaseUrl: 'reviewerBaseUrl' in options ? options.reviewerBaseUrl : OUTLET,
    resolveAuthor: (bearer) => authorOf(bearer),
    maxConcurrent: options.maxConcurrent,
    captureScale: 2,
    runDesignCaseRuler: async (input) => {
      rulerCalls.push(input);
      return rule(input);
    },
    runReviewer:
      options.runReviewer ??
      (async (input, { credential }) => {
        reviewerCalls.push({ input, credential });
        return answer(input);
      }),
  });
  ctx.reviewRequests = requests;
}

beforeEach(() => {
  const db = new BetterSqlite3(migratedCentralDbImage());
  shots = [];
  reviewerCalls = [];
  rulerCalls = [];
  answer = async () => passingAnswer();
  rule = async () => TEST_RULINGS;
  authorOf = (bearer) => (bearer === BEARER ? { route: 'claude-oauth', model: 'claude-opus-5-5' } : null);
  ctx = {
    db,
    dashboardSecret: undefined,
    publicUrlBase: 'http://localhost:3200',
    logSendPrompt: () => {},
    rasterize: async (url: string) => {
      shots.push(url);
      return Buffer.from(url);
    },
    routeWidgetPrompt: async () => true,
    getWidgetPromptStatus: async () => ({ status: 'idle', requestedAt: null }),
    writeAuth: (authorization) => authorization === `Bearer ${BEARER}`,
    requireVisualReview: true,
  };
  useRequests();
});

function call(method: string, url: string, body?: unknown, auth: string | undefined = `Bearer ${BEARER}`) {
  return handleWidgetRequest(ctx, { method, url, body, authorization: auth });
}

const GROUP = 'group-synthetic';

function contracted(html: string): string {
  return `<div data-nanoclaw-contract="1" data-nanoclaw-kind="interactive" data-nanoclaw-style="interactive-control" style="display:contents">${html}</div>`;
}

async function createWidget(
  html = '<p>Synthetic draft</p>',
  initialState?: unknown,
  choice?: StyleChoice,
): Promise<string> {
  const created = await call('POST', '/api/widgets', {
    agentGroupId: GROUP,
    html: styledTestHtml(html, { choice }),
    directionId: ruledTestDraw(ctx.db, GROUP, choice),
    ...(initialState !== undefined ? { initialState } : {}),
  });
  expect(created.status).toBe(201);
  return (created.body as { id: string }).id;
}

function createUnstyledWidget(html: string, initialState?: unknown): string {
  return insertWidget(ctx.db, {
    agentGroupId: GROUP,
    html: contracted(html),
    artifactKind: 'interactive',
    initialState,
  }).id;
}

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function styleCheckRows(id: string): Array<{ passed: number; html_revision: number; results_json: string }> {
  return ctx.db
    .prepare('SELECT passed, html_revision, results_json FROM widget_style_checks WHERE widget_id=? ORDER BY rowid')
    .all(id) as Array<{ passed: number; html_revision: number; results_json: string }>;
}

async function reviewToEnd(id: string, body: Record<string, unknown> = {}) {
  const started = await call('POST', `/api/widgets/${id}/review-requests`, body);
  expect(started.status).toBe(202);
  const requestId = (started.body as { requestId: string }).requestId;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const polled = await call('GET', `/api/widgets/${id}/review-requests/${requestId}`);
    expect(polled.status).toBe(200);
    const status = polled.body as { status: string };
    if (status.status === 'completed' || status.status === 'failed') return polled.body as any;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('review request did not settle');
}

function reviewRows(id: string): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM widget_visual_reviews WHERE widget_id=?').get(id) as { n: number })
    .n;
}

describe('a container bearer cannot write a review', () => {
  test('a forged passing verdict posted with the container bearer is refused and publishing stays blocked', async () => {
    const id = await createWidget();
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    expect(shot.status).toBe(200);
    const forged = await call('POST', `/api/widgets/${id}/visual-review`, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      ...passingAnswer(),
    });
    expect(forged.status).toBe(403);
    expect((forged.body as any).error.code).toBe('REVIEW_VERDICT_HOST_ONLY');
    expect((forged.body as any).error.message).toContain('written by the Host only');
    expect(reviewRows(id)).toBe(0);

    const publish = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(publish.status).toBe(409);
    expect((publish.body as any).error.code).toBe('VISUAL_REVIEW_REQUIRED');
  });

  test('a forged "implemented" check is refused and the blocking item stays open', async () => {
    const id = await createWidget('<p>Footer: 教学假设，非实测</p>');
    answer = async () => passingAnswer(copyRevise);
    const first = await reviewToEnd(id);
    expect(first.review.status).toBe('revise');
    expect(first.review.feedback.map((item: any) => item.id)).toEqual(['F1']);

    const revised = await call('PATCH', `/api/widgets/${id}`, {
      html: styledTestHtml('<p>Footer: source line only</p>'),
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    expect(revised.status).toBe(200);
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const forged = await call('POST', `/api/widgets/${id}/visual-review`, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      ...passingAnswer({
        priorFeedbackChecks: [{ id: 'F1', outcome: 'implemented', justification: 'The footer line is gone now.' }],
      }),
    });
    expect(forged.status).toBe(403);
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM widget_feedback_checks').get() as { n: number }).n).toBe(0);
    expect(reviewRows(id)).toBe(1);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(409);
  });

  test('a review request body cannot carry verdict fields into the record', async () => {
    const id = await createWidget();
    answer = async () => passingAnswer(copyRevise);
    const result = await reviewToEnd(id, { ...passingAnswer(), screenshotId: 'screenshot_forged' });
    expect(result.review.status).toBe('revise');
    expect(result.review.screenshotId).not.toBe('screenshot_forged');
  });

  test('asking for or reading a review needs a live container bearer', async () => {
    const id = await createWidget();
    expect((await call('POST', `/api/widgets/${id}/review-requests`, {}, '')).status).toBe(401);
    expect((await call('POST', `/api/widgets/${id}/review-requests`, {}, 'Bearer stale')).status).toBe(401);
    const started = await call('POST', `/api/widgets/${id}/review-requests`, {});
    const requestId = (started.body as any).requestId;
    expect((await call('GET', `/api/widgets/${id}/review-requests/${requestId}`, undefined, '')).status).toBe(401);
  });
});

describe('Host-run independent review', () => {
  test('the Host captures, runs the reviewer through the claude-oauth outlet and records a pass that publishes', async () => {
    const id = await createWidget();
    const result = await reviewToEnd(id);
    expect(result.status).toBe('completed');
    expect(result.review.status).toBe('pass');
    expect(reviewRows(id)).toBe(1);

    expect(reviewerCalls).toHaveLength(1);
    const { input, credential } = reviewerCalls[0]!;
    expect(credential).toEqual({ baseUrl: OUTLET, bearer: BEARER });
    expect(input.widgetId).toBe(id);
    expect(input.reviewKind).toBe('standard');
    expect(input.png.toString()).toContain(`/widget/${id}?mode=review&theme=light`);
    expect(input.darkPng).toBeUndefined();
    expect(input.contract).toEqual(expect.objectContaining({ kind: 'interactive', style: 'interactive-control' }));
    expect(input.feedbackToCheck).toEqual([]);

    const publish = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(publish.status).toBe(200);
    expect((publish.body as any).publication.reviewId).toBe(result.review.id);
  });

  test('a theme-following palette gets a dark capture and declared views their own captures', async () => {
    const palette =
      '<style>:root{--w-paper:light-dark(#faf8f5,#1a1815);--w-ink:light-dark(#2a2520,#e8e3dd);' +
      '--w-ink-muted:light-dark(#5a5550,#b8b3ad);--w-rule:light-dark(#8a8580,#6a6560);--w-accent:light-dark(#b03020,#e07060)}</style>' +
      '<p style="color:var(--w-ink)">Discount</p>';
    const id = createUnstyledWidget(palette, { discount: 0 });
    const result = await reviewToEnd(id, {
      reviewViews: [
        { label: 'zero', state: { discount: 0 } },
        { label: 'thirty', state: { discount: 30 } },
      ],
    });
    expect(result.review.status).toBe('pass');
    const { input } = reviewerCalls[0]!;
    expect(input.darkPng?.toString()).toContain('theme=dark');
    expect(input.views?.map((view) => view.label)).toEqual(['zero', 'thirty']);
    expect(input.views?.every((view) => view.png.toString().includes('stateSnapshot='))).toBe(true);
    expect(result.review.darkScreenshotId).toMatch(/^screenshot_/);
    expect(result.review.viewScreenshotIds).toHaveLength(2);
    expect((await call('GET', `/api/widgets/${id}/state`)).body).toEqual({ state: { discount: 0 }, version: 1 });
  });

  test('more than four views, or views on a map review, are refused before any capture', async () => {
    const id = await createWidget('<p>x</p>', { v: 0 });
    const five = Array.from({ length: 5 }, (_, index) => ({ label: `v${index}`, state: { v: index } }));
    const tooMany = await call('POST', `/api/widgets/${id}/review-requests`, { reviewViews: five });
    expect(tooMany.status).toBe(400);
    expect((tooMany.body as any).error.code).toBe('INVALID_REVIEW_VIEW');
    const onMap = await call('POST', `/api/widgets/${id}/review-requests`, {
      reviewKind: 'map-detail',
      reviewViews: [{ label: 'a', state: {} }],
    });
    expect(onMap.status).toBe(400);
    expect(shots).toHaveLength(0);
    expect(reviewerCalls).toHaveLength(0);
  });

  test('unanswered items stop the request before the reviewer runs; answered ones reach it for checking', async () => {
    const id = await createWidget('<p>Footer: 教学假设，非实测</p>');
    answer = async () => passingAnswer(copyRevise);
    await reviewToEnd(id);
    expect(reviewerCalls).toHaveLength(1);

    const blocked = await call('POST', `/api/widgets/${id}/review-requests`, {});
    expect(blocked.status).toBe(409);
    expect((blocked.body as any).error.code).toBe('FEEDBACK_RESPONSE_REQUIRED');
    expect((blocked.body as any).feedbackAwaitingResponse.map((item: any) => item.id)).toEqual(['F1']);
    expect(reviewerCalls).toHaveLength(1);

    await call('PATCH', `/api/widgets/${id}`, {
      html: styledTestHtml('<p>Footer: source line only</p>'),
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    answer = async (input) =>
      passingAnswer({
        priorFeedbackChecks: (input.feedbackToCheck ?? []).map((item) => ({
          id: item.id,
          outcome: 'implemented' as const,
          justification: 'The footer now names only the source.',
        })),
      });
    const second = await reviewToEnd(id);
    expect(reviewerCalls[1]!.input.feedbackToCheck?.map((item) => item.id)).toEqual(['F1']);
    expect(second.review.status).toBe('pass');
    expect(
      (ctx.db.prepare('SELECT outcome FROM widget_feedback_checks').all() as Array<{ outcome: string }>).map(
        (row) => row.outcome,
      ),
    ).toEqual(['implemented']);
  });

  test('a blocking item checked not implemented makes the review revise and reopens it', async () => {
    const id = await createWidget('<p>Footer: 教学假设</p>');
    answer = async () => passingAnswer(copyRevise);
    await reviewToEnd(id);
    await call('PATCH', `/api/widgets/${id}`, {
      html: styledTestHtml('<p>Footer: 教学假设 still</p>'),
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    answer = async () =>
      passingAnswer({
        priorFeedbackChecks: [
          { id: 'F1', outcome: 'not_implemented', justification: 'The footer sentence is still there.' },
        ],
      });
    const second = await reviewToEnd(id);
    expect(second.review.status).toBe('revise');
    expect(second.review.reopened).toEqual(['F1']);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(409);
  });

  test('a reviewer failure fails the request closed and records nothing', async () => {
    const id = await createWidget();
    answer = async () => {
      throw new Error('independent reviewer failed (rate_limit): Claude usage limit reached');
    };
    const result = await reviewToEnd(id);
    expect(result.status).toBe('failed');
    expect(result.error.message).toContain('rate_limit');
    expect(reviewRows(id)).toBe(0);
    expect(reviewerCalls).toHaveLength(1);
    expect(((await call('POST', `/api/widgets/${id}/finalize`, {})).body as any).error.code).toBe(
      'VISUAL_REVIEW_REQUIRED',
    );
  });

  function sdkAnswering(result: Record<string, unknown>): RunReviewer {
    return (input, { reviewer, credential, signal }) =>
      runIndependentReviewAgent(input, {
        reviewer,
        credential,
        signal,
        timeoutMs: 5000,
        env: process.env,
        queryImpl: ((params: any) =>
          (async function* () {
            for await (const _message of params.prompt);
            yield { type: 'result', subtype: 'success', is_error: false, ...result };
          })()) as never,
      });
  }

  test.each([
    ['no structured output', { result: JSON.stringify(passingAnswer()) }],
    ['an undeclared field', { structured_output: { ...passingAnswer(), approved: true } }],
    [
      'an enum value outside the schema',
      { structured_output: { ...passingAnswer(), design: { status: 'ok', justification: pass.justification } } },
    ],
    [
      'a justification below the minimum length',
      { structured_output: { ...passingAnswer(), informationAccuracy: { status: 'pass', justification: 'ok' } } },
    ],
  ])('a successful SDK result with %s fails the review and records nothing', async (_label, result) => {
    authorOf = () => ({ route: 'codex-oauth', model: 'gpt-6.1-sol' });
    useRequests({ runReviewer: sdkAnswering(result) });
    const id = await createWidget();
    const outcome = await reviewToEnd(id);
    expect(outcome.status).toBe('failed');
    expect(reviewRows(id)).toBe(0);
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM widget_review_feedback').get() as { n: number }).n).toBe(0);
    const publish = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(publish.status).toBe(409);
    expect((publish.body as any).error.code).toBe('VISUAL_REVIEW_REQUIRED');
  });

  test('a schema-valid SDK result is recorded through the same path', async () => {
    authorOf = () => ({ route: 'codex-oauth', model: 'gpt-6.1-sol' });
    useRequests({ runReviewer: sdkAnswering({ structured_output: passingAnswer() }) });
    const id = await createWidget();
    expect((await reviewToEnd(id)).review.status).toBe('pass');
    expect(reviewRows(id)).toBe(1);
  });

  test('without the outlet address the default reviewer fails before starting Claude', async () => {
    requests = new WidgetReviewRequests({
      resolveAuthor: () => ({ route: 'codex-oauth', model: 'gpt-6.1-sol' }),
    });
    ctx.reviewRequests = requests;
    const id = await createWidget();
    const result = await reviewToEnd(id);
    expect(result.status).toBe('failed');
    expect(result.error.message).toContain('no Claude credential');
    expect(reviewRows(id)).toBe(0);
  });

  test('an answer the Host rejects is not recorded', async () => {
    const id = await createWidget();
    answer = async () => passingAnswer({ feedback: [{ dimension: 'design', text: 'Increase the title weight now.' }] });
    const result = await reviewToEnd(id);
    expect(result.status).toBe('failed');
    expect(reviewRows(id)).toBe(0);
  });

  test('a draft changed during the review fails the request as stale', async () => {
    const id = await createWidget();
    answer = async () => {
      await call('PATCH', `/api/widgets/${id}`, { html: styledTestHtml('<p>Changed mid-review</p>') });
      return passingAnswer();
    };
    const result = await reviewToEnd(id);
    expect(result.status).toBe('failed');
    expect(result.error.code).toBe('VISUAL_REVIEW_STALE');
    expect(reviewRows(id)).toBe(0);
  });

  test('one request per widget at a time, and at most the configured reviewers run at once', async () => {
    const releases: Array<() => void> = [];
    let running = 0;
    let peak = 0;
    useRequests({
      maxConcurrent: 2,
      runReviewer: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => releases.push(resolve));
        running -= 1;
        return passingAnswer();
      },
    });
    const ids = [await createWidget('<p>a</p>'), await createWidget('<p>b</p>'), await createWidget('<p>c</p>')];
    const started = await Promise.all(ids.map((id) => call('POST', `/api/widgets/${id}/review-requests`, {})));
    expect(started.map((response) => response.status)).toEqual([202, 202, 202]);
    const again = await call('POST', `/api/widgets/${ids[0]}/review-requests`, {});
    expect(again.status).toBe(409);
    expect((again.body as any).error.code).toBe('REVIEW_IN_PROGRESS');
    expect((again.body as any).requestId).toBe((started[0]!.body as any).requestId);

    const waitFor = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    };
    await waitFor(() => releases.length === 2);
    const third = requests.get(ids[2]!, (started[2]!.body as any).requestId);
    expect(third?.status).toBe('queued');
    while (releases.length > 0 || running > 0) {
      releases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(peak).toBe(2);
    for (const [index, id] of ids.entries()) {
      await waitFor(() => requests.get(id, (started[index]!.body as any).requestId)?.status === 'completed');
      expect(requests.get(id, (started[index]!.body as any).requestId)?.status).toBe('completed');
    }
  });

  test('stopping the service aborts a running review without recording it', async () => {
    let signalSeen: AbortSignal | undefined;
    useRequests({
      runReviewer: (_input, { signal }) => {
        signalSeen = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('independent reviewer was stopped')));
        });
      },
    });
    const id = await createWidget();
    const started = await call('POST', `/api/widgets/${id}/review-requests`, {});
    const requestId = (started.body as any).requestId;
    for (let attempt = 0; attempt < 100 && !signalSeen; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    requests.close();
    for (let attempt = 0; attempt < 100 && requests.get(id, requestId)?.status !== 'failed'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(requests.get(id, requestId)?.status).toBe('failed');
    expect(reviewRows(id)).toBe(0);
  });

  test('an unknown request id answers 404 with a hint to ask again', async () => {
    const id = await createWidget();
    const missing = await call('GET', `/api/widgets/${id}/review-requests/review_${'0'.repeat(32)}`);
    expect(missing.status).toBe(404);
    expect((missing.body as any).error.code).toBe('REVIEW_REQUEST_NOT_FOUND');
  });
});

describe('the Host style checks before a review', () => {
  test('a widget that fails a static check is sent back at once: the run is recorded and nothing is captured', async () => {
    const id = await createWidget('<p style="font-size: 12px">注</p>');
    const refused = await call('POST', `/api/widgets/${id}/review-requests`, {});
    expect(refused.status).toBe(409);
    expect((refused.body as any).error.code).toBe('STYLE_CHECK_FAILED');
    expect((refused.body as any).error.message).toContain('字号行高');
    const results = (refused.body as any).styleChecks as Array<{ key: string; passed: boolean }>;
    expect(results).toHaveLength(8);
    expect(results.filter((result) => !result.passed).map((result) => result.key)).toEqual(['typeSize']);
    expect(styleCheckRows(id)).toEqual([expect.objectContaining({ passed: 0, html_revision: 1 })]);
    expect(shots).toEqual([]);
    expect(reviewerCalls).toEqual([]);
    expect(reviewRows(id)).toBe(0);
  });

  test('a capture wider than the paper fails the request before any reviewer, and a fitting one goes on', async () => {
    const id = await createWidget();
    let size = png(2400, 1000);
    ctx.rasterize = async (url) => {
      shots.push(url);
      return url.includes('mode=review') ? size : Buffer.from(url);
    };
    const wide = await reviewToEnd(id);
    expect(wide.status).toBe('failed');
    expect(wide.error.code).toBe('STYLE_CHECK_FAILED');
    expect(wide.error.message).toContain('画面宽 1200px');
    expect(reviewerCalls).toEqual([]);
    expect(reviewRows(id)).toBe(0);
    expect(shots.filter((url) => url.includes('/widget/style-'))).toEqual([]);

    size = png(1720, 1000);
    const fitting = await reviewToEnd(id);
    expect(fitting.status).toBe('completed');
    expect(reviewerCalls).toHaveLength(1);
    expect(styleCheckRows(id).map((row) => row.passed)).toEqual([0, 1]);
  });

  test('a portrait set whose capture leaves its aspect range is sent back', async () => {
    const choice: StyleChoice = { styleSetId: 'thepaper', variantId: null, category: 'ranking-grouping' };
    const created = await call('POST', '/api/widgets', {
      agentGroupId: GROUP,
      html: variantSample(styleSet('thepaper'), null),
      directionId: ruledTestDraw(ctx.db, GROUP, choice),
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    answer = async () =>
      passingAnswer({
        kindClassification: {
          observedKind: 'infographic',
          matchesDeclaredKind: true,
          justification: 'The capture is a ranked infographic as declared.',
        },
      });
    ctx.rasterize = async (url) => (url.includes('mode=review') ? png(1720, 1720) : Buffer.from(url));
    const square = await reviewToEnd(id);
    expect(square.error.code).toBe('STYLE_CHECK_FAILED');
    expect(square.error.message).toContain('高宽比 1.00');
    expect(reviewerCalls).toEqual([]);
    expect(pngSize(png(1720, 2236))).toEqual({ width: 1720, height: 2236 });
    ctx.rasterize = async (url) => (url.includes('mode=review') ? png(1720, 2236) : Buffer.from(url));
    expect((await reviewToEnd(id)).status).toBe('completed');
  });
});

describe('what the reviewer of a style-set widget receives', () => {
  test('the set, the ruled case, the rendered sample and sketch, and recent published work', async () => {
    const choice: StyleChoice = { styleSetId: 'journal', variantId: 'two-stacked', category: 'function-relation' };
    const earlier = await createWidget('<p>Earlier</p>', undefined, choice);
    publishWidget(ctx.db, earlier);
    const id = await createWidget('<p>Synthetic draft</p>', undefined, choice);
    const drawId = getWidget(ctx.db, id)!.style!.drawId;
    await reviewToEnd(id);
    const { input } = reviewerCalls[0]!;
    expect(input.styleSet).toBe(describeStyleSetForPrompt(styleSet('journal'), '两个面板上下排'));
    expect(input.designCase).toEqual({
      conclusion: { text: TEST_DESIGN_CASE.conclusion, ruling: TEST_RULINGS.conclusion },
      boldMove: { ...TEST_DESIGN_CASE.boldMove, ruling: TEST_RULINGS.boldMove },
      requests: [{ ...TEST_DESIGN_CASE.requests[0], ruling: TEST_RULINGS.requests[0] }],
    });
    expect(input.samplePng?.toString()).toBe('http://localhost:3200/widget/style-sets/journal?variant=two-stacked');
    expect(input.sketchPng?.toString()).toBe(`http://localhost:3200/widget/style-sketches/${drawId}`);
    expect(input.recentPngs?.map((buffer) => buffer.toString())).toEqual([
      expect.stringContaining(`/widget/${earlier}?mode=rasterize`),
    ]);
  });

  test('a widget made before style sets is reviewed without a set, sample or sketch', async () => {
    const id = createUnstyledWidget('<p>Legacy</p>');
    await reviewToEnd(id);
    const { input } = reviewerCalls[0]!;
    expect(input.styleSet).toBeUndefined();
    expect(input.designCase).toBeUndefined();
    expect(input.samplePng).toBeUndefined();
    expect(input.sketchPng).toBeUndefined();
    expect(styleCheckRows(id)).toEqual([]);
  });

  test('a published style-set widget shows its set and the Host checks on its page', async () => {
    const id = await createWidget();
    await reviewToEnd(id);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(200);
    const page = String((await call('GET', `/widget/${id}`)).body);
    expect(page).toContain('交互图，04 期刊图版');
    expect(page).toContain('href="/widget/style-sets/journal"');
    expect(page).toContain(TEST_DESIGN_CASE.conclusion);
    expect(page).toContain('<h3 class="wr-sub">Host 校验</h3>');
    expect(page).toContain('Host 校验通过');
  });
});

describe('the review limit', () => {
  const copyItems = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      dimension: 'copyTone' as const,
      text: `Delete footer sentence number ${index + 1} under the chart.`,
    }));
  const adviceItems = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      dimension: 'aesthetics' as const,
      text: `Let accent number ${index + 1} reach the headline figure.`,
    }));
  const checkedImplemented = (input: ReviewAgentInput) =>
    passingAnswer({
      priorFeedbackChecks: (input.feedbackToCheck ?? []).map((item) => ({
        id: item.id,
        outcome: 'implemented' as const,
        justification: 'The footer now names only the source.',
      })),
    });

  test('a widget with or without a style set gets four reviews and the fifth request is refused', async () => {
    for (const id of [await createWidget(), createUnstyledWidget('<p>Legacy</p>')]) {
      for (let review = 0; review < 4; review += 1) expect((await reviewToEnd(id)).status).toBe('completed');
      const fifth = await call('POST', `/api/widgets/${id}/review-requests`, {});
      expect(fifth.status).toBe(409);
      expect((fifth.body as any).error.code).toBe('REVIEW_LIMIT_REACHED');
      expect(reviewRows(id)).toBe(4);
    }
    expect(reviewerCalls).toHaveLength(8);
  });

  test('a round with more than three blocking items or more than five advice items is not recorded', async () => {
    const id = await createWidget('<p>Footer: 教学假设，非实测</p>');
    answer = async () => passingAnswer({ ...copyRevise, feedback: copyItems(4) });
    const blocking = await reviewToEnd(id);
    expect(blocking.status).toBe('failed');
    expect(blocking.error.message).toContain('at most 3 blocking');

    answer = async () => passingAnswer({ feedback: adviceItems(6) });
    const advice = await reviewToEnd(id);
    expect(advice.status).toBe('failed');
    expect(advice.error.message).toContain('at most 5 advice');
    expect(reviewRows(id)).toBe(0);

    answer = async () => passingAnswer({ ...copyRevise, feedback: [...copyItems(3), ...adviceItems(5)] });
    const full = await reviewToEnd(id);
    expect(full.status).toBe('completed');
    expect(full.review.feedback).toHaveLength(8);
  });

  test('after the fourth review open blocking items stop publishing and the author is told to ask the user', async () => {
    const id = await createWidget('<p>Footer: 教学假设，非实测</p>');
    for (let review = 0; review < 3; review += 1) expect((await reviewToEnd(id)).status).toBe('completed');
    answer = async () => passingAnswer(copyRevise);
    expect((await reviewToEnd(id)).review.status).toBe('revise');

    const refused = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(refused.status).toBe(409);
    expect((refused.body as any).error.code).toBe('REVIEW_LIMIT_BLOCKED');
    expect((refused.body as any).error.message).toContain('F1');
    expect((refused.body as any).error.message).toContain('wait for the user');

    const request = await call('POST', `/api/widgets/${id}/review-requests`, {});
    expect((request.body as any).error.code).toBe('REVIEW_LIMIT_REACHED');
    expect((request.body as any).error.message).toContain('F1');

    await call('PATCH', `/api/widgets/${id}`, {
      html: styledTestHtml('<p>Footer: source line only</p>'),
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    const afterRevision = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect((afterRevision.body as any).error.code).toBe('REVIEW_LIMIT_BLOCKED');
    expect(getWidget(ctx.db, id)!.status).toBe('draft');
  });

  test('a fourth review without blocking items publishes as usual', async () => {
    const id = await createWidget('<p>Footer: 教学假设，非实测</p>');
    answer = async () => passingAnswer(copyRevise);
    await reviewToEnd(id);
    await call('PATCH', `/api/widgets/${id}`, {
      html: styledTestHtml('<p>Footer: source line only</p>'),
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    answer = async (input) => checkedImplemented(input);
    for (let review = 0; review < 3; review += 1) expect((await reviewToEnd(id)).review.status).toBe('pass');
    expect(reviewRows(id)).toBe(4);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(200);
  });
});

describe('the design case and its ruling', () => {
  const DESIGN_CASE = {
    conclusion: '价格上限压在均衡价以下时，差额就是短缺。',
    boldMove: { what: '把短缺画成两线之间的一段', where: 'b 面板上限价那条线上', why: '结论直接成为一段距离' },
    requests: [] as Array<{ type: string; detail: string }>,
    sketchHtml: '<div style="width:400px;height:200px;border:1px solid #A1A1AA"></div>',
  };
  const approve = { approved: true, reply: '照这样做，图能画出来。' };
  const TEST_RULINGS_NONE: DesignCaseRulings = { conclusion: approve, boldMove: approve, requests: [] };

  beforeEach(() => {
    rule = async () => TEST_RULINGS_NONE;
  });

  function inSet(drawn: any): string {
    return styledTestHtml('<p>x</p>', {
      choice: {
        styleSetId: drawn.styleSet.id,
        variantId: drawn.styleSet.variable?.drawn?.id ?? null,
        category: drawn.category,
      },
    });
  }

  async function draw(seed: string, category = 'function-relation') {
    const drawn = await call('POST', '/api/widgets/directions', {
      agentGroupId: GROUP,
      seed,
      topic: '价格上限',
      category,
    });
    expect(drawn.status).toBe(200);
    return drawn.body as any;
  }

  async function submit(directionId: string, designCase: unknown = DESIGN_CASE) {
    return call('POST', `/api/widgets/directions/${directionId}/design-case`, { agentGroupId: GROUP, designCase });
  }

  async function ruled(directionId: string) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const polled = (await call('GET', `/api/widgets/directions/${directionId}?agentGroupId=${GROUP}`)).body as any;
      if (polled.designCase.status !== 'ruling') return polled;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error('design case was not ruled');
  }

  test('a submitted case is ruled by the other family, after which the widget can be made', async () => {
    const drawn = await draw('toolu_case_flow_1');
    expect(drawn.designCase).toEqual({ status: 'awaiting' });
    const early = await call('POST', '/api/widgets', {
      agentGroupId: GROUP,
      html: styledTestHtml('<p>x</p>'),
      directionId: drawn.directionId,
    });
    expect((early.body as any).error.code).toBe('DESIGN_CASE_NOT_RULED');

    const submitted = await submit(drawn.directionId);
    expect(submitted.status).toBe(202);
    expect((submitted.body as any).designCase).toEqual({ status: 'ruling' });
    const after = await ruled(drawn.directionId);
    expect(after.designCase.status).toBe('ruled');
    expect(after.designCase.rulings).toEqual(TEST_RULINGS_NONE);
    expect(after.designCase.ruledBy).toEqual({ route: 'codex-oauth', model: expect.stringMatching(/^gpt-/) });

    expect(rulerCalls).toHaveLength(1);
    const input = rulerCalls[0]!;
    expect(input.set.id).toBe('journal');
    expect(input.redrawPossible).toBe(false);
    expect(input.samplePng.toString()).toMatch(/\/widget\/style-sets\/journal(\?variant=[a-z-]+)?$/);
    expect(input.sketchPng.toString()).toBe(`http://localhost:3200/widget/style-sketches/${drawn.directionId}`);

    const created = await call('POST', '/api/widgets', {
      agentGroupId: GROUP,
      html: inSet(drawn),
      directionId: drawn.directionId,
    });
    expect(created.status).toBe(201);
    const widget = getWidget(ctx.db, (created.body as any).id)!;
    expect(widget.style).toEqual({
      styleSetId: 'journal',
      variantId: drawn.styleSet.variable.drawn?.id ?? null,
      category: 'function-relation',
      drawId: drawn.directionId,
    });
    expect(widget.designCase).toMatchObject({
      designCase: { conclusion: DESIGN_CASE.conclusion },
      rulings: TEST_RULINGS_NONE,
      ruledBy: after.designCase.ruledBy,
    });
  });

  test('a ruled case cannot be submitted again, and an invalid case is refused before any ruling', async () => {
    const drawn = await draw('toolu_case_twice');
    const invalid = await submit(drawn.directionId, { ...DESIGN_CASE, conclusion: '短' });
    expect(invalid.status).toBe(400);
    expect((invalid.body as any).error.code).toBe('DESIGN_CASE_INVALID');
    expect(rulerCalls).toEqual([]);

    expect((await submit(drawn.directionId)).status).toBe(202);
    await ruled(drawn.directionId);
    const again = await submit(drawn.directionId, { ...DESIGN_CASE, conclusion: '另一句结论，图也能画出来。' });
    expect(again.status).toBe(409);
    expect((again.body as any).error.code).toBe('DESIGN_CASE_ALREADY_RULED');
    expect(getStyleDraw(ctx.db, drawn.directionId)!.designCase!.conclusion).toBe(DESIGN_CASE.conclusion);
  });

  test('a second, different case while the first is being ruled is refused', async () => {
    let release: () => void = () => {};
    rule = () =>
      new Promise((resolve) => {
        release = () => resolve(TEST_RULINGS_NONE);
      });
    const drawn = await draw('toolu_case_second');
    expect((await submit(drawn.directionId)).status).toBe(202);
    const second = await submit(drawn.directionId, { ...DESIGN_CASE, conclusion: '另一句结论，图也能画出来。' });
    expect(second.status).toBe(409);
    expect((second.body as any).error.code).toBe('DESIGN_CASE_ALREADY_SUBMITTED');
    release();
    await ruled(drawn.directionId);
    expect(getStyleDraw(ctx.db, drawn.directionId)!.designCase!.conclusion).toBe(DESIGN_CASE.conclusion);
  });

  test('a failed ruling is reported and the same case can be sent again to retry it', async () => {
    rule = async () => {
      throw new Error('design case reviewer failed (rate_limit)');
    };
    const drawn = await draw('toolu_case_retry');
    await submit(drawn.directionId);
    const failed = await ruled(drawn.directionId);
    expect(failed.designCase.status).toBe('failed');
    expect(failed.designCase.error.message).toContain('rate_limit');
    rule = async () => TEST_RULINGS_NONE;
    expect((await submit(drawn.directionId)).status).toBe(202);
    expect((await ruled(drawn.directionId)).designCase.status).toBe('ruled');
  });

  test('a granted redraw draws another suited set; the old draw can no longer make a widget', async () => {
    const withRedraw = { ...DESIGN_CASE, requests: [{ type: 'redraw', detail: '这一套画不出流程的先后。' }] };
    rule = async () => ({ conclusion: approve, boldMove: approve, requests: [approve] });
    const drawn = await draw('toolu_case_redraw', 'process-structure');
    await submit(drawn.directionId, withRedraw);
    const after = await ruled(drawn.directionId);
    expect(rulerCalls[0]!.redrawPossible).toBe(true);
    expect(after.redraw).toBeDefined();
    expect(after.redraw.redrawOf).toBe(drawn.directionId);
    expect(after.redraw.styleSet.id).not.toBe(drawn.styleSet.id);
    expect(['blueprint', 'journal']).toContain(after.redraw.styleSet.id);
    expect(after.redraw.designCase).toEqual({ status: 'awaiting' });

    const old = await call('POST', '/api/widgets', {
      agentGroupId: GROUP,
      html: styledTestHtml('<p>x</p>'),
      directionId: drawn.directionId,
    });
    expect((old.body as any).error.code).toBe('DIRECTION_REDRAWN');
    expect((old.body as any).error.message).toContain(after.redraw.directionId);

    const second = await submit(after.redraw.directionId, withRedraw);
    expect(second.status).toBe(400);
    expect((second.body as any).error.code).toBe('DESIGN_CASE_INVALID');
    expect((await submit(after.redraw.directionId)).status).toBe(202);
    await ruled(after.redraw.directionId);
    expect(rulerCalls).toHaveLength(2);
    expect(rulerCalls[1]!.redrawPossible).toBe(false);
  });

  test('a redraw granted where no other set suits the category becomes a rejection', async () => {
    const withRedraw = { ...DESIGN_CASE, requests: [{ type: 'redraw', detail: '这一套画不出函数的形状。' }] };
    rule = async () => ({ conclusion: approve, boldMove: approve, requests: [approve] });
    const drawn = await draw('toolu_case_no_redraw');
    await submit(drawn.directionId, withRedraw);
    const after = await ruled(drawn.directionId);
    expect(after.redraw).toBeUndefined();
    expect(after.designCase.rulings.requests[0].approved).toBe(false);
    expect(after.designCase.rulings.requests[0].reply).toContain('不能重抽');
    const created = await call('POST', '/api/widgets', {
      agentGroupId: GROUP,
      html: inSet(drawn),
      directionId: drawn.directionId,
    });
    expect(created.status).toBe(201);
  });
});

describe('cross-family review', () => {
  function recordedModels(id: string) {
    return ctx.db
      .prepare(
        'SELECT reviewer_route, reviewer_model, author_route, author_model FROM widget_visual_reviews WHERE widget_id=?',
      )
      .get(id);
  }

  test('a Claude author is reviewed by GPT, and the review records both', async () => {
    const seen: string[] = [];
    useRequests({
      runReviewer: async (input, { reviewer }) => {
        seen.push(`${reviewer.route}:${reviewer.model}`);
        return answer(input);
      },
    });
    const id = await createWidget();
    expect((await reviewToEnd(id)).review.status).toBe('pass');
    expect(seen).toEqual(['codex-oauth:gpt-6.1-sol']);
    expect(recordedModels(id)).toEqual({
      reviewer_route: 'codex-oauth',
      reviewer_model: 'gpt-6.1-sol',
      author_route: 'claude-oauth',
      author_model: 'claude-opus-5-5',
    });
  });

  test('a GPT author is reviewed by Claude Opus', async () => {
    authorOf = () => ({ route: 'codex-api', model: 'gpt-6-luna' });
    const seen: string[] = [];
    useRequests({
      runReviewer: async (input, { reviewer }) => {
        seen.push(`${reviewer.route}:${reviewer.model}`);
        return answer(input);
      },
    });
    const id = await createWidget();
    expect((await reviewToEnd(id)).review.status).toBe('pass');
    expect(seen).toEqual(['claude-oauth:claude-opus-5-5']);
    expect(recordedModels(id)).toMatchObject({ reviewer_route: 'claude-oauth', author_route: 'codex-api' });
  });

  test('an unknown author route fails the review before any capture or reviewer run', async () => {
    authorOf = () => null;
    const id = await createWidget();
    const result = await reviewToEnd(id);
    expect(result.status).toBe('failed');
    expect(result.error.code).toBe('REVIEWER_ROUTE_UNKNOWN');
    expect(reviewerCalls).toHaveLength(0);
    expect(shots).toHaveLength(0);
    expect(reviewRows(id)).toBe(0);
  });

  test('without a codex-oauth outlet address the default GPT reviewer fails closed and records nothing', async () => {
    requests = new WidgetReviewRequests({
      reviewerBaseUrl: OUTLET,
      resolveAuthor: () => ({ route: 'claude-oauth', model: 'claude-opus-5-5' }),
    });
    ctx.reviewRequests = requests;
    const id = await createWidget();
    const result = await reviewToEnd(id);
    expect(result.status).toBe('failed');
    expect(result.error.message).toContain('no ChatGPT credential');
    expect(reviewRows(id)).toBe(0);
    expect(((await call('POST', `/api/widgets/${id}/finalize`, {})).body as any).error.code).toBe(
      'VISUAL_REVIEW_REQUIRED',
    );
  });
});
