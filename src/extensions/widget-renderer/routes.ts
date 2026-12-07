import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { buildRenderPage, buildStaticRenderPage } from './render-page.js';
import { buildGalleryPage, buildGalleryUnauthorizedPage } from './gallery-page.js';
import { sanitizeUserHtml } from './inject.js';
import { DEFAULT_WIDGET_THEME, normalizeWidgetTheme, WIDGET_THEMES } from './constants.js';
import { normalizeWidgetPalette, parseWidgetPalette } from './palette.js';
import { findFixedPaperViolation, findWidgetThemeViolation } from './theme-validation.js';
import {
  drawStyle,
  findStyleSet,
  findVariant,
  isStyleCategory,
  STYLE_CATEGORIES,
  STYLE_HISTORY_WINDOW,
  styleSet,
  type StyleChoice,
} from './style-sets/catalog.js';
import { describeFailedChecks, failedChecks, findStyleColorViolation, runStyleChecks } from './style-sets/checks.js';
import {
  DesignCaseInputError,
  describeStyleSetForPrompt,
  grantedRedraw,
  parseDesignCase,
} from './style-sets/design-case.js';
import { styleSetForAuthor, variantSample } from './style-sets/present.js';
import {
  analyzeWidgetVisualContract,
  STYLE_REQUIRED_KINDS,
  findWidgetVisualContractViolation,
  widgetArtifactKindOf,
} from './visual-contract-validation.js';
import {
  createWidget,
  currentWidgetId,
  replacementBlocker,
  withdrawWidget,
  patchWidgetHtml,
  publishWidget,
  getLatestWidgetPublication,
  getWidgetPublication,
  WidgetNotPublishableError,
  type WidgetPublication,
  type WidgetRow,
  getCurrentMarkerVerification,
  getCurrentMapReviewViews,
  getCurrentRouteVerification,
  getCurrentVisualReview,
  getRedrawOf,
  getStyleDraw,
  getWidget,
  getWidgetState,
  listRecentStyles,
  listRecentPublishedWidgetIds,
  listStyleCheckRuns,
  putWidgetState,
  recordDesignCase,
  recordStyleCheckRun,
  recordStyleDraw,
  DesignCaseStateError,
  type StyleDraw,
  WidgetStateVersionError,
  listWidgets,
  writeMarkerVerification,
  writeRouteVerification,
  writeScreenshotCapture,
  writeVisualReview,
  WidgetReviewStaleError,
  type DesignLayerReview,
  type VisualReviewDimension,
  type WidgetKindClassification,
  type WidgetStyleCompliance,
  type WrittenVisualReview,
} from './db.js';
import type { MarkerClaim, MarkerVerificationReceipt } from './map-marker-verifier.js';
import type { ResolvedOsmRoute, RouteClaim, RouteVerificationReceipt } from './map-route-verifier.js';
import type { WidgetPromptStatus } from './prompts.js';
import type { WidgetPngCache } from './png-cache.js';
import {
  BLOCKING_DIMENSIONS,
  buildReviewTrail,
  describeFeedback,
  feedbackAwaitingCheck,
  feedbackAwaitingResponse,
  FeedbackValidationError,
  getStateSnapshot,
  listFeedback,
  MAX_REVIEW_VIEW_LABEL,
  MAX_REVIEW_VIEW_STATE_BYTES,
  MAX_REVIEW_VIEWS,
  MAX_WIDGET_REVIEWS,
  openBlockingFeedback,
  parseFeedbackChecks,
  parseFeedbackResponses,
  parseReviewFeedback,
  recordFeedbackResponses,
  resolveCaptureSnapshot,
  storeStateSnapshot,
  type FeedbackDimension,
  type FeedbackItem,
} from './review-trail.js';
import { MODEL_ROUTES, modelFamilyOf, type ModelIdentity, type ModelRoute } from './reviewer.js';
import { canonicalJson } from '../../shared/util/canonical-json.js';

export interface WidgetRouteContext {
  db: Database.Database;
  dashboardSecret: string | undefined;
  mapboxPublicToken?: string;
  writeAuth?: (authorization: string | undefined) => boolean;
  callerSession?: (authorization: string | undefined) => string | null;
  publicUrlBase: string;
  viewerUrlBase?: string;
  loopbackToken?: string;
  logSendPrompt: (widgetId: string, text: string) => void;
  rasterize: (url: string) => Promise<Buffer>;
  pngCache?: WidgetPngCache;
  routeWidgetPrompt: (input: { widgetId: string; sessionId: string; text: string }) => Promise<boolean>;
  getWidgetPromptStatus: (input: { widgetId: string; sessionId: string }) => Promise<WidgetPromptStatus>;
  acquirePromptAdmission?: (widgetId: string) => boolean;
  releasePromptAdmission?: (widgetId: string) => void;
  onStateChanged?: (widgetId: string, state: unknown, version: number) => void;
  onWidgetsChanged?: () => void;
  verifyMapMarkers?: (claims: MarkerClaim[]) => Promise<MarkerVerificationReceipt>;
  resolveOsmRoute?: (sourceId: number, simplifyToleranceM?: number) => Promise<ResolvedOsmRoute>;
  verifyMapRoutes?: (claims: RouteClaim[]) => Promise<RouteVerificationReceipt>;
  requireVisualReview?: boolean;
  reviewRequests?: WidgetReviewRequestRunner;
}

export interface WidgetReviewRequestRunner {
  start(input: {
    ctx: WidgetRouteContext;
    widgetId: string;
    reviewKind: WidgetReviewKind;
    reviewViews: Array<{ label: string; state: unknown }>;
    bearer: string | undefined;
  }): { requestId: string; started: boolean };
  get(widgetId: string, requestId: string): WidgetReviewRequestStatus | null;
  startDesignCaseRuling(input: { ctx: WidgetRouteContext; drawId: string; bearer: string | undefined }): void;
  designCaseRulingStatus(drawId: string): DesignCaseRulingStatus | null;
}

export type DesignCaseRulingStatus =
  { status: 'queued' | 'running' } | { status: 'failed'; error: { code: string; message: string } };

export type WidgetReviewRequestStatus =
  | { requestId: string; status: 'queued' | 'running' }
  | { requestId: string; status: 'completed'; review: WrittenVisualReview }
  | { requestId: string; status: 'failed'; error: { code: string; message: string } };

export type WidgetReviewKind = 'standard' | 'map-overview' | 'map-detail';
export interface WidgetRequest {
  method: string;
  url: string;
  body?: unknown;
  authorization?: string;
}
export interface WidgetResponse {
  status: number;
  contentType: string;
  body: unknown;
  headers?: Record<string, string>;
}

function jsonResp(status: number, body: unknown): WidgetResponse {
  return { status, contentType: 'application/json', body };
}
function htmlResp(status: number, body: string): WidgetResponse {
  return { status, contentType: 'text/html; charset=utf-8', body };
}
function err(status: number, code: string, message: string): WidgetResponse {
  return jsonResp(status, { error: { code, message } });
}
function gone(): WidgetResponse {
  return err(410, 'DELETED', 'widget was deleted');
}

function requestedPublication(
  ctx: WidgetRouteContext,
  widgetId: string,
  query: URLSearchParams,
): WidgetPublication | null | undefined {
  const publicationId = query.get('publication');
  if (publicationId === null) return undefined;
  if (!/^pub_[0-9a-f]{32}$/.test(publicationId)) return null;
  return getWidgetPublication(ctx.db, widgetId, publicationId);
}

function publicationResponse(publication: WidgetPublication) {
  return {
    id: publication.id,
    htmlRevision: publication.htmlRevision,
    stateVersion: publication.stateVersion,
    pngSha256: publication.pngSha256,
    reviewId: publication.reviewId,
    publishedAt: publication.publishedAt,
    backfilled: publication.backfilled,
    attachmentMessageId: publication.attachmentMessageId,
  };
}

function replacedResponse(replaced: { widget: WidgetRow; publication: WidgetPublication | null }) {
  return {
    widgetId: replaced.widget.id,
    attachmentMessageId: replaced.publication?.attachmentMessageId ?? null,
    sessionId: replaced.publication?.sessionId ?? null,
  };
}

const REWRITE_HINT =
  'To change its text or content, call widgetRenderer with replacesWidgetId set to this widget, then review and publish the rewrite.';
const PUBLISHED_MESSAGE = `widget is already published. ${REWRITE_HINT}`;

function isDraft(w: WidgetRow): boolean {
  return w.status === 'draft';
}

function parseUrl(url: string): { pathname: string; query: URLSearchParams } {
  const u = new URL(url, 'http://localhost');
  return { pathname: u.pathname, query: u.searchParams };
}

function isMapboxWidgetHtml(html: string): boolean {
  return (
    /data-nanoclaw-mapbox(?:\s|=|>)/i.test(html) ||
    /api\.mapbox\.com\/mapbox-gl-js/i.test(html) ||
    /\bmapboxgl\b/i.test(html)
  );
}

function hasOperationalMapboxHtml(html: string): boolean {
  return (
    /data-nanoclaw-mapbox(?:\s|=|>)/i.test(html) &&
    /api\.mapbox\.com\/mapbox-gl-js\/v3\.26\.0\/mapbox-gl\.js/i.test(html) &&
    /\bnew\s+mapboxgl\.Map\s*\(/i.test(html)
  );
}

function isRouteMapWidgetHtml(html: string): boolean {
  return /data-nanoclaw-route-map(?:\s|=|>)/i.test(html) || (isMapboxWidgetHtml(html) && hasLiteralRouteGeometry(html));
}

function hasLiteralRouteGeometry(html: string): boolean {
  return /["'](?:Multi)?LineString["']/i.test(html);
}

function mapContentIdentity(
  state: unknown,
  reviewKind: 'standard' | 'map-overview' | 'map-detail' = 'standard',
): { sha256: string; camera: unknown | null } {
  const value = state && typeof state === 'object' ? (state as any) : {};
  const declaredZoom =
    reviewKind === 'map-overview'
      ? (value.overviewZoom ?? value.zoom)
      : reviewKind === 'map-detail'
        ? (value.detailZoom ?? value.zoom)
        : value.zoom;
  return {
    sha256: createHash('sha256')
      .update(
        canonicalJson({
          places: Array.isArray(value.places) ? value.places : [],
          routes: Array.isArray(value.routes) ? value.routes : [],
        }),
      )
      .digest('hex'),
    camera: value.camera ?? (Number.isFinite(Number(declaredZoom)) ? { zoom: Number(declaredZoom) } : null),
  };
}

function cameraZoom(camera: unknown): number | null {
  const zoom = camera && typeof camera === 'object' ? Number((camera as any).zoom) : Number.NaN;
  return Number.isFinite(zoom) ? zoom : null;
}

function requireMapMultiViewReview(ctx: WidgetRouteContext, widgetId: string, state: unknown): WidgetResponse | null {
  const identity = mapContentIdentity(state);
  const views = getCurrentMapReviewViews(ctx.db, widgetId, identity.sha256);
  const overviewZoom = cameraZoom(views.overview?.mapCamera);
  const detailZoom = cameraZoom(views.detail?.mapCamera);
  if (!views.overview || !views.detail || overviewZoom == null || detailZoom == null) {
    return err(
      409,
      'MAP_MULTI_VIEW_REVIEW_REQUIRED',
      'Route maps require map-overview and map-detail screenshots of the same route content.',
    );
  }
  if (views.overview.pngSha256 === views.detail.pngSha256) {
    return err(
      409,
      'MAP_REVIEW_IMAGES_IDENTICAL',
      'Overview and detail screenshots are pixel-identical; zoom the rendered map itself before recapturing.',
    );
  }
  if (detailZoom < overviewZoom + 2) {
    return err(
      409,
      'MAP_DETAIL_ZOOM_INSUFFICIENT',
      'The detail screenshot must be at least two zoom levels closer than the overview screenshot.',
    );
  }
  return null;
}

function requireRouteGeometryVerification(
  ctx: WidgetRouteContext,
  widgetId: string,
  state: unknown,
  finalHtml: string,
): WidgetResponse | null {
  const semantic = state && typeof state === 'object' ? (state as any) : null;
  const routes = Array.isArray(semantic?.routes) ? semantic.routes : [];
  if (routes.length === 0 && !hasLiteralRouteGeometry(finalHtml)) return null;
  if (routes.length === 0) {
    return err(409, 'MAP_ROUTE_STATE_REQUIRED', 'Literal route geometry is forbidden outside canonical state.routes.');
  }
  const verification = getCurrentRouteVerification(ctx.db, widgetId);
  if (!verification) {
    return err(
      409,
      'MAP_ROUTE_REVIEW_REQUIRED',
      'Map routes require verify_map_routes evidence for the current HTML revision and state version.',
    );
  }
  if (verification.status !== 'pass') {
    return err(
      409,
      'MAP_ROUTE_REVIEW_INCOMPLETE',
      `Map route verification is ${verification.status}; use source geometry and verify again.`,
    );
  }
  return null;
}

function markerClaimsMatchSemanticState(state: unknown, claims: MarkerClaim[]): string | null {
  if (!state || typeof state !== 'object' || !Array.isArray((state as any).places)) {
    return 'map semantic state must contain a canonical places array';
  }
  const places = (state as any).places as any[];
  if (places.length !== claims.length) {
    return `marker claim coverage mismatch: state has ${places.length} places, verifier received ${claims.length}`;
  }
  const byId = new Map(claims.map((claim) => [claim.placeId, claim]));
  for (const place of places) {
    const coordinates = Array.isArray(place?.coordinates) ? place.coordinates : [place?.longitude, place?.latitude];
    const claim = byId.get(String(place?.id ?? ''));
    if (!claim) return `marker claim missing for semantic place ${String(place?.id ?? '(missing id)')}`;
    if (
      String(place?.name ?? '') !== claim.intendedName ||
      Number(coordinates[0]) !== claim.longitude ||
      Number(coordinates[1]) !== claim.latitude ||
      String(place?.crs ?? '') !== claim.crs ||
      String(place?.countryCode ?? '').toUpperCase() !== claim.countryCode.toUpperCase() ||
      String(place?.sourceUrl ?? '') !== claim.sourceUrl
    ) {
      return `marker claim does not match canonical semantic place ${claim.placeId}`;
    }
  }
  return null;
}

function routeClaimsMatchSemanticState(state: unknown, claims: RouteClaim[]): string | null {
  if (!state || typeof state !== 'object' || !Array.isArray((state as any).routes)) {
    return 'map semantic state must contain a canonical routes array';
  }
  const routes = (state as any).routes as any[];
  if (routes.length !== claims.length) {
    return `route claim coverage mismatch: state has ${routes.length} routes, verifier received ${claims.length}`;
  }
  const byId = new Map(claims.map((claim) => [claim.routeId, claim]));
  for (const route of routes) {
    const claim = byId.get(String(route?.id ?? ''));
    if (!claim) return `route claim missing for semantic route ${String(route?.id ?? '(missing id)')}`;
    if (
      String(route?.name ?? '') !== claim.intendedName ||
      String(route?.crs ?? '') !== claim.crs ||
      String(route?.countryCode ?? '').toUpperCase() !== claim.countryCode.toUpperCase() ||
      String(route?.sourceKind ?? '') !== claim.sourceKind ||
      Number(route?.sourceId) !== claim.sourceId ||
      String(route?.sourceUrl ?? '') !== claim.sourceUrl ||
      canonicalJson(route?.geometry) !== canonicalJson(claim.geometry)
    ) {
      return `route claim does not match canonical semantic route ${claim.routeId}`;
    }
  }
  return null;
}

const DESIGN_REVIEW_RECENT = 6;

function countVisualReviews(ctx: WidgetRouteContext, widgetId: string): number {
  return (
    ctx.db.prepare('SELECT COUNT(*) AS n FROM widget_visual_reviews WHERE widget_id=?').get(widgetId) as { n: number }
  ).n;
}

const REPORT_STUCK_ITEMS =
  'Do not revise, request another review or make a replacement widget on your own: tell the user in the ' +
  "conversation which items are stuck, what each asks for and why it is still open, and wait for the user's decision.";

function describeStuckItems(items: FeedbackItem[]): string {
  return items.map((item) => `${item.label} (${item.dimension}): ${item.text}`).join('; ');
}

function openBlockingAtReviewLimit(ctx: WidgetRouteContext, widgetId: string): FeedbackItem[] | null {
  if (countVisualReviews(ctx, widgetId) < MAX_WIDGET_REVIEWS) return null;
  return openBlockingFeedback(listFeedback(ctx.db, widgetId));
}

function reviewLimitRefusal(ctx: WidgetRouteContext, widgetId: string): WidgetResponse | null {
  const open = openBlockingAtReviewLimit(ctx, widgetId);
  if (!open) return null;
  return err(
    409,
    'REVIEW_LIMIT_REACHED',
    open.length > 0
      ? `this widget has had its ${MAX_WIDGET_REVIEWS} reviews and blocking feedback is still open: ` +
          `${describeStuckItems(open)}. It is not published. ${REPORT_STUCK_ITEMS}`
      : `this widget has had its ${MAX_WIDGET_REVIEWS} reviews and gets no more. Publish it if its last review ` +
          "passed and it has not changed since; otherwise tell the user why it cannot be published and wait for the user's decision.",
  );
}

function reviewLimitPublishRefusal(ctx: WidgetRouteContext, widgetId: string): WidgetResponse | null {
  const open = openBlockingAtReviewLimit(ctx, widgetId);
  if (!open || open.length === 0) return null;
  return err(
    409,
    'REVIEW_LIMIT_BLOCKED',
    `this widget has had its ${MAX_WIDGET_REVIEWS} reviews and blocking feedback is still open: ` +
      `${describeStuckItems(open)}. It is not published. ${REPORT_STUCK_ITEMS}`,
  );
}

function styleSampleUrl(choice: StyleChoice): string {
  return `/widget/style-sets/${choice.styleSetId}${choice.variantId ? `?variant=${encodeURIComponent(choice.variantId)}` : ''}`;
}

function styleDrawBody(ctx: WidgetRouteContext, draw: StyleDraw): Record<string, unknown> {
  const redraw = draw.rulings ? getRedrawOf(ctx.db, draw.id) : null;
  const ruling = draw.rulings ? null : (ctx.reviewRequests?.designCaseRulingStatus(draw.id) ?? null);
  return {
    directionId: draw.id,
    category: draw.category,
    styleSet: styleSetForAuthor(draw, `${ctx.viewerUrlBase ?? ctx.publicUrlBase}${styleSampleUrl(draw)}`),
    redrawOf: draw.redrawOf,
    designCase: draw.designCase
      ? draw.rulings
        ? { status: 'ruled' as const, rulings: draw.rulings, ruledBy: draw.ruledBy }
        : ruling?.status === 'failed'
          ? { status: 'failed' as const, error: ruling.error }
          : { status: 'ruling' as const }
      : { status: 'awaiting' as const },
    ...(redraw ? { redraw: styleDrawBody(ctx, redraw) } : {}),
  };
}

function needsDarkReview(html: string): boolean {
  const palette = parseWidgetPalette(html);
  return 'palette' in palette && !!palette.palette && !palette.palette.fixed;
}

export function reviewContext(ctx: WidgetRouteContext, w: WidgetRow) {
  const feedback = listFeedback(ctx.db, w.id);
  return {
    styleSet: w.style
      ? describeStyleSetForPrompt(
          styleSet(w.style.styleSetId),
          findVariant(styleSet(w.style.styleSetId), w.style.variantId)?.label ?? null,
        )
      : undefined,
    designCase: w.designCase
      ? {
          conclusion: { text: w.designCase.designCase.conclusion, ruling: w.designCase.rulings.conclusion },
          boldMove: { ...w.designCase.designCase.boldMove, ruling: w.designCase.rulings.boldMove },
          requests: w.designCase.designCase.requests.map((request, index) => ({
            ...request,
            ruling: w.designCase!.rulings.requests[index],
          })),
        }
      : undefined,
    needsDarkReview: needsDarkReview(w.html),
    recentPublishedIds: listRecentPublishedWidgetIds(ctx.db, w.createdByAgentGroup, w.id, DESIGN_REVIEW_RECENT),
    feedbackAwaitingResponse: feedbackAwaitingResponse(feedback).map(describeFeedback),
    feedbackAwaitingCheck: feedbackAwaitingCheck(feedback).map(describeFeedback),
  };
}

function feedbackError(error: unknown): WidgetResponse | null {
  return error instanceof FeedbackValidationError ? err(error.status, error.code, error.message) : null;
}

const STATE_SNAPSHOT_PATTERN = /^[0-9a-f]{64}$/;

function requestedSnapshot(
  ctx: WidgetRouteContext,
  widgetId: string,
  query: URLSearchParams,
): { html: string | null; state: unknown; version: number } | null | undefined {
  const capture = query.get('capture');
  if (capture) {
    const snapshot = resolveCaptureSnapshot(ctx.db, widgetId, capture);
    return snapshot ? { html: snapshot.html, state: snapshot.state, version: snapshot.stateVersion } : null;
  }
  const stateSnapshot = query.get('stateSnapshot');
  if (stateSnapshot) {
    if (!STATE_SNAPSHOT_PATTERN.test(stateSnapshot)) return null;
    const snapshot = getStateSnapshot(ctx.db, widgetId, stateSnapshot);
    return snapshot ? { html: null, state: snapshot.state, version: 0 } : null;
  }
  return undefined;
}

function parseDesignLayer(raw: unknown): DesignLayerReview | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const answer = (item: unknown) => {
    const entry = item as { answer?: unknown; justification?: unknown } | null;
    return entry &&
      typeof entry.answer === 'boolean' &&
      typeof entry.justification === 'string' &&
      entry.justification.trim().length >= 12
      ? { answer: entry.answer, justification: entry.justification.trim() }
      : null;
  };
  const followsDirection = answer(value.followsDirection);
  const resemblesRecent = answer(value.resemblesRecent);
  if (!followsDirection || !resemblesRecent || typeof value.advice !== 'string') return null;
  return { followsDirection, resemblesRecent, advice: value.advice.trim() };
}

function writeAuthDenied(ctx: WidgetRouteContext, req: WidgetRequest): WidgetResponse | null {
  if (!ctx.writeAuth) return null;
  if (ctx.writeAuth(req.authorization)) return null;
  return err(401, 'UNAUTHORIZED', 'valid container bearer required');
}

export async function publishedWidgetPng(
  ctx: WidgetRouteContext,
  widgetId: string,
  query: URLSearchParams = new URLSearchParams(),
): Promise<WidgetResponse> {
  const w = getWidget(ctx.db, widgetId);
  if (!w) return err(404, 'NOT_FOUND', 'widget not found');
  if (w.deletedAt != null) return gone();
  if (isDraft(w)) return err(409, 'WIDGET_STREAMING', 'widget is still a draft; it has no published image yet');
  const requested = requestedPublication(ctx, w.id, query);
  if (requested === null) return err(404, 'PUBLICATION_NOT_FOUND', 'publication not found for this widget');
  const publication = requested ?? getLatestWidgetPublication(ctx.db, w.id);
  if (!publication) return err(409, 'PUBLICATION_MISSING', 'published widget has no publication record');
  const identity = { widgetId: w.id, publicationId: publication.id };
  const render = () =>
    ctx.rasterize(`${ctx.publicUrlBase}/widget/${w.id}?mode=rasterize&publication=${publication.id}`);
  try {
    const bytes = ctx.pngCache ? await ctx.pngCache.get(ctx.db, identity, render) : await render();
    return {
      status: 200,
      contentType: 'image/png',
      body: bytes,
      headers: { 'x-nanoclaw-publication-id': publication.id },
    };
  } catch (e) {
    return err(503, 'RASTERIZE_FAILED', String((e as Error).message));
  }
}

export async function captureReviewScreenshot(
  ctx: WidgetRouteContext,
  widgetId: string,
  rawBody: unknown,
): Promise<WidgetResponse> {
  const w = getWidget(ctx.db, widgetId);
  if (!w) return err(404, 'NOT_FOUND', 'widget not found');
  if (w.deletedAt != null) return gone();
  const contractViolation = findWidgetVisualContractViolation(w.html, undefined, { hasStyleSet: !!w.style });
  if (contractViolation) return err(409, 'VISUAL_CONTRACT_INVALID', contractViolation);
  const themeViolation =
    findWidgetThemeViolation(w.html, { styleSet: !!w.style }) ?? findFixedPaperViolation(w.html, !!w.style);
  if (themeViolation) return err(409, 'THEME_TOKEN_REQUIRED', themeViolation);
  const state = getWidgetState(ctx.db, widgetId);
  const stateVersion = state?.version ?? 0;
  const body = (rawBody || {}) as { reviewKind?: unknown; theme?: unknown; view?: unknown };
  const reviewKind = body.reviewKind ?? 'standard';
  const theme = body.theme == null ? DEFAULT_WIDGET_THEME : normalizeWidgetTheme(body.theme);
  if (!theme) {
    return err(400, 'INVALID_THEME', `theme must be one of ${WIDGET_THEMES.join(', ')}`);
  }
  let view: { label: string; stateSha256: string } | null = null;
  if (body.view !== undefined) {
    const declared = body.view as { label?: unknown; state?: unknown } | null;
    const label = typeof declared?.label === 'string' ? declared.label.trim() : '';
    if (!declared || !label || label.length > MAX_REVIEW_VIEW_LABEL || !('state' in declared)) {
      return err(
        400,
        'INVALID_REVIEW_VIEW',
        `a review view needs a label of at most ${MAX_REVIEW_VIEW_LABEL} characters and a complete state`,
      );
    }
    if (reviewKind !== 'standard' || theme !== DEFAULT_WIDGET_THEME) {
      return err(400, 'INVALID_REVIEW_VIEW', 'review views are standard captures in the default light theme');
    }
    if (stateVersion === 0) {
      return err(400, 'REVIEW_VIEW_REQUIRES_STATE', 'review views need a widget with semantic state');
    }
    if (JSON.stringify(declared.state ?? null).length > MAX_REVIEW_VIEW_STATE_BYTES) {
      return err(400, 'INVALID_REVIEW_VIEW', 'review view state is too large');
    }
    view = { label, stateSha256: storeStateSnapshot(ctx.db, widgetId, declared.state ?? null) };
  }
  if (reviewKind !== 'standard' && reviewKind !== 'map-overview' && reviewKind !== 'map-detail') {
    return err(400, 'INVALID_REVIEW_KIND', 'reviewKind must be standard, map-overview, or map-detail');
  }
  if (reviewKind !== 'standard' && !isMapboxWidgetHtml(w.html) && !isRouteMapWidgetHtml(w.html)) {
    return err(400, 'NOT_MAP_WIDGET', 'map review views require a Mapbox or data-nanoclaw-route-map widget');
  }
  const mapIdentity = reviewKind === 'standard' ? null : mapContentIdentity(state?.state, reviewKind);
  try {
    const viewQuery = view ? `&stateSnapshot=${view.stateSha256}` : '';
    const bytes = await ctx.rasterize(`${ctx.publicUrlBase}/widget/${widgetId}?mode=review&theme=${theme}${viewQuery}`);
    const capture = writeScreenshotCapture(
      ctx.db,
      widgetId,
      w.htmlRevision,
      stateVersion,
      createHash('sha256').update(bytes).digest('hex'),
      {
        reviewKind,
        mapContentSha256: mapIdentity?.sha256 ?? null,
        mapCamera: mapIdentity?.camera ?? null,
        theme,
        view,
      },
    );
    return {
      status: 200,
      contentType: 'image/png',
      body: bytes,
      headers: {
        'x-nanoclaw-screenshot-id': capture.id,
        'x-nanoclaw-html-revision': String(capture.htmlRevision),
        'x-nanoclaw-state-version': String(capture.stateVersion),
        'x-nanoclaw-png-sha256': capture.pngSha256,
        'x-nanoclaw-review-kind': capture.reviewKind,
        'x-nanoclaw-theme': theme,
        'x-nanoclaw-widget-lifecycle': w.status,
        ...(capture.viewLabel ? { 'x-nanoclaw-review-view': encodeURIComponent(capture.viewLabel) } : {}),
        ...(capture.mapContentSha256 ? { 'x-nanoclaw-map-content-sha256': capture.mapContentSha256 } : {}),
      },
    };
  } catch (error) {
    if (error instanceof WidgetReviewStaleError) return err(409, error.code, error.message);
    return err(503, 'REVIEW_SCREENSHOT_FAILED', String((error as Error).message));
  }
}

const REVIEWER_ROUTES: readonly ModelRoute[] = ['codex-oauth', 'claude-oauth'];

function parseReviewModel(value: unknown): ModelIdentity | null {
  const entry = value as { route?: unknown; model?: unknown } | null | undefined;
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.route !== 'string' || !(MODEL_ROUTES as readonly string[]).includes(entry.route)) return null;
  if (typeof entry.model !== 'string' || !entry.model.trim()) return null;
  return { route: entry.route as ModelRoute, model: entry.model.trim() };
}

function bearerOf(authorization: string | undefined): string | undefined {
  return /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
}

function startReviewRequest(ctx: WidgetRouteContext, widgetId: string, req: WidgetRequest): WidgetResponse {
  if (!ctx.reviewRequests) return err(503, 'REVIEWER_UNAVAILABLE', 'the Host reviewer is not configured');
  const w = getWidget(ctx.db, widgetId);
  if (!w) return err(404, 'NOT_FOUND', 'widget not found');
  if (w.deletedAt != null) return gone();
  if (!isDraft(w)) return err(409, 'FINALIZED', PUBLISHED_MESSAGE);
  const limited = reviewLimitRefusal(ctx, w.id);
  if (limited) return limited;
  const contractViolation = findWidgetVisualContractViolation(w.html, undefined, { hasStyleSet: !!w.style });
  if (contractViolation) return err(409, 'VISUAL_CONTRACT_INVALID', contractViolation);
  const themeViolation =
    findWidgetThemeViolation(w.html, { styleSet: !!w.style }) ?? findFixedPaperViolation(w.html, !!w.style);
  if (themeViolation) return err(409, 'THEME_TOKEN_REQUIRED', themeViolation);
  const body = (req.body || {}) as { reviewKind?: unknown; reviewViews?: unknown };
  const reviewKind = body.reviewKind ?? 'standard';
  if (reviewKind !== 'standard' && reviewKind !== 'map-overview' && reviewKind !== 'map-detail') {
    return err(400, 'INVALID_REVIEW_KIND', 'reviewKind must be standard, map-overview, or map-detail');
  }
  if (w.style) {
    const results = runStyleChecks(w.style, w.html);
    if (failedChecks(results).length > 0) {
      recordStyleCheckRun(ctx.db, w.id, w.htmlRevision, results);
      return jsonResp(409, {
        error: { code: 'STYLE_CHECK_FAILED', message: describeFailedChecks(results) },
        styleChecks: results,
      });
    }
  }
  const reviewViews = body.reviewViews ?? [];
  if (!Array.isArray(reviewViews) || reviewViews.length > MAX_REVIEW_VIEWS) {
    return err(400, 'INVALID_REVIEW_VIEW', `declare at most ${MAX_REVIEW_VIEWS} review views`);
  }
  if (reviewViews.length > 0 && reviewKind !== 'standard') {
    return err(
      400,
      'INVALID_REVIEW_VIEW',
      'review views apply to standard reviews; route maps use map-overview and map-detail',
    );
  }
  const views: Array<{ label: string; state: unknown }> = [];
  for (const view of reviewViews as Array<{ label?: unknown; state?: unknown } | null>) {
    if (!view || typeof view.label !== 'string' || !('state' in view)) {
      return err(400, 'INVALID_REVIEW_VIEW', 'each review view needs a label and a complete state');
    }
    views.push({ label: view.label, state: view.state });
  }
  const unanswered = feedbackAwaitingResponse(listFeedback(ctx.db, widgetId));
  if (unanswered.length > 0) {
    return jsonResp(409, {
      error: {
        code: 'FEEDBACK_RESPONSE_REQUIRED',
        message: `answer ${unanswered.map((item) => item.label).join(', ')} with revise_widget before requesting another review`,
      },
      feedbackAwaitingResponse: unanswered.map(describeFeedback),
    });
  }
  const started = ctx.reviewRequests.start({
    ctx,
    widgetId,
    reviewKind,
    reviewViews: views,
    bearer: bearerOf(req.authorization),
  });
  if (!started.started) {
    return jsonResp(409, {
      error: { code: 'REVIEW_IN_PROGRESS', message: 'an independent review of this widget is already running' },
      requestId: started.requestId,
    });
  }
  return jsonResp(202, { requestId: started.requestId, status: 'queued' });
}

export function recordHostReview(ctx: WidgetRouteContext, widgetId: string, rawBody: unknown): WidgetResponse {
  const w = getWidget(ctx.db, widgetId);
  if (!w) return err(404, 'NOT_FOUND', 'widget not found');
  if (w.deletedAt != null) return gone();
  if (!isDraft(w)) return err(409, 'FINALIZED', PUBLISHED_MESSAGE);
  if (countVisualReviews(ctx, w.id) >= MAX_WIDGET_REVIEWS) {
    return err(409, 'REVIEW_LIMIT_REACHED', `this widget has had its ${MAX_WIDGET_REVIEWS} reviews`);
  }
  const contractViolation = findWidgetVisualContractViolation(w.html, undefined, { hasStyleSet: !!w.style });
  if (contractViolation) return err(409, 'VISUAL_CONTRACT_INVALID', contractViolation);
  const themeViolation =
    findWidgetThemeViolation(w.html, { styleSet: !!w.style }) ?? findFixedPaperViolation(w.html, !!w.style);
  if (themeViolation) return err(409, 'THEME_TOKEN_REQUIRED', themeViolation);
  const body = (rawBody || {}) as {
    screenshotId?: unknown;
    design?: Partial<VisualReviewDimension>;
    informationAccuracy?: Partial<VisualReviewDimension>;
    aesthetics?: Partial<VisualReviewDimension>;
    kindClassification?: Partial<WidgetKindClassification>;
    styleCompliance?: Partial<WidgetStyleCompliance>;
    copyTone?: Partial<VisualReviewDimension>;
    revisionInstructions?: unknown;
    darkScreenshotId?: unknown;
    designLayer?: unknown;
    feedback?: unknown;
    priorFeedbackChecks?: unknown;
    viewScreenshotIds?: unknown;
    reviewer?: unknown;
    author?: unknown;
  };
  const reviewer = parseReviewModel(body.reviewer);
  const author = parseReviewModel(body.author);
  if (!reviewer || !author || !REVIEWER_ROUTES.includes(reviewer.route)) {
    return err(
      400,
      'INVALID_REVIEWER',
      'reviewer (codex-oauth or claude-oauth) and author routes with model ids are required',
    );
  }
  if (modelFamilyOf(reviewer) === modelFamilyOf(author)) {
    return err(409, 'SAME_FAMILY_REVIEWER', "a review by the author's own model family is not recorded");
  }
  const dimensions = [body.design, body.informationAccuracy, body.aesthetics, body.copyTone];
  const validDimension = (dimension: Partial<VisualReviewDimension> | undefined) =>
    !!dimension &&
    (dimension.status === 'pass' || dimension.status === 'revise') &&
    typeof dimension.justification === 'string' &&
    dimension.justification.trim().length >= 12;
  const kindClassification = body.kindClassification;
  const styleCompliance = body.styleCompliance;
  const declaredKind = w.artifactKind;
  const validKindClassification =
    !!kindClassification &&
    typeof kindClassification.observedKind === 'string' &&
    typeof kindClassification.matchesDeclaredKind === 'boolean' &&
    typeof kindClassification.justification === 'string' &&
    kindClassification.justification.trim().length >= 12 &&
    (!kindClassification.matchesDeclaredKind || kindClassification.observedKind === declaredKind);
  const validStyleCompliance =
    !!styleCompliance &&
    validDimension(styleCompliance) &&
    typeof styleCompliance.almaLikeComposition === 'boolean' &&
    (!styleCompliance.almaLikeComposition || styleCompliance.status === 'revise');
  const designLayer = parseDesignLayer(body.designLayer);
  if (
    typeof body.screenshotId !== 'string' ||
    !dimensions.every(validDimension) ||
    !validKindClassification ||
    !validStyleCompliance ||
    !designLayer
  ) {
    return err(
      400,
      'INVALID_VISUAL_REVIEW',
      'screenshotId, the design, information-accuracy, aesthetics and copy-tone verdicts, explicit kind classification, anti-Alma style compliance, and the three design-layer answers with substantive justifications are required',
    );
  }
  const needsDark = needsDarkReview(w.html);
  if (needsDark && typeof body.darkScreenshotId !== 'string') {
    return err(
      400,
      'DARK_SCREENSHOT_REQUIRED',
      'a widget with a theme-following palette needs a dark-theme capture reviewed alongside the light one',
    );
  }
  const mustRevise =
    [body.design, body.informationAccuracy, body.copyTone].some((dimension) => dimension?.status === 'revise') ||
    !kindClassification.matchesDeclaredKind ||
    styleCompliance.status === 'revise' ||
    styleCompliance.almaLikeComposition;
  const revisionInstructions = typeof body.revisionInstructions === 'string' ? body.revisionInstructions.trim() : '';
  if (mustRevise && revisionInstructions.length < 12) {
    return err(400, 'REVISION_INSTRUCTIONS_REQUIRED', 'a revise verdict requires actionable revisionInstructions');
  }
  const viewScreenshotIds = body.viewScreenshotIds ?? [];
  if (
    !Array.isArray(viewScreenshotIds) ||
    viewScreenshotIds.length > MAX_REVIEW_VIEWS ||
    !viewScreenshotIds.every((viewId) => typeof viewId === 'string')
  ) {
    return err(400, 'INVALID_REVIEW_VIEW', `viewScreenshotIds lists at most ${MAX_REVIEW_VIEWS} view captures`);
  }
  const items = listFeedback(ctx.db, widgetId);
  const unanswered = feedbackAwaitingResponse(items);
  if (unanswered.length > 0) {
    return err(
      409,
      'FEEDBACK_RESPONSE_REQUIRED',
      `answer ${unanswered.map((item) => item.label).join(', ')} with revise_widget before requesting another review`,
    );
  }
  const revised = new Set<FeedbackDimension>(
    BLOCKING_DIMENSIONS.filter((dimension) =>
      dimension === 'kindClassification'
        ? !kindClassification.matchesDeclaredKind
        : dimension === 'styleCompliance'
          ? styleCompliance.status === 'revise' || styleCompliance.almaLikeComposition
          : (body[dimension] as Partial<VisualReviewDimension> | undefined)?.status === 'revise',
    ),
  );
  let feedback;
  let priorChecks;
  try {
    feedback = body.feedback === undefined ? null : parseReviewFeedback(body.feedback, revised);
    priorChecks = parseFeedbackChecks(body.priorFeedbackChecks, feedbackAwaitingCheck(items));
  } catch (error) {
    const response = feedbackError(error);
    if (response) return response;
    throw error;
  }
  try {
    return jsonResp(
      200,
      writeVisualReview(ctx.db, widgetId, body.screenshotId, {
        design: body.design as VisualReviewDimension,
        informationAccuracy: body.informationAccuracy as VisualReviewDimension,
        aesthetics: body.aesthetics as VisualReviewDimension,
        kindClassification: kindClassification as WidgetKindClassification,
        styleCompliance: styleCompliance as WidgetStyleCompliance,
        copyTone: body.copyTone as VisualReviewDimension,
        revisionInstructions: revisionInstructions || null,
        darkScreenshotId: needsDark ? (body.darkScreenshotId as string) : null,
        designLayer,
        feedback,
        priorChecks,
        viewScreenshotIds: viewScreenshotIds as string[],
        reviewer,
        author,
      }),
    );
  } catch (error) {
    if (error instanceof WidgetReviewStaleError) return err(409, error.code, error.message);
    throw error;
  }
}

export async function handleWidgetRequest(ctx: WidgetRouteContext, req: WidgetRequest): Promise<WidgetResponse> {
  const { pathname, query } = parseUrl(req.url);

  if (pathname === '/api/map-sources/osm-route' && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    if (!ctx.resolveOsmRoute) return err(503, 'ROUTE_SOURCE_UNAVAILABLE', 'OSM route resolver is not configured');
    const body = (req.body || {}) as { sourceId?: unknown; simplifyToleranceM?: unknown };
    const sourceId = Number(body.sourceId);
    const tolerance = body.simplifyToleranceM === undefined ? undefined : Number(body.simplifyToleranceM);
    if (!Number.isInteger(sourceId) || sourceId <= 0 || (tolerance !== undefined && !Number.isFinite(tolerance))) {
      return err(400, 'INVALID_BODY', 'sourceId must be a positive OSM relation id and tolerance must be numeric');
    }
    try {
      return jsonResp(200, await ctx.resolveOsmRoute(sourceId, tolerance));
    } catch (error) {
      return err(502, 'ROUTE_SOURCE_FAILED', String((error as Error).message));
    }
  }

  let m = pathname.match(/^\/widget\/(widget_[0-9a-f]{32})$/);
  if (m && req.method === 'GET') {
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    const requestedMode = query.get('mode');
    const mode =
      requestedMode === 'rasterize' || requestedMode === 'review' || requestedMode === 'snapshot'
        ? requestedMode
        : 'standard';
    if (mode === 'standard' && w.replacedByWidgetId) {
      const current = currentWidgetId(ctx.db, w.id);
      const search = query.toString();
      return {
        status: 302,
        contentType: 'text/plain; charset=utf-8',
        body: '',
        headers: { Location: `${current}${search ? `?${search}` : ''}` },
      };
    }
    const captureId = mode === 'snapshot' ? query.get('capture') : null;
    const capture = captureId ? resolveCaptureSnapshot(ctx.db, w.id, captureId) : null;
    if (mode === 'snapshot' && !capture)
      return err(404, 'SNAPSHOT_NOT_FOUND', 'no redrawable snapshot for this capture');
    const stateSnapshot = mode === 'review' ? query.get('stateSnapshot') : null;
    if (
      stateSnapshot &&
      (!STATE_SNAPSHOT_PATTERN.test(stateSnapshot) || !getStateSnapshot(ctx.db, w.id, stateSnapshot))
    ) {
      return err(404, 'SNAPSHOT_NOT_FOUND', 'state snapshot not found for this widget');
    }
    const requestedTheme = mode === 'review' || mode === 'snapshot' ? query.get('theme') : null;
    const theme = requestedTheme == null ? DEFAULT_WIDGET_THEME : normalizeWidgetTheme(requestedTheme);
    if (!theme) return err(400, 'INVALID_THEME', `theme must be one of ${WIDGET_THEMES.join(', ')}`);
    const publication = mode === 'rasterize' ? requestedPublication(ctx, w.id, query) : undefined;
    if (publication === null) return err(404, 'PUBLICATION_NOT_FOUND', 'publication not found for this widget');
    const record = mode === 'standard' && !isDraft(w);
    const currentReview = record ? getCurrentVisualReview(ctx.db, w.id) : null;
    return htmlResp(
      200,
      buildRenderPage(
        {
          id: w.id,
          title: w.title,
          html: capture ? capture.html : publication ? publication.htmlSnapshot : w.html,
          isStreaming: publication || capture ? false : isDraft(w),
          publicationId: publication?.id,
          captureId: capture ? (captureId ?? undefined) : undefined,
          stateSnapshot: stateSnapshot ?? undefined,
          theme,
          mapboxPublicToken: ctx.mapboxPublicToken,
          loopbackToken: ctx.loopbackToken,
          reviewRecord: record
            ? {
                style: w.style ?? null,
                kind: w.artifactKind,
                designCase: w.designCase ?? null,
                sampleUrl: w.style ? styleSampleUrl(w.style) : null,
                sketchUrl: w.style ? `/widget/style-sketches/${w.style.drawId}` : null,
                styleChecks: listStyleCheckRuns(ctx.db, w.id),
                trail: buildReviewTrail(ctx.db, w.id),
                current:
                  currentReview?.status === 'pass'
                    ? {
                        htmlRevision: currentReview.htmlRevision,
                        stateVersion: currentReview.stateVersion,
                        designJustification: currentReview.design.justification,
                        informationJustification: currentReview.informationAccuracy.justification,
                        aestheticsJustification: currentReview.aesthetics.justification,
                        aestheticsStatus: currentReview.aesthetics.status,
                        kindJustification: currentReview.kindClassification.justification,
                        styleJustification: currentReview.styleCompliance.justification,
                        copyJustification: currentReview.copyTone?.justification,
                        designLayer: currentReview.designLayer ?? undefined,
                      }
                    : undefined,
              }
            : undefined,
        },
        mode,
      ),
    );
  }

  if (pathname === '/widgets' && req.method === 'GET') {
    const ok =
      !!ctx.dashboardSecret &&
      (query.get('key') === ctx.dashboardSecret || req.authorization === `Bearer ${ctx.dashboardSecret}`);
    if (!ok) return htmlResp(401, buildGalleryUnauthorizedPage());
    const limit = Math.min(Math.max(Number(query.get('limit') ?? '50'), 1), 200);
    const cursor = query.get('cursor') || null;
    const agentGroupId = query.get('agentGroupId') ?? undefined;
    const r = listWidgets(ctx.db, { agentGroupId, limit, cursor });
    return htmlResp(
      200,
      buildGalleryPage({
        items: r.widgets.map((w) => ({
          id: w.id,
          title: w.title,
          createdAt: w.createdAt,
          status: w.status,
          createdByAgentGroup: w.createdByAgentGroup,
        })),
        nextCursor: r.nextCursor,
        secret: ctx.dashboardSecret!,
        agentGroupId,
      }),
    );
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/html$/);
  if (m && req.method === 'GET') {
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    const snapshot = query.get('capture') ? requestedSnapshot(ctx, w.id, query) : undefined;
    if (snapshot === null) return err(404, 'SNAPSHOT_NOT_FOUND', 'no redrawable snapshot for this capture');
    if (snapshot?.html != null) {
      return jsonResp(200, {
        html: sanitizeUserHtml(snapshot.html),
        isStreaming: false,
        theme: DEFAULT_WIDGET_THEME,
        description: w.description,
      });
    }
    const publication = requestedPublication(ctx, w.id, query);
    if (publication === null) return err(404, 'PUBLICATION_NOT_FOUND', 'publication not found for this widget');
    if (publication) {
      return jsonResp(200, {
        html: sanitizeUserHtml(publication.htmlSnapshot),
        isStreaming: false,
        theme: DEFAULT_WIDGET_THEME,
        description: w.description,
      });
    }
    const wantsVisualContract = query.get('include') === 'visualContract' || !!ctx.writeAuth?.(req.authorization);
    const wantsReviewContext = !ctx.writeAuth || ctx.writeAuth(req.authorization);
    return jsonResp(200, {
      html: sanitizeUserHtml(w.html),
      isStreaming: isDraft(w),
      theme: DEFAULT_WIDGET_THEME,
      description: w.description,
      ...(wantsVisualContract ? { visualContract: analyzeWidgetVisualContract(w.html) } : {}),
      ...(wantsVisualContract && wantsReviewContext ? reviewContext(ctx, w) : {}),
    });
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\.png$/);
  if (m && req.method === 'GET') return publishedWidgetPng(ctx, m[1], query);

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/review-screenshot$/);
  if (m && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    return captureReviewScreenshot(ctx, m[1], req.body);
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/review-requests$/);
  if (m && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    return startReviewRequest(ctx, m[1], req);
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/review-requests\/(review_[0-9a-f]{32})$/);
  if (m && req.method === 'GET') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    if (!ctx.reviewRequests) return err(503, 'REVIEWER_UNAVAILABLE', 'the Host reviewer is not configured');
    const status = ctx.reviewRequests.get(m[1], m[2]);
    if (!status) {
      return err(
        404,
        'REVIEW_REQUEST_NOT_FOUND',
        'review request not found; the Host may have restarted. Request a new independent review.',
      );
    }
    return jsonResp(200, status);
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/visual-review$/);
  if (m && req.method === 'POST') {
    return err(
      403,
      'REVIEW_VERDICT_HOST_ONLY',
      'Review verdicts, feedback and checks are written by the Host only; this endpoint accepts none. ' +
        'Restart the session so request_independent_widget_review asks the Host to run the independent reviewer.',
    );
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/finalize$/);
  if (m && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    if (!isDraft(w)) {
      const existing = getLatestWidgetPublication(ctx.db, w.id);
      if (!existing) return err(409, 'PUBLICATION_MISSING', 'published widget has no publication record');
      const caller = ctx.callerSession?.(req.authorization);
      const replacedRow = w.replacesWidgetId ? getWidget(ctx.db, w.replacesWidgetId) : null;
      const replacedWidget = replacedRow
        ? { widget: replacedRow, publication: getLatestWidgetPublication(ctx.db, replacedRow.id) }
        : null;
      return jsonResp(200, {
        id: w.id,
        status: w.status,
        htmlRevision: w.htmlRevision,
        didFinalize: false,
        attachmentOwner: caller === undefined || caller === existing.sessionId,
        publication: publicationResponse(existing),
        ...(replacedWidget ? { replaced: replacedResponse(replacedWidget) } : {}),
      });
    }
    const body = (req.body || {}) as { html?: string; declinedAdvice?: unknown };
    const finalHtml = typeof body.html === 'string' ? normalizeWidgetPalette(body.html) : w.html;
    const themeViolation =
      findWidgetThemeViolation(finalHtml, { styleSet: !!w.style }) ?? findFixedPaperViolation(finalHtml, !!w.style);
    if (themeViolation) return err(400, 'THEME_TOKEN_REQUIRED', themeViolation);
    const expectedKind = w.artifactKind ?? undefined;
    const contractViolation = findWidgetVisualContractViolation(finalHtml, expectedKind, {
      hasStyleSet: !!w.style,
    });
    if (contractViolation) return err(409, 'VISUAL_CONTRACT_INVALID', contractViolation);

    const finalState = getWidgetState(ctx.db, m[1]);
    const finalSemantic = finalState?.state && typeof finalState.state === 'object' ? (finalState.state as any) : null;
    const finalRoutes = Array.isArray(finalSemantic?.routes) ? finalSemantic.routes : [];
    if (finalRoutes.length > 0 && !hasOperationalMapboxHtml(finalHtml)) {
      return err(
        409,
        'MAPBOX_RUNTIME_REQUIRED',
        'Interactive vector routes require the pinned Mapbox GL runtime and a real mapboxgl.Map instance; a marker attribute or custom no-basemap canvas is not sufficient.',
      );
    }
    const finalIsRouteMap = isRouteMapWidgetHtml(w.html) || isRouteMapWidgetHtml(finalHtml);
    if (finalIsRouteMap && !hasOperationalMapboxHtml(finalHtml)) {
      const routeGeometryError = requireRouteGeometryVerification(ctx, m[1], finalState?.state, finalHtml);
      if (routeGeometryError) return routeGeometryError;
      return err(
        409,
        'MAPBOX_RUNTIME_REQUIRED',
        'Standalone route-map widgets require the pinned Mapbox GL runtime and a real mapboxgl.Map instance; official raster maps may appear only as supporting context inside that operational map.',
      );
    }
    if (ctx.requireVisualReview) {
      const limitRefusal = reviewLimitPublishRefusal(ctx, m[1]);
      if (limitRefusal) return limitRefusal;
      if (typeof body.html === 'string' && body.html !== w.html) {
        return err(
          409,
          'VISUAL_REVIEW_STALE',
          'Widget HTML changed after screenshot review. Revise the draft, capture a new screenshot, and reassess.',
        );
      }
      const visualReview = getCurrentVisualReview(ctx.db, m[1]);
      if (!visualReview) {
        return err(
          409,
          'VISUAL_REVIEW_REQUIRED',
          'Request an independent review of a fresh widget screenshot before publishing.',
        );
      }
      if (visualReview.status !== 'pass') {
        return err(
          409,
          'VISUAL_REVIEW_INCOMPLETE',
          visualReview.revisionInstructions ?? 'The screenshot review requires revision before publishing.',
        );
      }
      if (!visualReview.copyTone) {
        return err(
          409,
          'VISUAL_REVIEW_REQUIRED',
          'This review predates the copy-tone verdict. Request a new independent review before publishing.',
        );
      }
    }
    if (isMapboxWidgetHtml(w.html) || isMapboxWidgetHtml(finalHtml)) {
      if (typeof body.html === 'string' && body.html !== w.html) {
        return err(
          409,
          'MAP_REVIEW_STALE',
          'Map HTML changed after verification. Stream this exact draft, run verify_map_markers, then finalize unchanged.',
        );
      }
      const currentState = getWidgetState(ctx.db, m[1]);
      const semantic =
        currentState?.state && typeof currentState.state === 'object' ? (currentState.state as any) : null;
      const places = Array.isArray(semantic?.places) ? semantic.places : [];
      const routes = Array.isArray(semantic?.routes) ? semantic.routes : [];
      const routeGeometryPresent = routes.length > 0 || hasLiteralRouteGeometry(finalHtml);
      if (!semantic || (places.length === 0 && !routeGeometryPresent)) {
        return err(
          409,
          'MAP_SEMANTIC_STATE_REQUIRED',
          'Map widgets must persist every labelled place and route in semantic state.',
        );
      }
      if (places.length > 0) {
        const verification = getCurrentMarkerVerification(ctx.db, m[1]);
        if (!verification) {
          return err(
            409,
            'MAP_REVIEW_REQUIRED',
            'Map places require verify_map_markers evidence for the current HTML revision and state version.',
          );
        }
        if (verification.status !== 'pass') {
          return err(
            409,
            'MAP_REVIEW_INCOMPLETE',
            `Map marker verification is ${verification.status}; correct failed geometry before finalization.`,
          );
        }
      }
      if (routeGeometryPresent) {
        const routeGeometryError = requireRouteGeometryVerification(ctx, m[1], currentState?.state, finalHtml);
        if (routeGeometryError) return routeGeometryError;
        if (ctx.requireVisualReview) {
          const multiViewError = requireMapMultiViewReview(ctx, m[1], currentState?.state);
          if (multiViewError) return multiViewError;
        }
      }
    }
    let declines;
    try {
      declines = parseFeedbackResponses(body.declinedAdvice, listFeedback(ctx.db, m[1]), 'publication');
    } catch (error) {
      const response = feedbackError(error);
      if (response) return response;
      throw error;
    }
    let published;
    try {
      published = publishWidget(ctx.db, m[1], {
        html: body.html,
        declines,
        sessionId: ctx.callerSession?.(req.authorization),
      });
    } catch (error) {
      if (error instanceof WidgetNotPublishableError) {
        return error.code === 'DELETED' ? gone() : err(409, error.code, error.message);
      }
      throw error;
    }
    if (published.created) ctx.onWidgetsChanged?.();
    return jsonResp(200, {
      id: published.widget.id,
      status: published.widget.status,
      htmlRevision: published.widget.htmlRevision,
      didFinalize: published.created,
      attachmentOwner: true,
      publication: publicationResponse(published.publication),
      ...(published.replaced ? { replaced: replacedResponse(published.replaced) } : {}),
    });
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/withdraw$/);
  if (m && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const body = (req.body || {}) as { agentGroupId?: unknown };
    if (typeof body.agentGroupId !== 'string' || !body.agentGroupId) {
      return err(400, 'INVALID_BODY', 'agentGroupId required');
    }
    const result = withdrawWidget(ctx.db, m[1], body.agentGroupId);
    if (result.state === 'not-found') return err(404, 'NOT_FOUND', 'no widget with this id in this agent group');
    if (result.state === 'draft') {
      return err(409, 'NOT_PUBLISHED', 'widget is still a draft; nothing was sent, so there is nothing to withdraw');
    }
    if (!result.alreadyWithdrawn) ctx.onWidgetsChanged?.();
    return jsonResp(200, {
      widgetIds: result.widgetIds,
      title: result.title,
      alreadyWithdrawn: result.alreadyWithdrawn,
      images: result.publications.map((publication) => ({
        widgetId: publication.widgetId,
        attachmentMessageId: publication.attachmentMessageId,
        sessionId: publication.sessionId,
      })),
    });
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/verify-map-routes$/);
  if (m && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    if (!isDraft(w)) return err(409, 'FINALIZED', PUBLISHED_MESSAGE);
    if (!isMapboxWidgetHtml(w.html))
      return err(400, 'NOT_MAP_WIDGET', 'widget HTML is not marked data-nanoclaw-mapbox');
    if (!ctx.verifyMapRoutes) return err(503, 'ROUTE_ORACLE_UNAVAILABLE', 'map route verifier is not configured');
    const body = (req.body || {}) as { claims?: RouteClaim[] };
    if (!Array.isArray(body.claims) || body.claims.length === 0 || body.claims.length > 50) {
      return err(400, 'INVALID_BODY', 'claims must contain 1..50 route claims');
    }
    const state = getWidgetState(ctx.db, m[1]);
    if (!state || state.state == null)
      return err(409, 'MAP_STATE_REQUIRED', 'route verification requires non-null semantic state');
    const coverageError = routeClaimsMatchSemanticState(state.state, body.claims);
    if (coverageError) return err(409, 'MAP_ROUTE_CLAIM_COVERAGE_INVALID', coverageError);
    const receipt = await ctx.verifyMapRoutes(body.claims);
    try {
      const stored = writeRouteVerification(ctx.db, m[1], w.htmlRevision, state.version, receipt.status, receipt);
      return jsonResp(200, {
        ...receipt,
        widgetId: m[1],
        htmlRevision: stored.htmlRevision,
        stateVersion: stored.stateVersion,
      });
    } catch (error) {
      if (error instanceof WidgetReviewStaleError) return err(409, 'MAP_REVIEW_STALE', error.message);
      throw error;
    }
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/verify-map-markers$/);
  if (m && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    if (!isDraft(w)) return err(409, 'FINALIZED', PUBLISHED_MESSAGE);
    if (!isMapboxWidgetHtml(w.html)) {
      return err(400, 'NOT_MAP_WIDGET', 'widget HTML is not marked data-nanoclaw-mapbox');
    }
    if (!ctx.verifyMapMarkers) {
      return err(503, 'MAP_ORACLE_UNAVAILABLE', 'map marker verifier is not configured');
    }
    const body = (req.body || {}) as { claims?: MarkerClaim[] };
    if (!Array.isArray(body.claims) || body.claims.length === 0 || body.claims.length > 200) {
      return err(400, 'INVALID_BODY', 'claims must contain 1..200 marker claims');
    }
    const state = getWidgetState(ctx.db, m[1]);
    if (!state || state.state == null) {
      return err(409, 'MAP_STATE_REQUIRED', 'map verification requires non-null semantic state');
    }
    const coverageError = markerClaimsMatchSemanticState(state.state, body.claims);
    if (coverageError) return err(409, 'MAP_CLAIM_COVERAGE_INVALID', coverageError);
    const receipt = await ctx.verifyMapMarkers(body.claims);
    try {
      const stored = writeMarkerVerification(ctx.db, m[1], w.htmlRevision, state.version, receipt.status, receipt);
      return jsonResp(200, {
        ...receipt,
        widgetId: m[1],
        htmlRevision: stored.htmlRevision,
        stateVersion: stored.stateVersion,
      });
    } catch (error) {
      if (error instanceof WidgetReviewStaleError) return err(409, 'MAP_REVIEW_STALE', error.message);
      throw error;
    }
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/prompt-status$/);
  if (m && req.method === 'GET') {
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    if (!w.createdBySession) {
      return err(409, 'NO_SESSION', 'widget has no createdBySession — cannot route prompt');
    }
    return jsonResp(200, await ctx.getWidgetPromptStatus({ widgetId: m[1], sessionId: w.createdBySession }));
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/send-prompt$/);
  if (m && req.method === 'POST') {
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    if (!w.createdBySession) {
      return err(409, 'NO_SESSION', 'widget has no createdBySession — cannot route prompt');
    }
    const body = (req.body || {}) as { text?: string };
    const text = String(body.text ?? '').trim();
    if (!text) return err(400, 'EMPTY_PROMPT', 'prompt text is required');
    if (ctx.acquirePromptAdmission && !ctx.acquirePromptAdmission(m[1])) {
      return err(409, 'AGENT_BUSY', 'Agent is already handling a request from this widget');
    }
    try {
      const current = await ctx.getWidgetPromptStatus({ widgetId: m[1], sessionId: w.createdBySession });
      if (current.status === 'pending') {
        return jsonResp(409, {
          error: { code: 'AGENT_BUSY', message: 'Agent is already handling a request from this widget' },
          ...current,
        });
      }
      ctx.logSendPrompt(m[1], text);
      const routed = await ctx.routeWidgetPrompt({ widgetId: m[1], sessionId: w.createdBySession, text });
      if (!routed) return err(503, 'ROUTE_UNAVAILABLE', 'Agent request could not be routed');
      return { status: 202, contentType: 'application/json', body: { accepted: true, routed, status: 'pending' } };
    } finally {
      ctx.releasePromptAdmission?.(m[1]);
    }
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})\/state$/);
  if (m && (req.method === 'GET' || req.method === 'PUT')) {
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    if (req.method === 'GET') {
      const snapshot = requestedSnapshot(ctx, w.id, query);
      if (snapshot === null) return err(404, 'SNAPSHOT_NOT_FOUND', 'state snapshot not found for this widget');
      if (snapshot) return jsonResp(200, { state: snapshot.state, version: snapshot.version });
      const publication = requestedPublication(ctx, w.id, query);
      if (publication === null) return err(404, 'PUBLICATION_NOT_FOUND', 'publication not found for this widget');
      if (publication) return jsonResp(200, { state: publication.stateSnapshot, version: publication.stateVersion });
      const s = getWidgetState(ctx.db, m[1]);
      return jsonResp(200, { state: s?.state ?? null, version: s?.version ?? 0 });
    }
    const body = (req.body || {}) as { state?: unknown; version?: number };
    try {
      const r = putWidgetState(
        ctx.db,
        m[1],
        body.state ?? null,
        typeof body.version === 'number' ? body.version : undefined,
      );
      ctx.onStateChanged?.(m[1], body.state ?? null, r.version);
      return jsonResp(200, { version: r.version });
    } catch (e) {
      if (e instanceof WidgetStateVersionError) {
        return err(409, 'VERSION_MISMATCH', e.message);
      }
      return err(400, 'INVALID_STATE', String((e as Error).message));
    }
  }

  m = pathname.match(/^\/api\/widgets\/(widget_[0-9a-f]{32})$/);
  if (m && req.method === 'PATCH') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const w = getWidget(ctx.db, m[1]);
    if (!w) return err(404, 'NOT_FOUND', 'widget not found');
    if (w.deletedAt != null) return gone();
    const body = (req.body || {}) as { html?: string; feedbackResponses?: unknown };
    if (typeof body.html !== 'string') return err(400, 'INVALID_BODY', 'html required');
    const expectedKind = w.artifactKind ?? undefined;
    const contractViolation = findWidgetVisualContractViolation(body.html, expectedKind, {
      hasStyleSet: !!w.style,
    });
    if (contractViolation) return err(400, 'VISUAL_CONTRACT_INVALID', contractViolation);
    const violation =
      findWidgetThemeViolation(body.html, { styleSet: !!w.style }) ??
      findFixedPaperViolation(body.html, !!w.style) ??
      (w.style ? findStyleColorViolation(w.style, body.html) : null);
    if (violation) return err(400, 'THEME_TOKEN_REQUIRED', violation);
    let responses;
    try {
      responses = parseFeedbackResponses(body.feedbackResponses, listFeedback(ctx.db, m[1]), 'revision');
    } catch (error) {
      const response = feedbackError(error);
      if (response) return response;
      throw error;
    }
    try {
      const updated = ctx.db.transaction(() => {
        const patched = patchWidgetHtml(ctx.db, m![1], normalizeWidgetPalette(body.html!));
        if (responses.length > 0) {
          recordFeedbackResponses(ctx.db, patched.id, responses, {
            source: 'revision',
            htmlRevision: patched.htmlRevision,
            stateVersion: getWidgetState(ctx.db, patched.id)?.version ?? 0,
          });
        }
        return patched;
      })();
      return jsonResp(200, {
        id: updated.id,
        status: updated.status,
        htmlRevision: updated.htmlRevision,
      });
    } catch (e) {
      return err(409, 'FINALIZED', `${String((e as Error).message)}. ${REWRITE_HINT}`);
    }
  }

  if (pathname === '/api/widgets/directions' && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const body = (req.body || {}) as {
      agentGroupId?: unknown;
      seed?: unknown;
      topic?: unknown;
      category?: unknown;
      skeleton?: unknown;
    };
    if (typeof body.agentGroupId !== 'string' || !body.agentGroupId) {
      return err(400, 'INVALID_BODY', 'agentGroupId required');
    }
    if (typeof body.seed !== 'string' || body.seed.length < 8 || body.seed.length > 200) {
      return err(400, 'INVALID_BODY', 'seed must be the calling tool use id');
    }
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    if (topic.length < 2 || topic.length > 200) {
      return err(
        400,
        'DIRECTION_INVALID',
        'topic must be one line of 2 to 200 characters naming what the widget shows',
      );
    }
    if (!isStyleCategory(body.category)) {
      return err(400, 'DIRECTION_INVALID', `category must be one of ${STYLE_CATEGORIES.join(', ')}`);
    }
    const category = body.category;
    const artwork = styleSet('artwork');
    let skeleton: string | null = null;
    if (category === 'artwork-plate') {
      const options = artwork.variable?.options ?? [];
      if (typeof body.skeleton !== 'string' || !options.some((option) => option.id === body.skeleton)) {
        return err(
          400,
          'DIRECTION_INVALID',
          `an artwork plate names its skeleton: one of ${options.map((option) => `${option.id} (${option.label})`).join(', ')}`,
        );
      }
      skeleton = body.skeleton;
    } else if (body.skeleton !== undefined) {
      return err(400, 'DIRECTION_INVALID', 'skeleton applies only to the artwork-plate category');
    }
    const agentGroupId = body.agentGroupId;
    const seed = body.seed;
    const draw = recordStyleDraw(ctx.db, {
      agentGroupId,
      seed,
      topic,
      draw: () => {
        const choice = drawStyle({
          category,
          recent: listRecentStyles(ctx.db, agentGroupId, STYLE_HISTORY_WINDOW),
          seed,
        });
        return skeleton ? { ...choice, variantId: skeleton } : choice;
      },
    });
    if (draw.agentGroupId !== agentGroupId) return err(409, 'DIRECTION_SEED_REUSED', 'seed belongs to another group');
    return jsonResp(200, styleDrawBody(ctx, draw));
  }

  m = pathname.match(/^\/api\/widgets\/directions\/(style_[0-9a-f]{32})(\/design-case)?$/);
  if (m && ((req.method === 'GET' && !m[2]) || (req.method === 'POST' && m[2]))) {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const agentGroupId =
      req.method === 'GET' ? query.get('agentGroupId') : (req.body as { agentGroupId?: unknown } | null)?.agentGroupId;
    const existing = getStyleDraw(ctx.db, m[1]!);
    if (!existing || existing.agentGroupId !== agentGroupId) {
      return err(400, 'DIRECTION_NOT_FOUND', 'directionId must come from choose_widget_direction in this group');
    }
    if (req.method === 'GET') return jsonResp(200, styleDrawBody(ctx, existing));
    if (!ctx.reviewRequests) return err(503, 'REVIEWER_UNAVAILABLE', 'the Host reviewer is not configured');
    if (existing.rulings) {
      return err(
        409,
        'DESIGN_CASE_ALREADY_RULED',
        'this design case is ruled; follow the ruling, a rejected item is not resubmitted',
      );
    }
    let draw = existing;
    let designCase;
    try {
      designCase = parseDesignCase((req.body as { designCase?: unknown } | null)?.designCase);
    } catch (error) {
      if (error instanceof DesignCaseInputError) return err(400, 'DESIGN_CASE_INVALID', error.message);
      throw error;
    }
    if (existing.designCase && canonicalJson(existing.designCase) !== canonicalJson(designCase)) {
      return err(
        409,
        'DESIGN_CASE_ALREADY_SUBMITTED',
        'this draw already has a different design case; a submitted case is not replaced',
      );
    }
    if (!existing.designCase) {
      if (existing.redrawOf && designCase.requests.some((request) => request.type === 'redraw')) {
        return err(
          400,
          'DESIGN_CASE_INVALID',
          'this draw already replaces a redrawn set; a second redraw is not available',
        );
      }
      const sketchViolation = findWidgetThemeViolation(designCase.sketchHtml, { styleSet: true });
      if (sketchViolation) return err(400, 'DESIGN_CASE_INVALID', `sketchHtml: ${sketchViolation}`);
      try {
        draw = recordDesignCase(ctx.db, existing.id, designCase);
      } catch (error) {
        if (error instanceof DesignCaseStateError) return err(409, error.code, error.message);
        throw error;
      }
    }
    ctx.reviewRequests.startDesignCaseRuling({ ctx, drawId: draw.id, bearer: bearerOf(req.authorization) });
    return jsonResp(202, styleDrawBody(ctx, draw));
  }

  m = pathname.match(/^\/api\/widgets\/style-sets\/([a-z]+)\/sample$/);
  if (m && req.method === 'GET') {
    const set = findStyleSet(m[1]!);
    if (!set) return err(404, 'NOT_FOUND', 'unknown style set');
    const variant = query.get('variant');
    if (variant && !findVariant(set, variant)) return err(404, 'NOT_FOUND', 'unknown variant');
    return jsonResp(200, { html: variantSample(set, variant), isStreaming: false });
  }
  m = pathname.match(/^\/api\/widgets\/style-sketches\/(style_[0-9a-f]{32})$/);
  if (m && req.method === 'GET') {
    const draw = getStyleDraw(ctx.db, m[1]!);
    if (!draw?.designCase) return err(404, 'NOT_FOUND', 'no sketch for this draw');
    return jsonResp(200, { html: draw.designCase.sketchHtml, isStreaming: false });
  }
  m = pathname.match(/^\/widget\/(style-sets\/[a-z]+|style-sketches\/style_[0-9a-f]{32})$/);
  if (m && req.method === 'GET') {
    const sourcePath = m[1]!.startsWith('style-sets/')
      ? `/api/widgets/${m[1]}/sample${query.get('variant') ? `?variant=${encodeURIComponent(query.get('variant')!)}` : ''}`
      : `/api/widgets/${m[1]}`;
    const set = m[1]!.startsWith('style-sets/') ? findStyleSet(m[1]!.slice('style-sets/'.length)) : null;
    if (m[1]!.startsWith('style-sets/') && !set) return err(404, 'NOT_FOUND', 'unknown style set');
    const draw = set ? null : getStyleDraw(ctx.db, m[1]!.slice('style-sketches/'.length));
    if (!set && !draw?.designCase) return err(404, 'NOT_FOUND', 'no sketch for this draw');
    const title = set ? `${set.number} ${set.name}：样张` : '设计案草图';
    return htmlResp(
      200,
      buildStaticRenderPage({
        title,
        sourcePath,
        loopbackToken: ctx.loopbackToken,
        isotypeSprite: set?.icons === 'isotype',
      }),
    );
  }

  if (pathname === '/api/widgets' && req.method === 'POST') {
    const denied = writeAuthDenied(ctx, req);
    if (denied) return denied;
    const body = (req.body || {}) as any;
    if (typeof body.agentGroupId !== 'string' || !body.agentGroupId) {
      return err(400, 'INVALID_BODY', 'agentGroupId required');
    }
    if (body.title && typeof body.title === 'string' && body.title.length > 200) {
      return err(400, 'INVALID_BODY', 'title too long (max 200)');
    }
    if (typeof body.html !== 'string') return err(400, 'INVALID_BODY', 'html required');
    let style: (StyleChoice & { drawId: string }) | null = null;
    let designCase: NonNullable<WidgetRow['designCase']> | null = null;
    const kind = widgetArtifactKindOf(body.html);
    let replaces: WidgetRow | null = null;
    if (body.replacesWidgetId != null) {
      const target = typeof body.replacesWidgetId === 'string' ? body.replacesWidgetId : '';
      const blocker = replacementBlocker(ctx.db, target, body.agentGroupId);
      if (blocker) return err(409, 'REPLACEMENT_INVALID', `replacesWidgetId: ${blocker}`);
      replaces = getWidget(ctx.db, target);
    }
    if (body.directionId == null && replaces?.style && replaces.designCase) {
      style = replaces.style;
      designCase = replaces.designCase;
    } else if (body.directionId != null) {
      const draw = typeof body.directionId === 'string' ? getStyleDraw(ctx.db, body.directionId) : null;
      if (!draw || draw.agentGroupId !== body.agentGroupId) {
        return err(400, 'DIRECTION_NOT_FOUND', 'directionId must come from choose_widget_direction in this group');
      }
      if (!draw.designCase || !draw.rulings || !draw.ruledBy || !draw.caseSubmittedAt || !draw.ruledAt) {
        return err(
          400,
          'DESIGN_CASE_NOT_RULED',
          'submit the design case with choose_widget_direction action "submit" and wait for its ruling before creating the widget',
        );
      }
      if (grantedRedraw(draw.designCase, draw.rulings)) {
        const redraw = getRedrawOf(ctx.db, draw.id);
        return err(
          400,
          'DIRECTION_REDRAWN',
          `the redraw was granted; make the widget with the new draw ${redraw?.id ?? '(see choose_widget_direction)'} after its own design case is ruled`,
        );
      }
      style = { styleSetId: draw.styleSetId, variantId: draw.variantId, category: draw.category, drawId: draw.id };
      designCase = {
        designCase: draw.designCase,
        rulings: draw.rulings,
        ruledBy: draw.ruledBy,
        submittedAt: draw.caseSubmittedAt,
        ruledAt: draw.ruledAt,
      };
    }
    const needsStyle = !style && !!kind && STYLE_REQUIRED_KINDS.includes(kind);
    const contractViolation = findWidgetVisualContractViolation(body.html, undefined, {
      hasStyleSet: !!style || needsStyle,
    });
    if (contractViolation) return err(400, 'VISUAL_CONTRACT_INVALID', contractViolation);
    if (needsStyle) {
      return err(
        400,
        'DIRECTION_REQUIRED',
        `a new ${kind} widget needs a style set: call choose_widget_direction with action "draw" and the content ` +
          `category, then "submit" the design case, wait for the ruling, and pass its directionId on the first ` +
          `widgetRenderer call. Only chart, mockup and map widgets and the pieChart and barChart tools are created without one.`,
      );
    }
    const violation =
      findWidgetThemeViolation(body.html, { styleSet: !!style }) ??
      findFixedPaperViolation(body.html, !!style) ??
      (style ? findStyleColorViolation(style, body.html) : null);
    if (violation) return err(400, 'THEME_TOKEN_REQUIRED', violation);
    const w = createWidget(ctx.db, {
      agentGroupId: body.agentGroupId,
      sessionId: body.sessionId ?? null,
      title: body.title ?? null,
      description: body.description ?? null,
      html: normalizeWidgetPalette(body.html),
      artifactKind: kind,
      initialState: body.initialState,
      style,
      designCase,
      replacesWidgetId: replaces?.id ?? null,
    });
    ctx.onWidgetsChanged?.();
    return jsonResp(201, {
      id: w.id,
      url: `${ctx.viewerUrlBase ?? ctx.publicUrlBase}/widget/${w.id}`,
      status: w.status,
      createdAt: w.createdAt,
      htmlRevision: w.htmlRevision,
    });
  }

  if (pathname === '/api/widgets' && req.method === 'GET') {
    if (!ctx.dashboardSecret || req.authorization !== `Bearer ${ctx.dashboardSecret}`) {
      return err(401, 'UNAUTHORIZED', 'Bearer DASHBOARD_SECRET required');
    }
    const limit = Number(query.get('limit') ?? '50');
    const cursor = query.get('cursor') || null;
    const agentGroupId = query.get('agentGroupId') ?? undefined;
    const r = listWidgets(ctx.db, { agentGroupId, limit, cursor });
    return jsonResp(200, {
      widgets: r.widgets.map((w) => ({
        id: w.id,
        title: w.title,
        createdAt: w.createdAt,
        status: w.status,
        createdByAgentGroup: w.createdByAgentGroup,
      })),
      nextCursor: r.nextCursor,
    });
  }

  return err(404, 'NOT_FOUND', `no route for ${req.method} ${pathname}`);
}
