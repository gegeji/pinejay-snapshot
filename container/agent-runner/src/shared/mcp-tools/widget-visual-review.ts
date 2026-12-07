import type { CallToolResult } from '@modelcontextprotocol/server';

import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';
import {
  deleteWidgetImage,
  emitWidgetAttachment,
  type ReplacedWidget,
  publishWidget,
  parseHostError,
  parseHostErrorMessage,
  SOFT_WIDGET_REJECTION_CODES,
  widgetWriteHeaders,
  widgetBaseUrl,
  withdrawWidget,
} from './widget-client.js';
import { WIDGET_ARTIFACT_KINDS, wrapWidgetContractHtml } from './widget-contract.js';

type Verdict = 'pass' | 'revise';

const MAX_REVIEW_VIEWS = 4;

const widgetId = z.string().regex(/^widget_[0-9a-f]{32}$/);
const feedbackId = z.string().regex(/^F[0-9]+$/);
const reviewKind = z.enum(['standard', 'map-overview', 'map-detail']);

const inspectWidgetScreenshotInput = z.strictObject({
  widgetId,
  reviewKind: reviewKind
    .default('standard')
    .describe('Route maps require both map-overview and map-detail captures before publishing.'),
});

const requestIndependentWidgetReviewInput = z.strictObject({
  widgetId,
  reviewKind: reviewKind
    .default('standard')
    .describe('Use map-detail for the certifying route-map review after the required overview/detail captures exist.'),
  reviewViews: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(40),
        state: z.unknown(),
      }),
    )
    .max(MAX_REVIEW_VIEWS)
    .optional()
    .describe(
      'For a widget with semantic state: up to four other complete states (same shape as update_widget_state) the reviewer should also see, e.g. each value of a toggle. The current state is always the first screenshot. Declare the same views again on a re-review.',
    ),
});

const reviseWidgetInput = z.strictObject({
  widgetId,
  html: z.string(),
  artifactKind: z
    .enum(WIDGET_ARTIFACT_KINDS)
    .describe('Must match the artifact kind declared when the draft was created.'),
  state: z.unknown().optional(),
  feedbackResponses: z
    .array(
      z.strictObject({
        id: feedbackId,
        decision: z.enum(['adopt', 'decline', 'dispute']),
        note: z.string().min(4),
      }),
    )
    .optional(),
});

const publishReviewedWidgetInput = z.strictObject({
  widgetId,
  title: z.string().max(200).optional(),
  declinedAdvice: z.array(z.strictObject({ id: feedbackId, note: z.string().min(4) })).optional(),
});

const withdrawPublishedWidgetInput = z.strictObject({ widgetId });

type RequestIndependentWidgetReviewInput = z.input<typeof requestIndependentWidgetReviewInput>;
type ReviseWidgetInput = z.infer<typeof reviseWidgetInput>;
type PublishReviewedWidgetInput = z.infer<typeof publishReviewedWidgetInput>;

interface FeedbackItem {
  id: string;
  kind: 'blocking' | 'advice';
  dimension: string;
  text: string;
}

interface DesignLayerAnswer {
  answer: boolean;
  justification: string;
}

interface RecordedReview {
  status: Verdict;
  revisionInstructions?: string | null;
  aesthetics?: { status: Verdict; justification: string };
  designLayer?: {
    followsDirection: DesignLayerAnswer;
    resemblesRecent: DesignLayerAnswer;
    advice: string;
  } | null;
  screenshotId?: string;
  feedback?: FeedbackItem[];
  reopened?: string[];
}

type ReviewRequestStatus =
  | { status: 'queued' | 'running' }
  | { status: 'completed'; review: RecordedReview }
  | { status: 'failed'; error?: { code?: string; message?: string } };

const REVIEW_POLL_INTERVAL_MS = 2_000;
const REVIEW_POLL_DEADLINE_MS = 10 * 60 * 1000;

function designAdvice(review: RecordedReview): string {
  const layer = review.designLayer;
  if (!layer) return '';
  const notes = [
    review.aesthetics?.status === 'revise' ? `aesthetics: ${review.aesthetics.justification}` : null,
    !layer.followsDirection.answer
      ? `does not carry out the drawn style set and ruled design case: ${layer.followsDirection.justification}`
      : null,
    layer.resemblesRecent.answer ? `resembles recent widgets: ${layer.resemblesRecent.justification}` : null,
    layer.advice ? `advice: ${layer.advice}` : null,
  ].filter(Boolean);
  return notes.length > 0 ? `\nDesign advice (does not block publishing):\n- ${notes.join('\n- ')}` : '';
}

function formatFeedback(items: FeedbackItem[]): string {
  return items.map((item) => `- ${item.id} [${item.kind}, ${item.dimension}] ${item.text}`).join('\n');
}

function numberedFeedback(items: FeedbackItem[], reopened: string[]): string {
  const lines = [
    ...(items.length > 0 ? [`\nReview items (answer each by id):\n${formatFeedback(items)}`] : []),
    ...(reopened.length > 0
      ? [`\nEarlier blocking items not resolved, answer them again: ${reopened.join(', ')}`]
      : []),
  ];
  return lines.join('');
}

async function responseError(response: Response, fallback: string): Promise<string> {
  return (await parseHostErrorMessage(response)) ?? `${fallback} (${response.status})`;
}

async function widgetRejectionResult(
  response: Response,
  fallback: string,
  softPrefix: string,
): Promise<CallToolResult> {
  const parsed = await parseHostError(response);
  const message = parsed?.message ?? `${fallback} (${response.status})`;
  if (parsed?.code && SOFT_WIDGET_REJECTION_CODES.has(parsed.code)) {
    return ok(`${softPrefix} ${message}`);
  }
  return err(message);
}

export async function inspectWidgetScreenshot(
  widgetId: string,
  reviewKind: z.infer<typeof inspectWidgetScreenshotInput>['reviewKind'] = 'standard',
): Promise<CallToolResult> {
  try {
    const response = await fetch(`${widgetBaseUrl()}/api/widgets/${widgetId}/review-screenshot`, {
      method: 'POST',
      headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ reviewKind }),
    });
    if (!response.ok) {
      return widgetRejectionResult(
        response,
        'host screenshot review failed',
        `Widget ${widgetId} screenshot review declined —`,
      );
    }
    const screenshotId = response.headers.get('x-nanoclaw-screenshot-id');
    const htmlRevision = response.headers.get('x-nanoclaw-html-revision');
    const stateVersion = response.headers.get('x-nanoclaw-state-version');
    const lifecycle = response.headers.get('x-nanoclaw-widget-lifecycle');
    if (!screenshotId) return err('host screenshot response omitted its review identity');
    const bytes = Buffer.from(await response.arrayBuffer());
    const guidance =
      lifecycle === 'finalized'
        ? 'This is a read-only capture of the published widget; return the image to the user and do not create a replacement widget merely to show this view.'
        : 'This image is diagnostic only: revise visible problems yourself, then call request_independent_widget_review. The author cannot submit a publication verdict.';
    return {
      content: [
        {
          type: 'text',
          text:
            `Fresh ${reviewKind} screenshot ${screenshotId} for widget ${widgetId}, HTML revision ${htmlRevision}, ` +
            `state version ${stateVersion}. ${guidance}`,
        },
        { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' },
      ],
    };
  } catch (error) {
    return err(`host screenshot review unreachable: ${(error as Error).message}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function requestIndependentWidgetReview(
  input: RequestIndependentWidgetReviewInput,
  dependencies: {
    fetchImpl?: typeof fetch;
    pollIntervalMs?: number;
    deadlineMs?: number;
    now?: () => number;
  } = {},
): Promise<CallToolResult> {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const pollIntervalMs = dependencies.pollIntervalMs ?? REVIEW_POLL_INTERVAL_MS;
  const deadlineMs = dependencies.deadlineMs ?? REVIEW_POLL_DEADLINE_MS;
  const now = dependencies.now ?? Date.now;
  const reviewKind = input.reviewKind ?? 'standard';
  const reviewViews = input.reviewViews ?? [];
  if (reviewViews.length > MAX_REVIEW_VIEWS) return err(`declare at most ${MAX_REVIEW_VIEWS} review views`);
  if (reviewViews.length > 0 && reviewKind !== 'standard') {
    return err('review views apply to standard reviews; route maps use map-overview and map-detail');
  }
  const base = `${widgetBaseUrl()}/api/widgets/${input.widgetId}/review-requests`;
  let requestId: string;
  try {
    const started = await fetchImpl(base, {
      method: 'POST',
      headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        reviewKind,
        ...(reviewViews.length > 0 ? { reviewViews } : {}),
      }),
    });
    const body = (await started.json().catch(() => null)) as {
      requestId?: unknown;
      error?: { code?: unknown; message?: unknown };
      feedbackAwaitingResponse?: unknown;
    } | null;
    if (started.status === 409 && body?.error?.code === 'FEEDBACK_RESPONSE_REQUIRED') {
      const unanswered = Array.isArray(body.feedbackAwaitingResponse)
        ? (body.feedbackAwaitingResponse as FeedbackItem[])
        : [];
      return ok(
        `Independent review not started for ${input.widgetId}: answer every open review item with revise_widget ` +
          `feedbackResponses first.\n${formatFeedback(unanswered)}`,
      );
    }
    if (started.status === 409 && body?.error?.code === 'STYLE_CHECK_FAILED') {
      return ok(
        `Host style checks sent ${input.widgetId} back (not a review): ${String(body.error.message)} ` +
          'Fix these with revise_widget and request the review again.',
      );
    }
    if (started.status === 409 && body?.error?.code === 'REVIEW_LIMIT_REACHED') {
      return ok(`Independent review not started for ${input.widgetId}: ${String(body.error.message)}`);
    }
    const inProgress = started.status === 409 && body?.error?.code === 'REVIEW_IN_PROGRESS';
    if ((!started.ok && !inProgress) || typeof body?.requestId !== 'string') {
      const message = typeof body?.error?.message === 'string' ? body.error.message : null;
      return err(message ?? `host independent review request failed (${started.status})`);
    }
    requestId = body.requestId;
  } catch (error) {
    return err(`independent widget review failed closed: ${(error as Error).message}`);
  }
  const deadline = now() + deadlineMs;
  let lastError = '';
  while (now() < deadline) {
    await sleep(pollIntervalMs);
    let status: ReviewRequestStatus;
    try {
      const response = await fetchImpl(`${base}/${requestId}`, { headers: widgetWriteHeaders() });
      if (!response.ok) {
        return err(
          `independent widget review failed closed: ${await responseError(response, 'host review request lookup failed')}`,
        );
      }
      status = (await response.json()) as ReviewRequestStatus;
    } catch (error) {
      lastError = (error as Error).message;
      continue;
    }
    if (status.status === 'failed') {
      if (status.error?.code === 'STYLE_CHECK_FAILED') {
        return ok(
          `Host style checks sent ${input.widgetId} back (not a review): ${status.error.message ?? ''} ` +
            'Fix these with revise_widget and request the review again.',
        );
      }
      return err(`independent widget review failed closed: ${status.error?.message ?? 'the Host reported a failure'}`);
    }
    if (status.status === 'completed') return reviewResult(input.widgetId, status.review);
  }
  return err(
    `independent widget review failed closed: no result from the Host within ${Math.round(deadlineMs / 1000)}s` +
      (lastError ? ` (${lastError})` : ''),
  );
}

function reviewResult(widgetId: string, review: RecordedReview): CallToolResult {
  const advice = designAdvice(review) + numberedFeedback(review.feedback ?? [], review.reopened ?? []);
  if (review.status === 'revise') {
    return ok(
      `Independent screenshot review: REVISE required for ${widgetId}. ` +
        `${review.revisionInstructions ?? 'revise the failed dimensions'} ` +
        `Call revise_widget with feedbackResponses answering every listed item, then request_independent_widget_review again.${advice}`,
    );
  }
  return ok(
    `Independent screenshot review passed for ${widgetId}. A separate ephemeral review Agent run by the Host bound its ` +
      `verdict to ${review.screenshotId ?? 'a fresh Host capture'}; call publish_reviewed_widget to finalize and send it, declining each open advice ` +
      `item in declinedAdvice with a reason, or revise first (answering every item) to act on it.${advice}`,
  );
}

export async function reviseWidget(input: ReviseWidgetInput): Promise<CallToolResult> {
  try {
    let directed = false;
    if (input.artifactKind === 'infographic') {
      const source = await fetch(`${widgetBaseUrl()}/api/widgets/${input.widgetId}/html?include=visualContract`, {
        headers: widgetWriteHeaders(),
      });
      if (!source.ok) return err(await responseError(source, 'host widget style lookup failed'));
      const body = (await source.json()) as { styleSet?: unknown };
      directed = !!body.styleSet;
    }
    const patch = await fetch(`${widgetBaseUrl()}/api/widgets/${input.widgetId}`, {
      method: 'PATCH',
      headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        html: wrapWidgetContractHtml(input.html, input.artifactKind, { directed }),
        ...(input.feedbackResponses ? { feedbackResponses: input.feedbackResponses } : {}),
      }),
    });
    if (!patch.ok) {
      return widgetRejectionResult(
        patch,
        'host widget revision failed',
        `Widget ${input.widgetId} revision declined —`,
      );
    }
    if (input.state !== undefined) {
      const state = await fetch(`${widgetBaseUrl()}/api/widgets/${input.widgetId}/state`, {
        method: 'PUT',
        headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ state: input.state }),
      });
      if (!state.ok) return err(await responseError(state, 'host widget state revision failed'));
    }
    return ok(
      `Widget ${input.widgetId} revised. Earlier screenshot/review evidence is stale; ` +
        `inspect it if useful, then call request_independent_widget_review before publishing.`,
    );
  } catch (error) {
    return err(`host widget revision unreachable: ${(error as Error).message}`);
  }
}

function replacedImageNote(replaced: ReplacedWidget): string {
  const outcome = deleteWidgetImage(replaced);
  const head = ` It replaces ${replaced.widgetId}: that link now opens this rewrite and the gallery lists only the rewrite.`;
  switch (outcome) {
    case 'deleting':
      return `${head} The old image is being deleted from the chat.`;
    case 'too-old':
      return `${head} The old image was sent more than 48 hours ago, which Telegram no longer lets the bot delete; it stays in the chat.`;
    default:
      return `${head} The old image stays in the chat where it was sent.`;
  }
}

export async function publishReviewedWidget(input: PublishReviewedWidgetInput): Promise<CallToolResult> {
  const base = widgetBaseUrl();
  try {
    const published = await publishWidget(base, input.widgetId, undefined, input.declinedAdvice);
    if ('error' in published) {
      if (published.code === 'REVIEW_LIMIT_BLOCKED') {
        return ok(`Widget ${input.widgetId} not published: ${published.error}`);
      }
      return err(published.error);
    }
    const queued =
      published.attachmentOwner && emitWidgetAttachment(input.widgetId, published.publication, input.title);
    const note = published.created
      ? ''
      : queued
        ? ' (already published; its missing chat attachment is now queued)'
        : ' (already published; its chat attachment was already queued)';
    const replacedNote = published.replaced ? replacedImageNote(published.replaced) : '';
    return ok(`Widget ${input.widgetId} reviewed and ready: ${base}/widget/${input.widgetId}${note}${replacedNote}`);
  } catch (error) {
    return err(`host reviewed-widget publish unreachable: ${(error as Error).message}`);
  }
}

export async function withdrawPublishedWidget(input: { widgetId: string }): Promise<CallToolResult> {
  const agentGroupId = process.env.NANOCLAW_AGENT_GROUP_ID;
  if (!agentGroupId) return err('NANOCLAW_AGENT_GROUP_ID not set');
  try {
    const withdrawn = await withdrawWidget(widgetBaseUrl(), input.widgetId, agentGroupId);
    if ('error' in withdrawn) {
      if (withdrawn.code === 'NOT_FOUND' || withdrawn.code === 'NOT_PUBLISHED') {
        return ok(`Widget ${input.widgetId} was not withdrawn: ${withdrawn.error}`);
      }
      return err(withdrawn.error);
    }
    const outcomes = withdrawn.images.map((image) => deleteWidgetImage(image));
    const deleting = outcomes.filter((outcome) => outcome === 'deleting').length;
    const tooOld = outcomes.filter((outcome) => outcome === 'too-old').length;
    const stays = outcomes.length - deleting - tooOld;
    const versions = withdrawn.widgetIds.join(', ');
    let text = withdrawn.alreadyWithdrawn
      ? `Widget ${input.widgetId} was already withdrawn (${versions}).`
      : `Withdrew ${versions}: the links no longer open it and the gallery no longer lists it.`;
    if (deleting) text += ` ${deleting} chat image(s) are being deleted.`;
    if (tooOld) {
      text += ` ${tooOld} image(s) were sent more than 48 hours ago, which Telegram no longer lets the bot delete; they stay in the chat.`;
    }
    if (stays) text += ` ${stays} image(s) were not sent by this session to Telegram and stay in the chat.`;
    return ok(text);
  } catch (error) {
    return err(`host widget withdraw unreachable: ${(error as Error).message}`);
  }
}

const tools = [
  defineTool({
    name: 'inspect_widget_screenshot',
    description:
      'Capture and READ a fresh rendered screenshot of a draft or published widget. A published widget keeps its HTML; its semantic state may be re-driven and recaptured, and changed text or content is published as a rewrite (widgetRenderer replacesWidgetId). Returns actual PNG image content plus a version-bound screenshotId. Draft route maps require map-overview and map-detail images of unchanged route content; inspect both before reviewing or publishing.',
    input: inspectWidgetScreenshotInput,
    handler: async (input) => inspectWidgetScreenshot(input.widgetId, input.reviewKind),
  }),
  defineTool({
    name: 'request_independent_widget_review',
    description:
      "Ask the Host for an independent review. For a widget made to a style set the Host first runs its eight measured checks (palette, contrast, fonts, fixed paper, paper color, color values, type size and line height, icon source); a failure sends the draft back at once and is not a review. Then it captures fresh screenshots and runs a single-turn reviewer from the other model family with no tools, which judges the set's conditions and the ruled design case and records the verdict. The author cannot supply verdict fields. A correctness revise blocks publishing; design advice does not. Every widget gets at most four reviews, and each review raises at most three blocking items and five advice items. If blocking items are still open after the fourth review, the widget is not published: do not revise, re-request or make a replacement on your own; tell the user in the conversation which items are stuck and wait for the user's decision.",
    input: requestIndependentWidgetReviewInput,
    handler: async (input) => requestIndependentWidgetReview(input),
  }),
  defineTool({
    name: 'revise_widget',
    description:
      'Replace a draft widget with complete corrected HTML (and optional complete semantic state) after screenshot review finds a problem. Answer every open review item (F1, F2, ...) in feedbackResponses or the Host rejects the revision: blocking items take adopt or dispute (dispute states why the item does not hold; the next review judges it), advice takes adopt or decline, each with a note. This invalidates the old screenshot; recapture and reassess.',
    input: reviseWidgetInput,
    handler: async (input) => reviseWidget(input),
  }),
  defineTool({
    name: 'publish_reviewed_widget',
    description:
      'Finalize and enqueue a widget only after its current screenshot has a passing independent review (and, for maps, geographic verification also passes). Design advice never blocks publishing, but each open advice item must be declined in declinedAdvice with a reason; to adopt one, revise and review again first.',
    input: publishReviewedWidgetInput,
    handler: async (input) => publishReviewedWidget(input),
  }),
  defineTool({
    name: 'withdraw_published_widget',
    follows: 'publish_reviewed_widget',
    description:
      'Withdraw a published widget. Use it ONLY when the user has explicitly asked, in this conversation, to withdraw, delete or take back that widget (for example 撤回 or 删掉). Never on your own initiative, never because you judge a widget wrong or outdated (make a rewrite with widgetRenderer replacesWidgetId instead), and never to tidy up after a rewrite: publishing the rewrite already handles the old one. It withdraws every version in the rewrite chain: their links stop opening and the gallery drops them. Each chat image is deleted when Telegram still allows it (sent by this session less than 48 hours ago); otherwise it stays in the chat. Tell the user which images stay.',
    input: withdrawPublishedWidgetInput,
    handler: async (input) => withdrawPublishedWidget(input),
  }),
];

registerModuleTools('widget-visual-review', 'widget', tools);
export const widgetVisualReviewToolDefs = tools;
