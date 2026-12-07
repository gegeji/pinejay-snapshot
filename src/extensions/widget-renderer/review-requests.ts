import { randomBytes } from 'node:crypto';

import {
  getStyleDraw,
  getWidget,
  listRecentStyles,
  recordDesignCaseRulings,
  recordStyleCheckRun,
  recordStyleDraw,
} from './db.js';
import { log } from '../../shared/log.js';
import {
  captureReviewScreenshot,
  publishedWidgetPng,
  recordHostReview,
  reviewContext,
  type WidgetReviewKind,
  type WidgetReviewRequestRunner,
  type WidgetReviewRequestStatus,
  type WidgetRouteContext,
} from './routes.js';
import {
  chooseReviewer,
  runIndependentReviewAgent,
  type FeedbackToCheck,
  type IndependentReview,
  type ModelIdentity,
  type ReviewAgentInput,
  type ReviewerCredential,
  type ReviewerRoute,
} from './reviewer.js';
import { analyzeWidgetVisualContract } from './visual-contract-validation.js';
import { CATEGORY_STYLE_SETS, drawStyle, findVariant, STYLE_HISTORY_WINDOW, styleSet } from './style-sets/catalog.js';
import { describeFailedChecks, failedChecks, runStyleChecks, type StyleCaptureSize } from './style-sets/checks.js';
import {
  grantedRedraw,
  runDesignCaseRuling,
  type DesignCase,
  type DesignCaseRulings,
} from './style-sets/design-case.js';
import type { DesignCaseRulingStatus } from './routes.js';

const DARK_REVIEW_THEME = 'dark';

export const MAX_CONCURRENT_REVIEWS = 2;
export const REVIEW_RESULT_RETENTION_MS = 15 * 60 * 1000;
const MAX_RETAINED_REQUESTS = 200;

export type RunReviewer = (
  input: ReviewAgentInput,
  options: {
    reviewer: ModelIdentity & { route: ReviewerRoute };
    credential: ReviewerCredential;
    signal: AbortSignal;
  },
) => Promise<IndependentReview>;

export type RunDesignCaseRuler = (
  input: Parameters<typeof runDesignCaseRuling>[0],
  options: {
    reviewer: ModelIdentity & { route: ReviewerRoute };
    credential: ReviewerCredential;
    signal: AbortSignal;
  },
) => Promise<DesignCaseRulings>;

function captureScaleOf(env: Record<string, string | undefined>): number {
  return Math.min(4, Math.max(1, Number(env.NANOCLAW_WIDGET_SCALE) || 2));
}

export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

interface ReviewRequest {
  id: string;
  widgetId: string;
  status: WidgetReviewRequestStatus;
  finishedAt: number | null;
  abort: AbortController;
}

class ReviewFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function hostError(response: { status: number; body: unknown }, fallback: string): ReviewFailure {
  const error = (response.body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof error?.code === 'string' ? error.code : 'REVIEW_FAILED';
  const message = typeof error?.message === 'string' ? error.message : `${fallback} (${response.status})`;
  return new ReviewFailure(code, message);
}

export interface WidgetReviewRequestsOptions {
  reviewerBaseUrl?: string;
  codexReviewerBaseUrl?: string;
  egressProxy?: () => string | undefined;
  resolveAuthor?: (bearer: string | undefined) => ModelIdentity | null;
  reviewerEnv?: () => Record<string, string | undefined>;
  runReviewer?: RunReviewer;
  runDesignCaseRuler?: RunDesignCaseRuler;
  captureScale?: number;
  maxConcurrent?: number;
  now?: () => number;
}

export class WidgetReviewRequests implements WidgetReviewRequestRunner {
  private readonly requests = new Map<string, ReviewRequest>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;
  private readonly runReviewer: RunReviewer;
  private readonly runDesignCaseRuler: RunDesignCaseRuler;
  private readonly rulings = new Map<
    string,
    { status: DesignCaseRulingStatus; finishedAt: number | null; abort: AbortController }
  >();
  private readonly samplePngs = new Map<string, Buffer>();
  private readonly maxConcurrent: number;
  private readonly now: () => number;

  constructor(private readonly options: WidgetReviewRequestsOptions = {}) {
    this.runReviewer =
      options.runReviewer ??
      ((input, { reviewer, credential, signal }) =>
        runIndependentReviewAgent(input, {
          reviewer,
          credential,
          codexBaseUrl: options.codexReviewerBaseUrl,
          egressProxy: options.egressProxy?.(),
          signal,
          env: options.reviewerEnv?.() ?? {},
        }));
    this.runDesignCaseRuler =
      options.runDesignCaseRuler ??
      ((input, { reviewer, credential, signal }) =>
        runDesignCaseRuling(input, {
          reviewer,
          credential,
          codexBaseUrl: options.codexReviewerBaseUrl,
          egressProxy: options.egressProxy?.(),
          signal,
          env: options.reviewerEnv?.() ?? {},
        }));
    this.maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_REVIEWS;
    this.now = options.now ?? Date.now;
  }

  start(input: Parameters<WidgetReviewRequestRunner['start']>[0]): { requestId: string; started: boolean } {
    this.prune();
    for (const request of this.requests.values()) {
      if (request.widgetId === input.widgetId && request.finishedAt === null) {
        return { requestId: request.id, started: false };
      }
    }
    const id = `review_${randomBytes(16).toString('hex')}`;
    const request: ReviewRequest = {
      id,
      widgetId: input.widgetId,
      status: { requestId: id, status: 'queued' },
      finishedAt: null,
      abort: new AbortController(),
    };
    this.requests.set(id, request);
    void this.execute(request, input);
    return { requestId: id, started: true };
  }

  get(widgetId: string, requestId: string): WidgetReviewRequestStatus | null {
    this.prune();
    const request = this.requests.get(requestId);
    return request && request.widgetId === widgetId ? request.status : null;
  }

  startDesignCaseRuling(input: { ctx: WidgetRouteContext; drawId: string; bearer: string | undefined }): void {
    const current = this.rulings.get(input.drawId);
    if (current && current.finishedAt === null) return;
    const job = {
      status: { status: 'queued' } as DesignCaseRulingStatus,
      finishedAt: null as number | null,
      abort: new AbortController(),
    };
    this.rulings.set(input.drawId, job);
    void (async () => {
      try {
        await this.acquire(job.abort.signal);
        try {
          job.status = { status: 'running' };
          await this.rule(input, job.abort.signal);
          this.rulings.delete(input.drawId);
        } finally {
          this.release();
        }
      } catch (error) {
        const failure =
          error instanceof ReviewFailure
            ? error
            : new ReviewFailure('DESIGN_CASE_RULING_FAILED', (error as Error).message);
        job.status = { status: 'failed', error: { code: failure.code, message: failure.message } };
        log.warn('widget design case ruling failed', {
          drawId: input.drawId,
          code: failure.code,
          err: failure.message,
        });
      } finally {
        job.finishedAt = this.now();
      }
    })();
  }

  designCaseRulingStatus(drawId: string): DesignCaseRulingStatus | null {
    return this.rulings.get(drawId)?.status ?? null;
  }

  private async rule(
    input: { ctx: WidgetRouteContext; drawId: string; bearer: string | undefined },
    signal: AbortSignal,
  ) {
    const { ctx, drawId } = input;
    const draw = getStyleDraw(ctx.db, drawId);
    if (!draw?.designCase) throw new ReviewFailure('DESIGN_CASE_MISSING', 'no design case to rule on');
    if (draw.rulings) return;
    const author = this.options.resolveAuthor?.(input.bearer) ?? null;
    if (!author) {
      throw new ReviewFailure(
        'REVIEWER_ROUTE_UNKNOWN',
        "the author's runtime route is unknown, so no reviewer from the other model family can be chosen",
      );
    }
    const reviewer = chooseReviewer(author);
    const set = styleSet(draw.styleSetId);
    const samplePng = await this.samplePng(ctx, draw.styleSetId, draw.variantId);
    const sketchPng = await ctx.rasterize(`${ctx.publicUrlBase}/widget/style-sketches/${draw.id}`);
    if (signal.aborted) throw new ReviewFailure('REVIEW_STOPPED', 'the Widget service stopped during the ruling');
    const redrawPossible = draw.redrawOf === null && CATEGORY_STYLE_SETS[draw.category].length > 1;
    const credential: ReviewerCredential = { baseUrl: this.options.reviewerBaseUrl, bearer: input.bearer };
    let rulings = await this.runDesignCaseRuler(
      {
        topic: draw.topic,
        category: draw.category,
        set,
        variantLabel: findVariant(set, draw.variantId)?.label ?? null,
        designCase: draw.designCase,
        redrawPossible,
        samplePng,
        sketchPng,
      },
      { reviewer, credential, signal },
    );
    if (signal.aborted) throw new ReviewFailure('REVIEW_STOPPED', 'the Widget service stopped during the ruling');
    if (!redrawPossible) rulings = refuseRedraw(draw.designCase, rulings);
    const ruled = recordDesignCaseRulings(ctx.db, draw.id, rulings, reviewer);
    if (ruled.designCase && ruled.rulings && grantedRedraw(ruled.designCase, ruled.rulings)) {
      recordStyleDraw(ctx.db, {
        agentGroupId: draw.agentGroupId,
        seed: `${draw.seed}:redraw`,
        topic: draw.topic,
        redrawOf: draw.id,
        draw: () =>
          drawStyle({
            category: draw.category,
            recent: listRecentStyles(ctx.db, draw.agentGroupId, STYLE_HISTORY_WINDOW, { excludeDrawId: draw.id }),
            seed: `${draw.seed}:redraw`,
            exclude: [draw.styleSetId],
          }),
      });
    }
  }

  private async samplePng(ctx: WidgetRouteContext, setId: string, variantId: string | null): Promise<Buffer> {
    const key = `${setId}:${variantId ?? ''}`;
    const cached = this.samplePngs.get(key);
    if (cached) return cached;
    const png = await ctx.rasterize(
      `${ctx.publicUrlBase}/widget/style-sets/${setId}${variantId ? `?variant=${encodeURIComponent(variantId)}` : ''}`,
    );
    this.samplePngs.set(key, png);
    return png;
  }

  close(): void {
    for (const request of this.requests.values()) {
      if (request.finishedAt === null) request.abort.abort();
    }
    for (const job of this.rulings.values()) {
      if (job.finishedAt === null) job.abort.abort();
    }
    for (const release of this.waiting.splice(0)) release();
  }

  private async execute(request: ReviewRequest, input: Parameters<WidgetReviewRequestRunner['start']>[0]) {
    try {
      await this.acquire(request.abort.signal);
      try {
        request.status = { requestId: request.id, status: 'running' };
        const review = await this.review(request, input);
        request.status = { requestId: request.id, status: 'completed', review };
      } finally {
        this.release();
      }
    } catch (error) {
      const failure =
        error instanceof ReviewFailure ? error : new ReviewFailure('REVIEW_FAILED', (error as Error).message);
      request.status = {
        requestId: request.id,
        status: 'failed',
        error: { code: failure.code, message: failure.message },
      };
      log.warn('widget independent review failed', {
        widgetId: request.widgetId,
        requestId: request.id,
        code: failure.code,
        err: failure.message,
      });
    } finally {
      request.finishedAt = this.now();
    }
  }

  private async review(request: ReviewRequest, input: Parameters<WidgetReviewRequestRunner['start']>[0]) {
    const { ctx, widgetId } = input;
    const signal = request.abort.signal;
    const author = this.options.resolveAuthor?.(input.bearer) ?? null;
    if (!author) {
      throw new ReviewFailure(
        'REVIEWER_ROUTE_UNKNOWN',
        "the author's runtime route is unknown, so no reviewer from the other model family can be chosen",
      );
    }
    const reviewer = chooseReviewer(author);
    const capture = async (body: unknown, what: string) => {
      if (signal.aborted) throw new ReviewFailure('REVIEW_STOPPED', 'the Widget service stopped during the review');
      const response = await captureReviewScreenshot(ctx, widgetId, body);
      if (response.status !== 200 || !Buffer.isBuffer(response.body)) throw hostError(response, what);
      const id = response.headers?.['x-nanoclaw-screenshot-id'];
      if (!id) throw new ReviewFailure('REVIEW_FAILED', `${what} omitted its review identity`);
      return { id, png: response.body };
    };
    const main = await capture({ reviewKind: input.reviewKind }, 'host screenshot review failed');
    const widget = getWidget(ctx.db, widgetId);
    if (!widget || widget.deletedAt != null) throw new ReviewFailure('DELETED', 'widget was deleted');
    let sampleAndSketch: { samplePng: Buffer; sketchPng: Buffer } | null = null;
    if (widget.style) {
      const size = pngSize(main.png);
      const scale = this.options.captureScale ?? captureScaleOf(this.options.reviewerEnv?.() ?? {});
      const captureSize: StyleCaptureSize | undefined = size
        ? { width: size.width / scale, height: size.height / scale }
        : undefined;
      const results = runStyleChecks(widget.style, widget.html, captureSize);
      recordStyleCheckRun(ctx.db, widget.id, widget.htmlRevision, results);
      if (failedChecks(results).length > 0) {
        throw new ReviewFailure('STYLE_CHECK_FAILED', describeFailedChecks(results));
      }
      sampleAndSketch = {
        samplePng: await this.samplePng(ctx, widget.style.styleSetId, widget.style.variantId),
        sketchPng: await ctx.rasterize(`${ctx.publicUrlBase}/widget/style-sketches/${widget.style.drawId}`),
      };
    }
    const context = reviewContext(ctx, widget);
    if (context.feedbackAwaitingResponse.length > 0) {
      throw new ReviewFailure(
        'FEEDBACK_RESPONSE_REQUIRED',
        `answer ${context.feedbackAwaitingResponse.map((item) => item.id).join(', ')} with revise_widget before requesting another review`,
      );
    }
    const dark = context.needsDarkReview
      ? await capture({ reviewKind: input.reviewKind, theme: DARK_REVIEW_THEME }, 'host dark screenshot review failed')
      : undefined;
    const views: Array<{ id: string; label: string; png: Buffer }> = [];
    for (const view of input.reviewViews) {
      const shot = await capture(
        { reviewKind: 'standard', view: { label: view.label, state: view.state } },
        `host review view "${view.label}" screenshot failed`,
      );
      views.push({ ...shot, label: view.label });
    }
    const recentPngs = await this.recentPngs(ctx, context.recentPublishedIds);
    const feedbackToCheck = context.feedbackAwaitingCheck as FeedbackToCheck[];
    const credential: ReviewerCredential = { baseUrl: this.options.reviewerBaseUrl, bearer: input.bearer };
    const answer = await this.runReviewer(
      {
        widgetId,
        reviewKind: input.reviewKind as WidgetReviewKind,
        png: main.png,
        darkPng: dark?.png,
        recentPngs,
        description: widget.description ?? null,
        contract: analyzeWidgetVisualContract(widget.html),
        styleSet: context.styleSet,
        designCase: context.designCase,
        samplePng: sampleAndSketch?.samplePng,
        sketchPng: sampleAndSketch?.sketchPng,
        views: views.map(({ label, png }) => ({ label, png })),
        feedbackToCheck,
      },
      { reviewer, credential, signal },
    );
    if (signal.aborted) throw new ReviewFailure('REVIEW_STOPPED', 'the Widget service stopped during the review');
    const recorded = recordHostReview(ctx, widgetId, {
      ...answer,
      screenshotId: main.id,
      darkScreenshotId: dark?.id,
      ...(views.length > 0 ? { viewScreenshotIds: views.map((view) => view.id) } : {}),
      reviewer,
      author,
    });
    if (recorded.status !== 200) throw hostError(recorded, 'host independent review record failed');
    return recorded.body as Extract<WidgetReviewRequestStatus, { status: 'completed' }>['review'];
  }

  private async recentPngs(ctx: WidgetRouteContext, ids: string[]): Promise<Buffer[]> {
    const pngs = await Promise.all(
      ids.map(async (id) => {
        try {
          const response = await publishedWidgetPng(ctx, id);
          return response.status === 200 && Buffer.isBuffer(response.body) ? response.body : null;
        } catch {
          return null;
        }
      }),
    );
    return pngs.filter((png): png is Buffer => png !== null);
  }

  private acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new ReviewFailure('REVIEW_STOPPED', 'the Widget service stopped'));
    if (this.running < this.maxConcurrent) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      this.waiting.push(() => {
        if (signal.aborted) {
          reject(new ReviewFailure('REVIEW_STOPPED', 'the Widget service stopped'));
          this.waiting.shift()?.();
          return;
        }
        this.running += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }

  private prune(): void {
    const cutoff = this.now() - REVIEW_RESULT_RETENTION_MS;
    const finished = [...this.requests.values()].filter((request) => request.finishedAt !== null);
    for (const request of finished) {
      if ((request.finishedAt as number) < cutoff) this.requests.delete(request.id);
    }
    const excess = this.requests.size - MAX_RETAINED_REQUESTS;
    if (excess > 0) {
      for (const request of finished.slice(0, excess)) this.requests.delete(request.id);
    }
  }
}

function refuseRedraw(designCase: DesignCase, rulings: DesignCaseRulings): DesignCaseRulings {
  return {
    ...rulings,
    requests: rulings.requests.map((ruling, index) =>
      designCase.requests[index]?.type === 'redraw' && ruling.approved
        ? { approved: false, reply: '这一类内容只有这一套风格适用，不能重抽，按这一套做。' }
        : ruling,
    ),
  };
}
