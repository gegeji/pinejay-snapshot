import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  DEFAULT_WIDGET_THEME,
  normalizeWidgetTheme,
  STALE_STREAMING_WIDGET_TTL_MS,
  widgetThemeNames,
  type WidgetTheme,
} from './constants.js';
import type { StyleCategory, StyleChoice } from './style-sets/catalog.js';
import type { StyleSetId } from './style-sets/types.js';
import type { DesignCase, DesignCaseRulings } from './style-sets/design-case.js';
import type { StyleCheckResult } from './style-sets/checks.js';
import type { WidgetArtifactKind } from './visual-contract-validation.js';
import {
  checkReopensBlocking,
  clearReviewSnapshots,
  recordFeedbackChecks,
  recordFeedbackResponses,
  recordReviewFeedback,
  storeHtmlSnapshot,
  stateSnapshotSha,
  storeStateSnapshot,
  type FeedbackCheckInput,
  type FeedbackDimension,
  type FeedbackItem,
  type FeedbackKind,
  type ParsedFeedbackResponse,
  type ReviewFeedbackInput,
} from './review-trail.js';

export interface CreateWidgetInput {
  agentGroupId: string;
  sessionId?: string | null;
  title?: string | null;
  description?: string | null;
  html?: string;
  artifactKind?: WidgetArtifactKind | null;
  initialState?: unknown;
  style?: WidgetStyle | null;
  designCase?: RuledDesignCase | null;
  replacesWidgetId?: string | null;
}

export interface WidgetStyle extends StyleChoice {
  drawId: string;
}

export interface RuledDesignCase {
  designCase: DesignCase;
  rulings: DesignCaseRulings;
  ruledBy: { route: string; model: string };
  submittedAt: number;
  ruledAt: number;
}
export type WidgetStatus = 'draft' | 'published' | 'deleted';

export type WidgetOrigin = 'agent' | `host:${string}`;
export type WidgetOriginFilter = 'agent' | 'host';

export interface WidgetRow {
  id: string;
  createdBySession: string | null;
  createdByAgentGroup: string;
  createdAt: number;
  title: string | null;
  description: string | null;
  html: string;
  htmlRevision: number;
  htmlUpdatedAt: number;
  artifactKind: WidgetArtifactKind | null;
  style: WidgetStyle | null;
  designCase: RuledDesignCase | null;
  status: WidgetStatus;
  deletedAt: number | null;
  origin: WidgetOrigin;
  replacesWidgetId: string | null;
  replacedByWidgetId: string | null;
}
export interface ListWidgetsInput {
  agentGroupId?: string;
  origin?: WidgetOriginFilter;
  limit?: number;
  cursor?: string | null;
}
export interface ListWidgetsResult {
  widgets: WidgetRow[];
  nextCursor: string | null;
}

export interface WidgetCounts {
  total: number;
  byAgentGroup: Record<string, number>;
  names: Record<string, string>;
}

export function generateWidgetId(): string {
  return `widget_${randomBytes(16).toString('hex')}`;
}

function rowToWidget(row: any): WidgetRow {
  return {
    id: row.id,
    createdBySession: row.created_by_session ?? null,
    createdByAgentGroup: row.created_by_agent_group,
    createdAt: row.created_at,
    title: row.title ?? null,
    description: row.description ?? null,
    html: row.html,
    htmlRevision: row.html_revision ?? 1,
    htmlUpdatedAt: row.html_updated_at ?? row.created_at,
    artifactKind: row.artifact_kind ?? null,
    style: row.style_json ? (JSON.parse(row.style_json) as WidgetStyle) : null,
    designCase: row.design_case_json ? (JSON.parse(row.design_case_json) as RuledDesignCase) : null,
    status: row.status,
    deletedAt: row.deleted_at ?? null,
    origin: row.origin ?? 'agent',
    replacesWidgetId: row.replaces_widget_id ?? null,
    replacedByWidgetId: row.replaced_by_widget_id ?? null,
  };
}

export function createWidget(db: Database.Database, input: CreateWidgetInput): WidgetRow {
  const id = generateWidgetId();
  const now = Date.now();
  const hasInitialState = input.initialState !== undefined;
  db.prepare(
    `
    INSERT INTO widgets (
      id, created_by_session, created_by_agent_group, created_at, title, description, html, status,
      state_json, state_version, last_updated_at, html_updated_at, artifact_kind, style_json,
      design_case_json, replaces_widget_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    id,
    input.sessionId ?? null,
    input.agentGroupId,
    now,
    input.title ?? null,
    input.description ?? null,
    input.html ?? '',
    hasInitialState ? JSON.stringify(input.initialState ?? null) : null,
    hasInitialState ? 1 : 0,
    hasInitialState ? now : null,
    now,
    input.artifactKind ?? null,
    input.style ? JSON.stringify(input.style) : null,
    input.designCase ? JSON.stringify(input.designCase) : null,
    input.replacesWidgetId ?? null,
  );
  return rowToWidget(db.prepare('SELECT * FROM widgets WHERE id=?').get(id));
}

export interface StyleDraw extends StyleChoice {
  id: string;
  agentGroupId: string;
  seed: string;
  topic: string;
  redrawOf: string | null;
  designCase: DesignCase | null;
  caseSubmittedAt: number | null;
  rulings: DesignCaseRulings | null;
  ruledBy: { route: string; model: string } | null;
  ruledAt: number | null;
  createdAt: number;
}

function rowToStyleDraw(row: any): StyleDraw {
  return {
    id: row.id,
    agentGroupId: row.agent_group_id,
    seed: row.seed,
    topic: row.topic,
    category: row.category as StyleCategory,
    styleSetId: row.style_set_id as StyleSetId,
    variantId: row.variant_id ?? null,
    redrawOf: row.redraw_of ?? null,
    designCase: row.design_case_json ? (JSON.parse(row.design_case_json) as DesignCase) : null,
    caseSubmittedAt: row.case_submitted_at ?? null,
    rulings: row.rulings_json ? (JSON.parse(row.rulings_json) as DesignCaseRulings) : null,
    ruledBy: row.ruled_by_route ? { route: row.ruled_by_route, model: row.ruled_by_model } : null,
    ruledAt: row.ruled_at ?? null,
    createdAt: row.created_at,
  };
}

export function getStyleDraw(db: Database.Database, id: string): StyleDraw | null {
  const row = db.prepare('SELECT * FROM widget_style_draws WHERE id=?').get(id);
  return row ? rowToStyleDraw(row) : null;
}

export function getRedrawOf(db: Database.Database, id: string): StyleDraw | null {
  const row = db.prepare('SELECT * FROM widget_style_draws WHERE redraw_of=?').get(id);
  return row ? rowToStyleDraw(row) : null;
}

export function recordStyleDraw(
  db: Database.Database,
  input: { agentGroupId: string; seed: string; topic: string; redrawOf?: string | null; draw: () => StyleChoice },
): StyleDraw {
  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM widget_style_draws WHERE seed=?').get(input.seed);
    if (existing) return rowToStyleDraw(existing);
    if (input.redrawOf) {
      const earlier = getRedrawOf(db, input.redrawOf);
      if (earlier) return earlier;
    }
    const id = `style_${randomBytes(16).toString('hex')}`;
    const choice = input.draw();
    const now = Date.now();
    db.prepare(
      `INSERT INTO widget_style_draws
         (id, agent_group_id, seed, topic, category, style_set_id, variant_id, redraw_of, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.agentGroupId,
      input.seed,
      input.topic,
      choice.category,
      choice.styleSetId,
      choice.variantId,
      input.redrawOf ?? null,
      now,
      now,
    );
    return getStyleDraw(db, id)!;
  })();
}

export class DesignCaseStateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function recordDesignCase(db: Database.Database, id: string, designCase: DesignCase): StyleDraw {
  return db.transaction(() => {
    const draw = getStyleDraw(db, id);
    if (!draw) throw new DesignCaseStateError('DIRECTION_NOT_FOUND', 'draw not found');
    if (draw.designCase) {
      throw new DesignCaseStateError(
        'DESIGN_CASE_ALREADY_SUBMITTED',
        'this draw already has a design case; a rejected item is not resubmitted, follow its reply',
      );
    }
    const now = Date.now();
    db.prepare('UPDATE widget_style_draws SET design_case_json=?, case_submitted_at=?, updated_at=? WHERE id=?').run(
      JSON.stringify(designCase),
      now,
      now,
      id,
    );
    return getStyleDraw(db, id)!;
  })();
}

export function recordDesignCaseRulings(
  db: Database.Database,
  id: string,
  rulings: DesignCaseRulings,
  ruledBy: { route: string; model: string },
): StyleDraw {
  return db.transaction(() => {
    const draw = getStyleDraw(db, id);
    if (!draw?.designCase) throw new DesignCaseStateError('DESIGN_CASE_MISSING', 'no design case to rule on');
    if (draw.rulings) return draw;
    const now = Date.now();
    db.prepare(
      'UPDATE widget_style_draws SET rulings_json=?, ruled_by_route=?, ruled_by_model=?, ruled_at=?, updated_at=? WHERE id=?',
    ).run(JSON.stringify(rulings), ruledBy.route, ruledBy.model, now, now, id);
    return getStyleDraw(db, id)!;
  })();
}

export function listRecentStyles(
  db: Database.Database,
  agentGroupId: string,
  limit: number,
  options: { excludeDrawId?: string; now?: number } = {},
): StyleChoice[] {
  const now = options.now ?? Date.now();
  const rows = db
    .prepare(
      `SELECT style_json FROM (
         SELECT w.style_json AS style_json, p.published_at AS at, 0 AS pending, w.rowid AS seq
         FROM widgets w
         JOIN (SELECT widget_id, MAX(published_at) AS published_at FROM widget_publications GROUP BY widget_id) p
           ON p.widget_id = w.id
         WHERE w.created_by_agent_group=@group AND w.status='published' AND w.style_json IS NOT NULL
         UNION ALL
         SELECT json_object('styleSetId', d.style_set_id, 'variantId', d.variant_id, 'category', d.category),
                d.created_at, 1, d.rowid
         FROM widget_style_draws d
         WHERE d.agent_group_id=@group
           AND d.id IS NOT @exclude
           AND NOT EXISTS (SELECT 1 FROM widget_style_draws r WHERE r.redraw_of = d.id)
           AND NOT EXISTS (
             SELECT 1 FROM widgets w
             WHERE w.created_by_agent_group=@group AND w.status='published'
               AND json_extract(w.style_json, '$.drawId') = d.id
           )
           AND (
             EXISTS (
               SELECT 1 FROM widgets w
               WHERE w.created_by_agent_group=@group AND w.status='draft'
                 AND json_extract(w.style_json, '$.drawId') = d.id
             )
             OR (
               d.updated_at >= @freshSince
               AND NOT EXISTS (
                 SELECT 1 FROM widgets w
                 WHERE w.created_by_agent_group=@group AND json_extract(w.style_json, '$.drawId') = d.id
               )
             )
           )
       )
       ORDER BY at DESC, pending DESC, seq DESC
       LIMIT @limit`,
    )
    .all({
      group: agentGroupId,
      exclude: options.excludeDrawId ?? null,
      freshSince: now - STALE_STREAMING_WIDGET_TTL_MS,
      limit,
    }) as { style_json: string }[];
  return rows.map((row) => JSON.parse(row.style_json) as StyleChoice);
}

export interface StyleCheckRun {
  id: string;
  widgetId: string;
  htmlRevision: number;
  passed: boolean;
  results: StyleCheckResult[];
  createdAt: number;
}

function rowToStyleCheckRun(row: any): StyleCheckRun {
  return {
    id: row.id,
    widgetId: row.widget_id,
    htmlRevision: row.html_revision,
    passed: row.passed === 1,
    results: JSON.parse(row.results_json) as StyleCheckResult[],
    createdAt: row.created_at,
  };
}

export function recordStyleCheckRun(
  db: Database.Database,
  widgetId: string,
  htmlRevision: number,
  results: StyleCheckResult[],
): StyleCheckRun {
  const id = `stylecheck_${randomBytes(16).toString('hex')}`;
  db.prepare(
    'INSERT INTO widget_style_checks (id, widget_id, html_revision, passed, results_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    widgetId,
    htmlRevision,
    results.every((result) => result.passed) ? 1 : 0,
    JSON.stringify(results),
    Date.now(),
  );
  return rowToStyleCheckRun(db.prepare('SELECT * FROM widget_style_checks WHERE id=?').get(id));
}

export function listStyleCheckRuns(db: Database.Database, widgetId: string): StyleCheckRun[] {
  return (
    db.prepare('SELECT * FROM widget_style_checks WHERE widget_id=? ORDER BY created_at, rowid').all(widgetId) as any[]
  ).map(rowToStyleCheckRun);
}

export function listRecentPublishedWidgetIds(
  db: Database.Database,
  agentGroupId: string,
  excludeId: string,
  limit: number,
): string[] {
  const rows = db
    .prepare(
      `SELECT w.id
       FROM widgets w
       JOIN (SELECT widget_id, MAX(published_at) AS published_at FROM widget_publications GROUP BY widget_id) p
         ON p.widget_id = w.id
       WHERE w.created_by_agent_group=? AND w.status='published' AND w.id<>?
       ORDER BY p.published_at DESC, w.id DESC
       LIMIT ?`,
    )
    .all(agentGroupId, excludeId, limit) as { id: string }[];
  return rows.map((row) => row.id);
}

export function patchWidgetHtml(db: Database.Database, id: string, html: string): WidgetRow {
  const r = db.prepare('SELECT html, status FROM widgets WHERE id=?').get(id) as any;
  if (!r) throw new Error(`widget not found: ${id}`);
  if (r.status !== 'draft') throw new Error(`widget ${id} is ${r.status}; cannot patch`);
  if (r.html !== html) {
    db.prepare('UPDATE widgets SET html=?, html_revision=html_revision+1, html_updated_at=? WHERE id=?').run(
      html,
      Date.now(),
      id,
    );
  }
  return rowToWidget(db.prepare('SELECT * FROM widgets WHERE id=?').get(id));
}

export interface WidgetPublication {
  id: string;
  widgetId: string;
  htmlRevision: number;
  stateVersion: number;
  htmlSnapshot: string;
  stateSnapshot: unknown;
  pngSha256: string | null;
  reviewId: number | null;
  sessionId: string | null;
  publishedAt: number;
  backfilled: boolean;
  attachmentMessageId: string;
}

export function generatePublicationId(): string {
  return `pub_${randomBytes(16).toString('hex')}`;
}

export function widgetAttachmentMessageId(publicationId: string): string {
  return `msg-${publicationId}`;
}

function rowToPublication(row: any): WidgetPublication {
  return {
    id: row.id,
    widgetId: row.widget_id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    htmlSnapshot: row.html_snapshot,
    stateSnapshot: row.state_snapshot != null ? JSON.parse(row.state_snapshot) : null,
    pngSha256: row.png_sha256 ?? null,
    reviewId: row.review_id ?? null,
    sessionId: row.session_id ?? null,
    publishedAt: row.published_at,
    backfilled: row.backfilled === 1,
    attachmentMessageId: widgetAttachmentMessageId(row.id),
  };
}

export function getWidgetPublication(
  db: Database.Database,
  widgetId: string,
  publicationId: string,
): WidgetPublication | null {
  const row = db.prepare('SELECT * FROM widget_publications WHERE id=? AND widget_id=?').get(publicationId, widgetId);
  return row ? rowToPublication(row) : null;
}

export function getLatestWidgetPublication(db: Database.Database, widgetId: string): WidgetPublication | null {
  const row = db
    .prepare('SELECT * FROM widget_publications WHERE widget_id=? ORDER BY published_at DESC, rowid DESC LIMIT 1')
    .get(widgetId);
  return row ? rowToPublication(row) : null;
}

export class WidgetNotPublishableError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'DELETED' | 'PUBLICATION_MISSING' | 'REPLACED_UNAVAILABLE',
    message: string,
  ) {
    super(message);
  }
}

export interface PublishWidgetResult {
  widget: WidgetRow;
  publication: WidgetPublication;
  created: boolean;
  replaced: { widget: WidgetRow; publication: WidgetPublication | null } | null;
}

export function replacementBlocker(db: Database.Database, targetId: string, agentGroupId: string): string | null {
  const target = getWidget(db, targetId);
  if (!target || target.createdByAgentGroup !== agentGroupId) return 'no widget with this id in this agent group';
  if (target.status === 'deleted') return 'that widget was deleted';
  if (target.status !== 'published') return 'that widget is still a draft; revise it instead of replacing it';
  if (target.replacedByWidgetId) return `that widget was already replaced by ${target.replacedByWidgetId}`;
  return null;
}

export function currentWidgetId(db: Database.Database, id: string): string {
  const next = db.prepare('SELECT replaced_by_widget_id FROM widgets WHERE id=?');
  const seen = new Set<string>([id]);
  let current = id;
  for (;;) {
    const row = next.get(current) as { replaced_by_widget_id: string | null } | undefined;
    const following = row?.replaced_by_widget_id;
    if (!following || seen.has(following)) return current;
    seen.add(following);
    current = following;
  }
}

export function publishWidget(
  db: Database.Database,
  id: string,
  opts: {
    html?: string;
    declines?: ParsedFeedbackResponse[];
    sessionId?: string | null;
  } = {},
): PublishWidgetResult {
  return db
    .transaction((): PublishWidgetResult => {
      const existing = db.prepare('SELECT * FROM widgets WHERE id=?').get(id) as any;
      if (!existing) throw new WidgetNotPublishableError('NOT_FOUND', `widget not found: ${id}`);
      if (existing.status === 'deleted') throw new WidgetNotPublishableError('DELETED', `widget ${id} is deleted`);
      if (existing.status === 'published') {
        const publication = getLatestWidgetPublication(db, id);
        if (!publication) {
          throw new WidgetNotPublishableError('PUBLICATION_MISSING', `published widget ${id} has no publication`);
        }
        const replacedRow = existing.replaces_widget_id ? getWidget(db, existing.replaces_widget_id) : null;
        return {
          widget: rowToWidget(existing),
          publication,
          created: false,
          replaced: replacedRow
            ? { widget: replacedRow, publication: getLatestWidgetPublication(db, replacedRow.id) }
            : null,
        };
      }
      if (existing.replaces_widget_id) {
        const blocker = replacementBlocker(db, existing.replaces_widget_id, existing.created_by_agent_group);
        if (blocker) throw new WidgetNotPublishableError('REPLACED_UNAVAILABLE', `cannot replace: ${blocker}`);
      }
      if (opts.html !== undefined && opts.html !== existing.html) {
        db.prepare('UPDATE widgets SET html=?, html_revision=html_revision+1, html_updated_at=? WHERE id=?').run(
          opts.html,
          Date.now(),
          id,
        );
      }
      const row = db.prepare('SELECT * FROM widgets WHERE id=?').get(id) as any;
      const review = db
        .prepare(
          `SELECT r.id, c.png_sha256
           FROM widget_visual_reviews r
           JOIN widget_screenshot_captures c ON c.id = r.screenshot_id
           WHERE r.widget_id=? AND r.html_revision=? AND r.state_version=? AND r.overall_status='pass'
             AND r.copy_status='pass'
           ORDER BY r.created_at DESC, r.id DESC
           LIMIT 1`,
        )
        .get(id, row.html_revision, row.state_version) as { id: number; png_sha256: string } | undefined;
      const publicationId = generatePublicationId();
      db.prepare(
        `INSERT INTO widget_publications (
           id, widget_id, html_revision, state_version, html_snapshot, state_snapshot,
           png_sha256, review_id, session_id, published_at, backfilled
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      ).run(
        publicationId,
        id,
        row.html_revision,
        row.state_version,
        row.html,
        row.state_json ?? null,
        review?.png_sha256 ?? null,
        review?.id ?? null,
        opts.sessionId ?? row.created_by_session ?? null,
        Date.now(),
      );
      db.prepare(`UPDATE widgets SET status='published' WHERE id=? AND status='draft'`).run(id);
      if (existing.replaces_widget_id) {
        db.prepare('UPDATE widgets SET replaced_by_widget_id=? WHERE id=?').run(id, existing.replaces_widget_id);
      }
      if (opts.declines?.length) {
        recordFeedbackResponses(db, id, opts.declines, {
          source: 'publication',
          htmlRevision: row.html_revision,
          stateVersion: row.state_version,
          publicationId,
        });
      }
      return {
        widget: rowToWidget(db.prepare('SELECT * FROM widgets WHERE id=?').get(id)),
        publication: getWidgetPublication(db, id, publicationId)!,
        created: true,
        replaced: existing.replaces_widget_id
          ? {
              widget: getWidget(db, existing.replaces_widget_id)!,
              publication: getLatestWidgetPublication(db, existing.replaces_widget_id),
            }
          : null,
      };
    })
    .immediate();
}

export function getWidget(db: Database.Database, id: string): WidgetRow | null {
  const row = db.prepare('SELECT * FROM widgets WHERE id=?').get(id);
  return row ? rowToWidget(row) : null;
}

export interface WidgetState {
  state: unknown;
  version: number;
}

export function getWidgetState(db: Database.Database, id: string): WidgetState | null {
  const row = db.prepare('SELECT state_json, state_version, status FROM widgets WHERE id=?').get(id) as
    { state_json: string | null; state_version: number | null; status: WidgetStatus } | undefined;
  if (!row || row.status === 'deleted') return null;
  return {
    state: row.state_json != null ? JSON.parse(row.state_json) : null,
    version: row.state_version ?? 0,
  };
}

export class WidgetStateVersionError extends Error {
  readonly code = 'VERSION_MISMATCH';
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`state version mismatch: expected ${expected}, have ${actual}`);
  }
}

export function putWidgetState(
  db: Database.Database,
  id: string,
  state: unknown,
  expectedVersion?: number,
): { version: number } {
  const row = db.prepare('SELECT state_version, status FROM widgets WHERE id=?').get(id) as
    { state_version: number | null; status: WidgetStatus } | undefined;
  if (!row) throw new Error(`widget not found: ${id}`);
  if (row.status === 'deleted') throw new Error(`widget ${id} is deleted`);
  const current = row.state_version ?? 0;
  if (expectedVersion != null && expectedVersion !== current) {
    throw new WidgetStateVersionError(expectedVersion, current);
  }
  const version = current + 1;
  db.prepare('UPDATE widgets SET state_json=?, state_version=?, last_updated_at=? WHERE id=?').run(
    JSON.stringify(state ?? null),
    version,
    Date.now(),
    id,
  );
  return { version };
}

export type MarkerVerificationStatus = 'pass' | 'fail' | 'cannot-determine';

export interface MarkerVerificationReceipt {
  widgetId: string;
  htmlRevision: number;
  stateVersion: number;
  status: MarkerVerificationStatus;
  createdAt: number;
  receipt: unknown;
}

export type RouteVerificationStatus = MarkerVerificationStatus;

export interface RouteVerificationReceipt {
  widgetId: string;
  htmlRevision: number;
  stateVersion: number;
  status: RouteVerificationStatus;
  createdAt: number;
  receipt: unknown;
}

export type VisualReviewVerdict = 'pass' | 'revise';

export interface ScreenshotCapture {
  id: string;
  widgetId: string;
  htmlRevision: number;
  stateVersion: number;
  pngSha256: string;
  reviewKind: 'standard' | 'map-overview' | 'map-detail';
  mapContentSha256: string | null;
  mapCamera: unknown | null;
  capturedAt: number;
  stateSha256: string | null;
  viewLabel: string | null;
}

export interface VisualReviewDimension {
  status: VisualReviewVerdict;
  justification: string;
}

export interface WidgetKindClassification {
  observedKind: string;
  matchesDeclaredKind: boolean;
  justification: string;
}

export interface WidgetStyleCompliance extends VisualReviewDimension {
  almaLikeComposition: boolean;
}

export interface VisualReviewReceipt {
  id: number;
  screenshotId: string;
  widgetId: string;
  htmlRevision: number;
  stateVersion: number;
  status: VisualReviewVerdict;
  design: VisualReviewDimension;
  informationAccuracy: VisualReviewDimension;
  aesthetics: VisualReviewDimension;
  kindClassification: WidgetKindClassification;
  styleCompliance: WidgetStyleCompliance;
  copyTone: VisualReviewDimension | null;
  revisionInstructions: string | null;
  darkScreenshotId: string | null;
  designLayer: DesignLayerReview | null;
  createdAt: number;
  feedbackRecorded: boolean;
  viewScreenshotIds: string[];
  reviewer: ReviewModel | null;
  author: ReviewModel | null;
}

export interface ReviewModel {
  route: string;
  model: string;
}

function reviewModelOf(route: string | null, model: string | null): ReviewModel | null {
  return route && model ? { route, model } : null;
}

export interface WrittenVisualReview extends VisualReviewReceipt {
  feedback: Array<{ id: string; kind: FeedbackKind; dimension: FeedbackDimension; text: string }>;
  reopened: string[];
}

export interface DesignLayerAnswer {
  answer: boolean;
  justification: string;
}

export interface DesignLayerReview {
  followsDirection: DesignLayerAnswer;
  resemblesRecent: DesignLayerAnswer;
  advice: string;
}

export class WidgetReviewStaleError extends Error {
  readonly code = 'VISUAL_REVIEW_STALE';
}

export function writeMarkerVerification(
  db: Database.Database,
  id: string,
  expectedHtmlRevision: number,
  expectedStateVersion: number,
  status: MarkerVerificationStatus,
  receipt: unknown,
): MarkerVerificationReceipt {
  const row = db.prepare('SELECT html_revision, state_version, status FROM widgets WHERE id=?').get(id) as
    { html_revision: number; state_version: number; status: WidgetStatus } | undefined;
  if (!row) throw new Error(`widget not found: ${id}`);
  if (row.status === 'deleted') throw new Error(`widget ${id} is deleted`);
  if (row.html_revision !== expectedHtmlRevision || row.state_version !== expectedStateVersion) {
    throw new WidgetReviewStaleError(
      'widget changed while the map oracle was running; verify the current revision again',
    );
  }
  const createdAt = Date.now();
  db.prepare(
    `INSERT INTO widget_marker_verifications
       (widget_id, html_revision, state_version, status, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, row.html_revision, row.state_version, status, JSON.stringify(receipt), createdAt);
  return {
    widgetId: id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    status,
    createdAt,
    receipt,
  };
}

export function getCurrentMarkerVerification(db: Database.Database, id: string): MarkerVerificationReceipt | null {
  const row = db
    .prepare(
      `SELECT v.widget_id, v.html_revision, v.state_version, v.status,
              v.receipt_json, v.created_at
       FROM widget_marker_verifications v
       JOIN widgets w ON w.id=v.widget_id
       WHERE v.widget_id=?
         AND v.html_revision=w.html_revision
         AND v.state_version=w.state_version
         AND w.status <> 'deleted'
       ORDER BY v.created_at DESC, v.id DESC
       LIMIT 1`,
    )
    .get(id) as
    | {
        widget_id: string;
        html_revision: number;
        state_version: number;
        status: MarkerVerificationStatus;
        receipt_json: string;
        created_at: number;
      }
    | undefined;
  if (!row) return null;
  return {
    widgetId: row.widget_id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    status: row.status,
    createdAt: row.created_at,
    receipt: JSON.parse(row.receipt_json),
  };
}

export function writeRouteVerification(
  db: Database.Database,
  id: string,
  expectedHtmlRevision: number,
  expectedStateVersion: number,
  status: RouteVerificationStatus,
  receipt: unknown,
): RouteVerificationReceipt {
  const row = db.prepare('SELECT html_revision, state_version, status FROM widgets WHERE id=?').get(id) as
    { html_revision: number; state_version: number; status: WidgetStatus } | undefined;
  if (!row) throw new Error(`widget not found: ${id}`);
  if (row.status === 'deleted') throw new Error(`widget ${id} is deleted`);
  if (row.html_revision !== expectedHtmlRevision || row.state_version !== expectedStateVersion) {
    throw new WidgetReviewStaleError(
      'widget changed while the map oracle was running; verify the current revision again',
    );
  }
  const createdAt = Date.now();
  db.prepare(
    `INSERT INTO widget_route_verifications
       (widget_id, html_revision, state_version, status, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, row.html_revision, row.state_version, status, JSON.stringify(receipt), createdAt);
  return {
    widgetId: id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    status,
    createdAt,
    receipt,
  };
}

export function getCurrentRouteVerification(db: Database.Database, id: string): RouteVerificationReceipt | null {
  const row = db
    .prepare(
      `SELECT v.widget_id, v.html_revision, v.state_version, v.status,
              v.receipt_json, v.created_at
       FROM widget_route_verifications v
       JOIN widgets w ON w.id=v.widget_id
       WHERE v.widget_id=?
         AND v.html_revision=w.html_revision
         AND v.state_version=w.state_version
         AND w.status <> 'deleted'
       ORDER BY v.created_at DESC, v.id DESC
       LIMIT 1`,
    )
    .get(id) as any;
  if (!row) return null;
  return {
    widgetId: row.widget_id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    status: row.status,
    createdAt: row.created_at,
    receipt: JSON.parse(row.receipt_json),
  };
}

export function writeScreenshotCapture(
  db: Database.Database,
  id: string,
  expectedHtmlRevision: number,
  expectedStateVersion: number,
  pngSha256: string,
  metadata: {
    reviewKind?: ScreenshotCapture['reviewKind'];
    mapContentSha256?: string | null;
    mapCamera?: unknown | null;
    theme?: WidgetTheme;
    view?: { label: string; stateSha256: string } | null;
  } = {},
): ScreenshotCapture {
  const row = db
    .prepare('SELECT html, html_revision, state_json, state_version, status FROM widgets WHERE id=?')
    .get(id) as
    | { html: string; html_revision: number; state_json: string | null; state_version: number; status: WidgetStatus }
    | undefined;
  if (!row) throw new Error(`widget not found: ${id}`);
  if (row.status === 'deleted') throw new Error(`widget ${id} is deleted`);
  if (row.html_revision !== expectedHtmlRevision || row.state_version !== expectedStateVersion) {
    throw new WidgetReviewStaleError('widget changed while the review screenshot was being captured');
  }
  const screenshotId = `screenshot_${randomBytes(16).toString('hex')}`;
  const capturedAt = Date.now();
  const stateSha256 = db.transaction(() => {
    storeHtmlSnapshot(db, id, row.html_revision, row.html);
    const sha =
      metadata.view?.stateSha256 ??
      storeStateSnapshot(db, id, row.state_json != null ? JSON.parse(row.state_json) : null);
    db.prepare(
      `INSERT INTO widget_screenshot_captures
         (id, widget_id, html_revision, state_version, png_sha256, review_kind,
          map_content_sha256, map_camera_json, captured_at, theme, state_sha256, view_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      screenshotId,
      id,
      expectedHtmlRevision,
      expectedStateVersion,
      pngSha256,
      metadata.reviewKind ?? 'standard',
      metadata.mapContentSha256 ?? null,
      metadata.mapCamera == null ? null : JSON.stringify(metadata.mapCamera),
      capturedAt,
      metadata.theme ?? DEFAULT_WIDGET_THEME,
      sha,
      metadata.view?.label ?? null,
    );
    return sha;
  })();
  return {
    id: screenshotId,
    widgetId: id,
    htmlRevision: expectedHtmlRevision,
    stateVersion: expectedStateVersion,
    pngSha256,
    reviewKind: metadata.reviewKind ?? 'standard',
    mapContentSha256: metadata.mapContentSha256 ?? null,
    mapCamera: metadata.mapCamera ?? null,
    capturedAt,
    stateSha256,
    viewLabel: metadata.view?.label ?? null,
  };
}

const themeSqlList = (theme: WidgetTheme) =>
  widgetThemeNames(theme)
    .map((name) => `'${name}'`)
    .join(', ');
const LIGHT_THEME_SQL = themeSqlList('light');
const DARK_THEME_SQL = themeSqlList('dark');

export function getCurrentMapReviewViews(
  db: Database.Database,
  id: string,
  mapContentSha256: string,
): { overview: ScreenshotCapture | null; detail: ScreenshotCapture | null } {
  const rows = db
    .prepare(
      `SELECT c.*
       FROM widget_screenshot_captures c
       JOIN widgets w ON w.id=c.widget_id
       WHERE c.widget_id=?
         AND c.html_revision=w.html_revision
         AND c.map_content_sha256=?
         AND c.review_kind IN ('map-overview', 'map-detail')
         AND c.theme IN (${LIGHT_THEME_SQL})
         AND w.status <> 'deleted'
       ORDER BY c.captured_at DESC, c.rowid DESC`,
    )
    .all(id, mapContentSha256) as any[];
  const convert = (row: any): ScreenshotCapture => ({
    id: row.id,
    widgetId: row.widget_id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    pngSha256: row.png_sha256,
    reviewKind: row.review_kind,
    mapContentSha256: row.map_content_sha256 ?? null,
    mapCamera: row.map_camera_json ? JSON.parse(row.map_camera_json) : null,
    capturedAt: row.captured_at,
    stateSha256: row.state_sha256 ?? null,
    viewLabel: row.view_label ?? null,
  });
  const overview = rows.find((row) => row.review_kind === 'map-overview');
  const detail = rows.find((row) => row.review_kind === 'map-detail');
  return { overview: overview ? convert(overview) : null, detail: detail ? convert(detail) : null };
}

export function writeVisualReview(
  db: Database.Database,
  id: string,
  screenshotId: string,
  input: {
    design: VisualReviewDimension;
    informationAccuracy: VisualReviewDimension;
    aesthetics: VisualReviewDimension;
    kindClassification: WidgetKindClassification;
    styleCompliance: WidgetStyleCompliance;
    copyTone: VisualReviewDimension;
    revisionInstructions?: string | null;
    darkScreenshotId?: string | null;
    designLayer?: DesignLayerReview | null;
    feedback?: ReviewFeedbackInput[] | null;
    priorChecks?: Array<FeedbackCheckInput & { item: FeedbackItem }>;
    viewScreenshotIds?: string[];
    reviewer?: ReviewModel | null;
    author?: ReviewModel | null;
  },
): WrittenVisualReview {
  const capture = db
    .prepare(
      `SELECT c.widget_id, c.html_revision, c.state_version, c.theme, c.review_kind, c.state_sha256, c.view_label
       FROM widget_screenshot_captures c
       JOIN widgets w ON w.id=c.widget_id
       WHERE c.id=? AND c.widget_id=? AND w.status <> 'deleted'`,
    )
    .get(screenshotId, id) as
    | {
        widget_id: string;
        html_revision: number;
        state_version: number;
        theme: string;
        review_kind: string;
        state_sha256: string | null;
        view_label: string | null;
      }
    | undefined;
  if (!capture) throw new WidgetReviewStaleError('review screenshot was not found for this widget');
  const current = db.prepare('SELECT html_revision, state_version, state_json FROM widgets WHERE id=?').get(id) as
    { html_revision: number; state_version: number; state_json: string | null } | undefined;
  if (!current || current.html_revision !== capture.html_revision || current.state_version !== capture.state_version) {
    throw new WidgetReviewStaleError('widget changed after the screenshot; capture and review the revision again');
  }
  const currentStateSha = stateSnapshotSha(current.state_json != null ? JSON.parse(current.state_json) : null);
  if (capture.view_label !== null || (capture.state_sha256 !== null && capture.state_sha256 !== currentStateSha)) {
    throw new WidgetReviewStaleError(
      'the main screenshot must render the current state; a review view capture belongs in viewScreenshotIds',
    );
  }
  if (input.darkScreenshotId) {
    if (normalizeWidgetTheme(capture.theme) !== 'light') {
      throw new WidgetReviewStaleError('primary screenshot must be a light-theme capture');
    }
    const dark = db
      .prepare(
        `SELECT html_revision, state_version FROM widget_screenshot_captures
         WHERE id=? AND widget_id=? AND theme IN (${DARK_THEME_SQL}) AND review_kind=?
           AND view_label IS NULL AND (state_sha256 IS NULL OR state_sha256=?)`,
      )
      .get(input.darkScreenshotId, id, capture.review_kind, currentStateSha) as
      { html_revision: number; state_version: number } | undefined;
    if (!dark || dark.html_revision !== capture.html_revision || dark.state_version !== capture.state_version) {
      throw new WidgetReviewStaleError('dark screenshot is not a dark-theme capture of the reviewed revision');
    }
  }
  const viewScreenshotIds = input.viewScreenshotIds ?? [];
  for (const viewId of viewScreenshotIds) {
    const view = db
      .prepare(
        `SELECT html_revision, state_version FROM widget_screenshot_captures
         WHERE id=? AND widget_id=? AND view_label IS NOT NULL AND theme IN (${LIGHT_THEME_SQL}) AND review_kind='standard'`,
      )
      .get(viewId, id) as { html_revision: number; state_version: number } | undefined;
    if (!view || view.html_revision !== capture.html_revision || view.state_version !== capture.state_version) {
      throw new WidgetReviewStaleError('a review view screenshot is not a view capture of the reviewed revision');
    }
  }
  if (new Set(viewScreenshotIds).size !== viewScreenshotIds.length) {
    throw new WidgetReviewStaleError('each review view screenshot can be judged once');
  }
  const priorChecks = input.priorChecks ?? [];
  const reopened = priorChecks
    .filter((check) => checkReopensBlocking(check.item, check.outcome))
    .map((check) => check.id);
  const overall: VisualReviewVerdict =
    input.design.status === 'pass' &&
    input.informationAccuracy.status === 'pass' &&
    input.kindClassification.matchesDeclaredKind &&
    input.styleCompliance.status === 'pass' &&
    !input.styleCompliance.almaLikeComposition &&
    input.copyTone.status === 'pass' &&
    reopened.length === 0
      ? 'pass'
      : 'revise';
  const createdAt = Date.now();
  const write = () => {
    const inserted = db
      .prepare(
        `INSERT INTO widget_visual_reviews (
       screenshot_id, widget_id, html_revision, state_version, overall_status,
       design_status, design_justification,
       information_status, information_justification,
       aesthetics_status, aesthetics_justification,
       observed_kind, kind_matches_declared, kind_justification,
       style_status, alma_like_composition, style_justification,
       revision_instructions, created_at, dark_screenshot_id, design_layer_json,
       copy_status, copy_justification, feedback_recorded, view_screenshot_ids_json,
       reviewer_route, reviewer_model, author_route, author_model
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        screenshotId,
        id,
        capture.html_revision,
        capture.state_version,
        overall,
        input.design.status,
        input.design.justification,
        input.informationAccuracy.status,
        input.informationAccuracy.justification,
        input.aesthetics.status,
        input.aesthetics.justification,
        input.kindClassification.observedKind,
        input.kindClassification.matchesDeclaredKind ? 1 : 0,
        input.kindClassification.justification,
        input.styleCompliance.status,
        input.styleCompliance.almaLikeComposition ? 1 : 0,
        input.styleCompliance.justification,
        input.revisionInstructions ?? null,
        createdAt,
        input.darkScreenshotId ?? null,
        input.designLayer ? JSON.stringify(input.designLayer) : null,
        input.copyTone.status,
        input.copyTone.justification,
        input.feedback ? 1 : 0,
        viewScreenshotIds.length > 0 ? JSON.stringify(viewScreenshotIds) : null,
        input.reviewer?.route ?? null,
        input.reviewer?.model ?? null,
        input.author?.route ?? null,
        input.author?.model ?? null,
      );
    const reviewId = Number(inserted.lastInsertRowid);
    recordFeedbackChecks(db, reviewId, priorChecks, createdAt);
    const feedback = input.feedback ? recordReviewFeedback(db, id, reviewId, input.feedback, createdAt) : [];
    return { reviewId, feedback };
  };
  const { reviewId, feedback } = db.transaction(write)();
  return {
    id: reviewId,
    screenshotId,
    widgetId: id,
    htmlRevision: capture.html_revision,
    stateVersion: capture.state_version,
    status: overall,
    design: input.design,
    informationAccuracy: input.informationAccuracy,
    aesthetics: input.aesthetics,
    kindClassification: input.kindClassification,
    styleCompliance: input.styleCompliance,
    copyTone: input.copyTone,
    revisionInstructions: input.revisionInstructions ?? null,
    darkScreenshotId: input.darkScreenshotId ?? null,
    designLayer: input.designLayer ?? null,
    createdAt,
    feedbackRecorded: !!input.feedback,
    viewScreenshotIds,
    reviewer: input.reviewer ?? null,
    author: input.author ?? null,
    feedback,
    reopened,
  };
}

export function getCurrentVisualReview(db: Database.Database, id: string): VisualReviewReceipt | null {
  const row = db
    .prepare(
      `SELECT r.*
       FROM widget_visual_reviews r
       JOIN widgets w ON w.id=r.widget_id
       WHERE r.widget_id=?
         AND r.html_revision=w.html_revision
         AND r.state_version=w.state_version
         AND w.status <> 'deleted'
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 1`,
    )
    .get(id) as any;
  if (!row) return null;
  return {
    id: row.id,
    screenshotId: row.screenshot_id,
    widgetId: row.widget_id,
    htmlRevision: row.html_revision,
    stateVersion: row.state_version,
    status: row.overall_status,
    design: { status: row.design_status, justification: row.design_justification },
    informationAccuracy: { status: row.information_status, justification: row.information_justification },
    aesthetics: { status: row.aesthetics_status, justification: row.aesthetics_justification },
    kindClassification: {
      observedKind: row.observed_kind,
      matchesDeclaredKind: !!row.kind_matches_declared,
      justification: row.kind_justification,
    },
    styleCompliance: {
      status: row.style_status,
      almaLikeComposition: !!row.alma_like_composition,
      justification: row.style_justification,
    },
    copyTone: row.copy_status ? { status: row.copy_status, justification: row.copy_justification } : null,
    revisionInstructions: row.revision_instructions ?? null,
    darkScreenshotId: row.dark_screenshot_id ?? null,
    designLayer: row.design_layer_json ? (JSON.parse(row.design_layer_json) as DesignLayerReview) : null,
    createdAt: row.created_at,
    feedbackRecorded: row.feedback_recorded === 1,
    viewScreenshotIds: row.view_screenshot_ids_json ? (JSON.parse(row.view_screenshot_ids_json) as string[]) : [],
    reviewer: reviewModelOf(row.reviewer_route, row.reviewer_model),
    author: reviewModelOf(row.author_route, row.author_model),
  };
}

export interface SoftDeleteWidgetResult {
  found: boolean;
  alreadyDeleted: boolean;
  title: string | null;
}

export function softDeleteWidget(db: Database.Database, id: string): SoftDeleteWidgetResult {
  const row = db.prepare('SELECT title, status FROM widgets WHERE id=?').get(id) as
    { title: string | null; status: WidgetStatus } | undefined;
  if (!row) return { found: false, alreadyDeleted: false, title: null };
  if (row.status === 'deleted') return { found: true, alreadyDeleted: true, title: row.title ?? null };
  db.transaction(() => {
    db.prepare(`UPDATE widgets SET status='deleted', deleted_at=?, html='' WHERE id=?`).run(Date.now(), id);
    clearPublicationSnapshots(db, [id]);
    clearReviewSnapshots(db, id);
  })();
  return { found: true, alreadyDeleted: false, title: row.title ?? null };
}

export type WithdrawWidgetResult =
  | { state: 'not-found' }
  | { state: 'draft' }
  | {
      state: 'withdrawn';
      alreadyWithdrawn: boolean;
      widgetIds: string[];
      title: string | null;
      publications: WidgetPublication[];
    };

export function withdrawWidget(db: Database.Database, id: string, agentGroupId: string): WithdrawWidgetResult {
  const asked = getWidget(db, id);
  if (!asked || asked.createdByAgentGroup !== agentGroupId) return { state: 'not-found' };
  if (asked.status === 'draft') return { state: 'draft' };
  const chain: WidgetRow[] = [];
  const seen = new Set<string>();
  for (let row = getWidget(db, currentWidgetId(db, id)); row && !seen.has(row.id);) {
    seen.add(row.id);
    if (row.status !== 'draft') chain.push(row);
    row = row.replacesWidgetId ? getWidget(db, row.replacesWidgetId) : null;
  }
  const live = chain.filter((row) => row.status === 'published').map((row) => row.id);
  db.transaction(() => {
    const tombstone = db.prepare(`UPDATE widgets SET status='deleted', deleted_at=?, html='' WHERE id=?`);
    const now = Date.now();
    for (const widgetId of live) {
      tombstone.run(now, widgetId);
      clearReviewSnapshots(db, widgetId);
    }
    clearPublicationSnapshots(db, live);
  })();
  return {
    state: 'withdrawn',
    alreadyWithdrawn: live.length === 0,
    widgetIds: chain.map((row) => row.id),
    title: chain[0]?.title ?? null,
    publications: chain.flatMap((row) => getLatestWidgetPublication(db, row.id) ?? []),
  };
}

function clearPublicationSnapshots(db: Database.Database, widgetIds: string[]): void {
  const clear = db.prepare(
    `UPDATE widget_publications
     SET html_snapshot='', state_snapshot=NULL, rendered_png_sha256=NULL, rendered_png_at=NULL
     WHERE widget_id=?`,
  );
  for (const id of widgetIds) clear.run(id);
}

export interface ReapStaleStreamingResult {
  reapedIds: string[];
}

export function reapStaleStreamingWidgets(db: Database.Database, olderThanMs: number): ReapStaleStreamingResult {
  const now = Date.now();
  const rows = db.transaction(() => {
    const reaped = db
      .prepare(
        `UPDATE widgets
         SET status='deleted', deleted_at=?, html=''
         WHERE status='draft'
           AND MAX(COALESCE(html_updated_at, created_at), COALESCE(last_updated_at, 0)) < ?
         RETURNING id`,
      )
      .all(now, now - olderThanMs) as { id: string }[];
    for (const row of reaped) clearReviewSnapshots(db, row.id);
    return reaped;
  })();
  return { reapedIds: rows.map((r) => r.id) };
}

export class InvalidWidgetCursorError extends Error {
  constructor() {
    super('invalid widget list cursor');
    this.name = 'InvalidWidgetCursorError';
  }
}

function encodeCursor(createdAt: number, rowid: number): string {
  return Buffer.from(`${createdAt}:${rowid}`).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: number; rowid: number } {
  const match = /^(\d{1,16}):(\d{1,16})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match || encodeCursor(Number(match[1]), Number(match[2])) !== cursor) throw new InvalidWidgetCursorError();
  return { createdAt: Number(match[1]), rowid: Number(match[2]) };
}

function originClause(origin: WidgetOriginFilter | undefined): string {
  if (origin === 'agent') return " AND origin='agent'";
  if (origin === 'host') return " AND origin LIKE 'host:%'";
  return '';
}

export function countWidgets(db: Database.Database, origin?: WidgetOriginFilter): WidgetCounts {
  const rows = db
    .prepare(
      `SELECT w.created_by_agent_group AS agentGroupId, g.name AS name, COUNT(*) AS n
       FROM widgets w LEFT JOIN agent_groups g ON g.id = w.created_by_agent_group
       WHERE w.status <> 'deleted' AND w.replaced_by_widget_id IS NULL${originClause(origin).replace(/\b(origin)\b/g, 'w.$1')}
       GROUP BY w.created_by_agent_group`,
    )
    .all() as { agentGroupId: string; name: string | null; n: number }[];
  const byAgentGroup: Record<string, number> = {};
  const names: Record<string, string> = {};
  let total = 0;
  for (const row of rows) {
    byAgentGroup[row.agentGroupId] = row.n;
    if (row.name) names[row.agentGroupId] = row.name;
    total += row.n;
  }
  return { total, byAgentGroup, names };
}

export function listWidgets(db: Database.Database, input: ListWidgetsInput = {}): ListWidgetsResult {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const params: any[] = [];
  let where = "status <> 'deleted' AND replaced_by_widget_id IS NULL";
  if (input.agentGroupId) {
    where += ' AND created_by_agent_group=?';
    params.push(input.agentGroupId);
  }
  where += originClause(input.origin);
  if (input.cursor != null) {
    const at = decodeCursor(input.cursor);
    where += ' AND (created_at < ? OR (created_at = ? AND rowid < ?))';
    params.push(at.createdAt, at.createdAt, at.rowid);
  }
  const rows = db
    .prepare(`SELECT rowid AS _rowid, * FROM widgets WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...params, limit) as any[];
  const last = rows[rows.length - 1];
  return {
    widgets: rows.map(rowToWidget),
    nextCursor: rows.length === limit ? encodeCursor(last.created_at, last._rowid) : null,
  };
}

export interface PublicationPngRecord {
  sha256: string;
  renderedAt: number;
}

export function getPublicationPngRecord(db: Database.Database, publicationId: string): PublicationPngRecord | null {
  const row = db
    .prepare(
      `SELECT p.rendered_png_sha256, p.rendered_png_at
       FROM widget_publications p JOIN widgets w ON w.id = p.widget_id
       WHERE p.id = ? AND w.status <> 'deleted'`,
    )
    .get(publicationId) as { rendered_png_sha256: string | null; rendered_png_at: number | null } | undefined;
  if (!row || row.rendered_png_sha256 === null || row.rendered_png_at === null) return null;
  return { sha256: row.rendered_png_sha256, renderedAt: row.rendered_png_at };
}

export function recordPublicationPng(db: Database.Database, publicationId: string, sha256: string): boolean {
  const result = db
    .prepare(
      `UPDATE widget_publications
       SET rendered_png_sha256=?, rendered_png_at=?
       WHERE id=? AND EXISTS (
         SELECT 1 FROM widgets w WHERE w.id = widget_publications.widget_id AND w.status <> 'deleted'
       )`,
    )
    .run(sha256, Date.now(), publicationId);
  return result.changes > 0;
}

export interface WidgetPromptRequest {
  messageId: string;
  widgetId: string;
  agentGroupId: string;
  sessionId: string;
  requestedAt: string;
}

export function recordWidgetPromptRequest(db: Database.Database, request: WidgetPromptRequest): void {
  db.prepare(
    `INSERT INTO widget_prompt_requests (message_id, widget_id, agent_group_id, session_id, requested_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(request.messageId, request.widgetId, request.agentGroupId, request.sessionId, request.requestedAt);
}

export function getLatestWidgetPromptRequest(db: Database.Database, widgetId: string): WidgetPromptRequest | null {
  const row = db
    .prepare(
      `SELECT message_id, widget_id, agent_group_id, session_id, requested_at
       FROM widget_prompt_requests
       WHERE widget_id = ?
       ORDER BY requested_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(widgetId) as
    | { message_id: string; widget_id: string; agent_group_id: string; session_id: string; requested_at: string }
    | undefined;
  if (!row) return null;
  return {
    messageId: row.message_id,
    widgetId: row.widget_id,
    agentGroupId: row.agent_group_id,
    sessionId: row.session_id,
    requestedAt: row.requested_at,
  };
}
