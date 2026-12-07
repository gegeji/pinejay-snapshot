import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { canonicalJson } from '../../shared/util/canonical-json.js';

export const FEEDBACK_DIMENSIONS = [
  'design',
  'informationAccuracy',
  'aesthetics',
  'kindClassification',
  'styleCompliance',
  'copyTone',
  'designLayer',
] as const;
export type FeedbackDimension = (typeof FEEDBACK_DIMENSIONS)[number];

export const BLOCKING_DIMENSIONS: readonly FeedbackDimension[] = [
  'design',
  'informationAccuracy',
  'kindClassification',
  'styleCompliance',
  'copyTone',
];

export type FeedbackKind = 'blocking' | 'advice';
export type FeedbackDecision = 'adopt' | 'decline' | 'dispute';
export type FeedbackOutcome = 'implemented' | 'not_implemented' | 'reason_accepted' | 'reason_rejected';
export type FeedbackResponseSource = 'revision' | 'publication';

export const MAX_WIDGET_REVIEWS = 4;
export const MAX_BLOCKING_FEEDBACK = 3;
export const MAX_ADVICE_FEEDBACK = 5;
export const MAX_REVIEW_FEEDBACK = MAX_BLOCKING_FEEDBACK + MAX_ADVICE_FEEDBACK;
export const MAX_REVIEW_VIEWS = 4;
export const MAX_REVIEW_VIEW_LABEL = 40;
export const MAX_REVIEW_VIEW_STATE_BYTES = 200_000;
export const MIN_FEEDBACK_TEXT = 12;
export const MIN_RESPONSE_NOTE = 4;

export function feedbackKindOf(dimension: FeedbackDimension): FeedbackKind {
  return BLOCKING_DIMENSIONS.includes(dimension) ? 'blocking' : 'advice';
}

export function feedbackLabel(seq: number): string {
  return `F${seq}`;
}

export type FeedbackStatus =
  | 'awaiting_response'
  | 'awaiting_check'
  | 'declined_at_publication'
  | 'implemented'
  | 'reason_accepted'
  | 'not_implemented'
  | 'reason_rejected';

export interface FeedbackResponseRecord {
  id: number;
  decision: FeedbackDecision;
  note: string;
  source: FeedbackResponseSource;
  htmlRevision: number;
  stateVersion: number;
  publicationId: string | null;
  createdAt: number;
}

export interface FeedbackCheckRecord {
  id: number;
  responseId: number;
  reviewId: number;
  outcome: FeedbackOutcome;
  justification: string;
  createdAt: number;
}

export interface FeedbackItem {
  id: number;
  label: string;
  seq: number;
  reviewId: number;
  dimension: FeedbackDimension;
  kind: FeedbackKind;
  text: string;
  createdAt: number;
  responses: FeedbackResponseRecord[];
  checks: FeedbackCheckRecord[];
  status: FeedbackStatus;
}

function statusOf(
  kind: FeedbackKind,
  responses: FeedbackResponseRecord[],
  checks: FeedbackCheckRecord[],
): FeedbackStatus {
  const response = responses.at(-1);
  if (!response) return 'awaiting_response';
  const check = checks.find((entry) => entry.responseId === response.id);
  if (!check) return response.source === 'publication' ? 'declined_at_publication' : 'awaiting_check';
  if (check.outcome === 'implemented' || check.outcome === 'reason_accepted') return check.outcome;
  return kind === 'blocking' ? 'awaiting_response' : check.outcome;
}

export function listFeedback(db: Database.Database, widgetId: string): FeedbackItem[] {
  const items = db
    .prepare('SELECT * FROM widget_review_feedback WHERE widget_id=? ORDER BY seq')
    .all(widgetId) as any[];
  if (items.length === 0) return [];
  const responses = db
    .prepare('SELECT * FROM widget_feedback_responses WHERE widget_id=? ORDER BY created_at, id')
    .all(widgetId) as any[];
  const checks = db
    .prepare(
      `SELECT c.* FROM widget_feedback_checks c
       JOIN widget_review_feedback f ON f.id = c.feedback_id
       WHERE f.widget_id=? ORDER BY c.created_at, c.id`,
    )
    .all(widgetId) as any[];
  return items.map((row) => {
    const own = responses
      .filter((response) => response.feedback_id === row.id)
      .map((response): FeedbackResponseRecord => ({
        id: response.id,
        decision: response.decision,
        note: response.note,
        source: response.source,
        htmlRevision: response.html_revision,
        stateVersion: response.state_version,
        publicationId: response.publication_id ?? null,
        createdAt: response.created_at,
      }));
    const ownChecks = checks
      .filter((check) => check.feedback_id === row.id)
      .map((check): FeedbackCheckRecord => ({
        id: check.id,
        responseId: check.response_id,
        reviewId: check.review_id,
        outcome: check.outcome,
        justification: check.justification,
        createdAt: check.created_at,
      }));
    return {
      id: row.id,
      label: feedbackLabel(row.seq),
      seq: row.seq,
      reviewId: row.review_id,
      dimension: row.dimension,
      kind: row.kind,
      text: row.text,
      createdAt: row.created_at,
      responses: own,
      checks: ownChecks,
      status: statusOf(row.kind, own, ownChecks),
    };
  });
}

export function feedbackAwaitingResponse(items: FeedbackItem[]): FeedbackItem[] {
  return items.filter((item) => item.status === 'awaiting_response');
}

export function feedbackAwaitingCheck(items: FeedbackItem[]): FeedbackItem[] {
  return items.filter((item) => item.status === 'awaiting_check');
}

export function openBlockingFeedback(items: FeedbackItem[]): FeedbackItem[] {
  return items.filter(
    (item) => item.kind === 'blocking' && (item.status === 'awaiting_response' || item.status === 'awaiting_check'),
  );
}

export function feedbackLimitViolation(items: ReadonlyArray<{ dimension: FeedbackDimension }>): string | null {
  const blocking = items.filter((item) => feedbackKindOf(item.dimension) === 'blocking').length;
  const advice = items.length - blocking;
  if (blocking > MAX_BLOCKING_FEEDBACK) {
    return `a round raises at most ${MAX_BLOCKING_FEEDBACK} blocking items; this one raised ${blocking}`;
  }
  if (advice > MAX_ADVICE_FEEDBACK) {
    return `a round raises at most ${MAX_ADVICE_FEEDBACK} advice items; this one raised ${advice}`;
  }
  return null;
}

export function revisedDimensionsMissingFeedback(
  items: ReadonlyArray<{ dimension: FeedbackDimension }>,
  revisedDimensions: Iterable<FeedbackDimension>,
): FeedbackDimension[] {
  const blocking = items.filter((item) => feedbackKindOf(item.dimension) === 'blocking').length;
  if (blocking >= MAX_BLOCKING_FEEDBACK) return [];
  return [...revisedDimensions].filter((dimension) => !items.some((item) => item.dimension === dimension));
}

export function describeFeedback(item: FeedbackItem) {
  const response = item.responses.at(-1);
  return {
    id: item.label,
    kind: item.kind,
    dimension: item.dimension,
    text: item.text,
    ...(response
      ? {
          response: {
            decision: response.decision,
            note: response.note,
            source: response.source,
            htmlRevision: response.htmlRevision,
          },
        }
      : {}),
  };
}

export interface ReviewFeedbackInput {
  dimension: FeedbackDimension;
  text: string;
}

export interface FeedbackCheckInput {
  id: string;
  outcome: FeedbackOutcome;
  justification: string;
}

export class FeedbackValidationError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function parseReviewFeedback(
  raw: unknown,
  revisedDimensions: ReadonlySet<FeedbackDimension>,
): ReviewFeedbackInput[] {
  if (!Array.isArray(raw)) {
    throw new FeedbackValidationError(400, 'INVALID_REVIEW_FEEDBACK', 'feedback must be an array');
  }
  const items = raw.map((entry) => {
    const item = entry as { dimension?: unknown; text?: unknown } | null;
    const dimension = item?.dimension as FeedbackDimension;
    if (!item || !FEEDBACK_DIMENSIONS.includes(dimension) || typeof item.text !== 'string') {
      throw new FeedbackValidationError(
        400,
        'INVALID_REVIEW_FEEDBACK',
        'each feedback item needs a dimension and text',
      );
    }
    const text = item.text.trim();
    if (text.length < MIN_FEEDBACK_TEXT) {
      throw new FeedbackValidationError(
        400,
        'INVALID_REVIEW_FEEDBACK',
        `each feedback item needs at least ${MIN_FEEDBACK_TEXT} characters of actionable text`,
      );
    }
    if (feedbackKindOf(dimension) === 'blocking' && !revisedDimensions.has(dimension)) {
      throw new FeedbackValidationError(
        400,
        'INVALID_REVIEW_FEEDBACK',
        `a ${dimension} item can only accompany a ${dimension} revise verdict`,
      );
    }
    return { dimension, text };
  });
  const limit = feedbackLimitViolation(items);
  if (limit) throw new FeedbackValidationError(400, 'INVALID_REVIEW_FEEDBACK', limit);
  const [missing] = revisedDimensionsMissingFeedback(items, revisedDimensions);
  if (missing) {
    throw new FeedbackValidationError(
      400,
      'INVALID_REVIEW_FEEDBACK',
      `the ${missing} revise verdict needs at least one feedback item`,
    );
  }
  return items;
}

const OUTCOMES_BY_DECISION: Record<FeedbackDecision, readonly FeedbackOutcome[]> = {
  adopt: ['implemented', 'not_implemented'],
  decline: ['reason_accepted', 'reason_rejected'],
  dispute: ['reason_accepted', 'reason_rejected'],
};

export function parseFeedbackChecks(
  raw: unknown,
  awaiting: FeedbackItem[],
): Array<FeedbackCheckInput & { item: FeedbackItem }> {
  if (awaiting.length === 0 && (raw === undefined || (Array.isArray(raw) && raw.length === 0))) return [];
  if (!Array.isArray(raw)) {
    throw new FeedbackValidationError(
      400,
      'FEEDBACK_CHECKS_REQUIRED',
      `this review must check the earlier feedback ${awaiting.map((item) => item.label).join(', ')}`,
    );
  }
  const byLabel = new Map(awaiting.map((item) => [item.label, item]));
  const seen = new Set<string>();
  const checks = raw.map((entry) => {
    const check = entry as { id?: unknown; outcome?: unknown; justification?: unknown } | null;
    const item = typeof check?.id === 'string' ? byLabel.get(check.id) : undefined;
    if (!check || !item || seen.has(item.label)) {
      throw new FeedbackValidationError(
        400,
        'INVALID_FEEDBACK_CHECKS',
        `checks must name each awaiting item once: ${[...byLabel.keys()].join(', ') || 'none'}`,
      );
    }
    seen.add(item.label);
    const decision = item.responses.at(-1)!.decision;
    const outcome = check.outcome as FeedbackOutcome;
    if (!OUTCOMES_BY_DECISION[decision].includes(outcome)) {
      throw new FeedbackValidationError(
        400,
        'INVALID_FEEDBACK_CHECKS',
        `${item.label} was answered ${decision}; its check must be ${OUTCOMES_BY_DECISION[decision].join(' or ')}`,
      );
    }
    if (typeof check.justification !== 'string' || check.justification.trim().length < MIN_FEEDBACK_TEXT) {
      throw new FeedbackValidationError(
        400,
        'INVALID_FEEDBACK_CHECKS',
        `the check of ${item.label} needs at least ${MIN_FEEDBACK_TEXT} characters of visible evidence`,
      );
    }
    return { id: item.label, outcome, justification: check.justification.trim(), item };
  });
  const missing = awaiting.filter((item) => !seen.has(item.label));
  if (missing.length > 0) {
    throw new FeedbackValidationError(
      400,
      'FEEDBACK_CHECKS_REQUIRED',
      `this review must also check ${missing.map((item) => item.label).join(', ')}`,
    );
  }
  return checks;
}

export function checkReopensBlocking(item: FeedbackItem, outcome: FeedbackOutcome): boolean {
  return item.kind === 'blocking' && (outcome === 'not_implemented' || outcome === 'reason_rejected');
}

export function recordReviewFeedback(
  db: Database.Database,
  widgetId: string,
  reviewId: number,
  feedback: ReviewFeedbackInput[],
  createdAt: number,
): Array<{ id: string; kind: FeedbackKind; dimension: FeedbackDimension; text: string }> {
  const { next } = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM widget_review_feedback WHERE widget_id=?')
    .get(widgetId) as { next: number };
  const insert = db.prepare(
    `INSERT INTO widget_review_feedback (widget_id, review_id, seq, dimension, kind, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  return feedback.map((item, index) => {
    const seq = next + index;
    const kind = feedbackKindOf(item.dimension);
    insert.run(widgetId, reviewId, seq, item.dimension, kind, item.text, createdAt);
    return { id: feedbackLabel(seq), kind, dimension: item.dimension, text: item.text };
  });
}

export function recordFeedbackChecks(
  db: Database.Database,
  reviewId: number,
  checks: Array<FeedbackCheckInput & { item: FeedbackItem }>,
  createdAt: number,
): void {
  const insert = db.prepare(
    `INSERT INTO widget_feedback_checks (feedback_id, response_id, review_id, outcome, justification, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const check of checks) {
    insert.run(check.item.id, check.item.responses.at(-1)!.id, reviewId, check.outcome, check.justification, createdAt);
  }
}

export interface ParsedFeedbackResponse {
  item: FeedbackItem;
  decision: FeedbackDecision;
  note: string;
}

export function parseFeedbackResponses(
  raw: unknown,
  items: FeedbackItem[],
  mode: FeedbackResponseSource,
): ParsedFeedbackResponse[] {
  const awaiting = feedbackAwaitingResponse(items);
  if (mode === 'publication') {
    const blocking = awaiting.filter((item) => item.kind === 'blocking');
    if (blocking.length > 0) {
      throw new FeedbackValidationError(
        409,
        'FEEDBACK_RESPONSE_REQUIRED',
        `blocking feedback ${blocking.map((item) => item.label).join(', ')} is unanswered; ` +
          'answer it with revise_widget and request a new review before publishing',
      );
    }
  }
  if (awaiting.length === 0 && (raw === undefined || (Array.isArray(raw) && raw.length === 0))) return [];
  const list = raw === undefined ? [] : raw;
  if (!Array.isArray(list)) {
    throw new FeedbackValidationError(400, 'INVALID_FEEDBACK_RESPONSES', 'feedback responses must be an array');
  }
  const byLabel = new Map(awaiting.map((item) => [item.label, item]));
  const seen = new Set<string>();
  const parsed = list.map((entry): ParsedFeedbackResponse => {
    const response = entry as { id?: unknown; decision?: unknown; note?: unknown } | null;
    const item = typeof response?.id === 'string' ? byLabel.get(response.id) : undefined;
    if (!response || !item || seen.has(item.label)) {
      throw new FeedbackValidationError(
        400,
        'INVALID_FEEDBACK_RESPONSES',
        `responses must name each unanswered item once: ${[...byLabel.keys()].join(', ') || 'none'}`,
      );
    }
    seen.add(item.label);
    const decision = (
      mode === 'publication' ? (response.decision ?? 'decline') : response.decision
    ) as FeedbackDecision;
    const allowed: readonly FeedbackDecision[] =
      mode === 'publication' ? ['decline'] : item.kind === 'blocking' ? ['adopt', 'dispute'] : ['adopt', 'decline'];
    if (!allowed.includes(decision)) {
      throw new FeedbackValidationError(
        400,
        'INVALID_FEEDBACK_RESPONSES',
        mode === 'publication'
          ? `${item.label} can only be declined at publication; to adopt it, revise and request a new review`
          : `${item.label} is ${item.kind}; answer it with ${allowed.join(' or ')}`,
      );
    }
    if (typeof response.note !== 'string' || response.note.trim().length < MIN_RESPONSE_NOTE) {
      throw new FeedbackValidationError(
        400,
        'INVALID_FEEDBACK_RESPONSES',
        `the answer to ${item.label} needs a note of at least ${MIN_RESPONSE_NOTE} characters`,
      );
    }
    return { item, decision, note: response.note.trim() };
  });
  const missing = awaiting.filter((item) => !seen.has(item.label));
  if (missing.length > 0) {
    throw new FeedbackValidationError(
      409,
      'FEEDBACK_RESPONSE_REQUIRED',
      `answer every unanswered review item before ${mode === 'revision' ? 'revising' : 'publishing'}: ` +
        missing.map((item) => `${item.label} (${item.kind}) ${item.text}`).join('; '),
    );
  }
  return parsed;
}

export function recordFeedbackResponses(
  db: Database.Database,
  widgetId: string,
  responses: ParsedFeedbackResponse[],
  origin: { source: FeedbackResponseSource; htmlRevision: number; stateVersion: number; publicationId?: string | null },
): void {
  const insert = db.prepare(
    `INSERT INTO widget_feedback_responses
       (feedback_id, widget_id, decision, note, source, html_revision, state_version, publication_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const createdAt = Date.now();
  for (const response of responses) {
    insert.run(
      response.item.id,
      widgetId,
      response.decision,
      response.note,
      origin.source,
      origin.htmlRevision,
      origin.stateVersion,
      origin.publicationId ?? null,
      createdAt,
    );
  }
}

export function stateSnapshotSha(state: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(state ?? null))
    .digest('hex');
}

export function storeHtmlSnapshot(db: Database.Database, widgetId: string, htmlRevision: number, html: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO widget_review_html_snapshots (widget_id, html_revision, html, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(widgetId, htmlRevision, html, Date.now());
}

export function storeStateSnapshot(db: Database.Database, widgetId: string, state: unknown): string {
  const sha = stateSnapshotSha(state);
  db.prepare(
    `INSERT OR IGNORE INTO widget_review_state_snapshots (widget_id, state_sha256, state_json, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(widgetId, sha, JSON.stringify(state ?? null), Date.now());
  return sha;
}

export function getStateSnapshot(db: Database.Database, widgetId: string, sha: string): { state: unknown } | null {
  const row = db
    .prepare('SELECT state_json FROM widget_review_state_snapshots WHERE widget_id=? AND state_sha256=?')
    .get(widgetId, sha) as { state_json: string } | undefined;
  return row ? { state: JSON.parse(row.state_json) } : null;
}

export function clearReviewSnapshots(db: Database.Database, widgetId: string): void {
  db.prepare('DELETE FROM widget_review_html_snapshots WHERE widget_id=?').run(widgetId);
  db.prepare('DELETE FROM widget_review_state_snapshots WHERE widget_id=?').run(widgetId);
}

export interface CaptureSnapshot {
  html: string;
  state: unknown;
  stateVersion: number;
}

export function resolveCaptureSnapshot(
  db: Database.Database,
  widgetId: string,
  captureId: string,
): CaptureSnapshot | null {
  const capture = db
    .prepare(
      `SELECT c.html_revision, c.state_version, c.state_sha256 FROM widget_screenshot_captures c
       JOIN widgets w ON w.id = c.widget_id
       WHERE c.id=? AND c.widget_id=? AND w.status <> 'deleted'`,
    )
    .get(captureId, widgetId) as
    { html_revision: number; state_version: number; state_sha256: string | null } | undefined;
  if (!capture) return null;
  const snapshot = db
    .prepare('SELECT html FROM widget_review_html_snapshots WHERE widget_id=? AND html_revision=?')
    .get(widgetId, capture.html_revision) as { html: string } | undefined;
  const publication = db
    .prepare(
      `SELECT html_snapshot, state_snapshot, state_version FROM widget_publications
       WHERE widget_id=? AND html_revision=? AND html_snapshot <> ''
       ORDER BY published_at DESC LIMIT 1`,
    )
    .get(widgetId, capture.html_revision) as
    { html_snapshot: string; state_snapshot: string | null; state_version: number } | undefined;
  const html = snapshot?.html ?? publication?.html_snapshot;
  if (!html) return null;
  if (capture.state_sha256) {
    const state = getStateSnapshot(db, widgetId, capture.state_sha256);
    if (!state) return null;
    return { html, state: state.state, stateVersion: capture.state_version };
  }
  if (capture.state_version === 0) return { html, state: null, stateVersion: 0 };
  if (publication && publication.state_version === capture.state_version) {
    return {
      html,
      state: publication.state_snapshot != null ? JSON.parse(publication.state_snapshot) : null,
      stateVersion: capture.state_version,
    };
  }
  return null;
}

export interface ReviewTrailCapture {
  id: string;
  label: string | null;
  redrawable: boolean;
}

export interface ReviewTrailResponse {
  label: string;
  kind: FeedbackKind;
  decision: FeedbackDecision;
  note: string;
}

export interface ReviewTrailCheck {
  label: string;
  kind: FeedbackKind;
  outcome: FeedbackOutcome;
  justification: string;
  reopened: boolean;
}

export interface ReviewTrailRaised {
  label: string;
  kind: FeedbackKind;
  dimension: FeedbackDimension;
  text: string;
}

export interface ReviewTrailSubmitStep {
  type: 'submit';
  version: number;
  at: number;
  captures: ReviewTrailCapture[];
}

export interface ReviewTrailRevisionStep {
  type: 'revision';
  version: number;
  htmlChanged: boolean;
  at: number;
  captures: ReviewTrailCapture[];
  responses: ReviewTrailResponse[];
}

export interface ReviewTrailReviewStep {
  type: 'review';
  number: number;
  version: number;
  htmlRevision: number;
  stateVersion: number;
  status: 'pass' | 'revise';
  at: number;
  feedbackRecorded: boolean;
  checks: ReviewTrailCheck[];
  raised: ReviewTrailRaised[];
  legacy: { revisionInstructions: string | null; advice: string | null };
  reviewerModel: string | null;
  authorModel: string | null;
}

export interface ReviewTrailPublicationStep {
  type: 'publication';
  version: number | null;
  at: number;
  declines: ReviewTrailResponse[];
}

export type ReviewTrailStep =
  ReviewTrailSubmitStep | ReviewTrailRevisionStep | ReviewTrailReviewStep | ReviewTrailPublicationStep;

export interface ReviewTrailIndexItem {
  label: string;
  kind: FeedbackKind;
  dimension: FeedbackDimension;
  status: FeedbackStatus;
  checks: Array<{ review: number; outcome: FeedbackOutcome }>;
  revisionDecisions: FeedbackDecision[];
}

export interface ReviewTrailSummary {
  reviews: number;
  revisions: number;
  items: number;
  implemented: number;
  reasonAccepted: number;
  declinedAtPublication: number;
  notImplemented: number;
  reasonRejected: number;
  open: number;
  lastVerdict: 'pass' | 'revise' | null;
  lastVersion: number | null;
  publishedVersion: number | null;
}

export interface ReviewTrail {
  steps: ReviewTrailStep[];
  items: ReviewTrailIndexItem[];
  summary: ReviewTrailSummary;
  feedbackRecorded: boolean;
}

export function buildReviewTrail(db: Database.Database, widgetId: string): ReviewTrail {
  const reviews = db
    .prepare(
      `SELECT r.id, r.screenshot_id, r.html_revision, r.state_version, r.overall_status, r.created_at,
              r.feedback_recorded, r.view_screenshot_ids_json, r.revision_instructions, r.design_layer_json,
              r.reviewer_model, r.author_model, c.captured_at
       FROM widget_visual_reviews r
       LEFT JOIN widget_screenshot_captures c ON c.id = r.screenshot_id
       WHERE r.widget_id=? ORDER BY r.created_at, r.id`,
    )
    .all(widgetId) as any[];
  const publications = db
    .prepare(
      'SELECT id, html_revision, published_at FROM widget_publications WHERE widget_id=? ORDER BY published_at, id',
    )
    .all(widgetId) as Array<{ id: string; html_revision: number; published_at: number }>;
  const items = listFeedback(db, widgetId);
  const labelOf = db.prepare('SELECT view_label FROM widget_screenshot_captures WHERE id=? AND widget_id=?');

  const reviewIndex = new Map<number, number>(reviews.map((review, index) => [review.id, index]));
  const versionOf = new Map<number, number>();
  for (const review of reviews) {
    if (!versionOf.has(review.html_revision)) versionOf.set(review.html_revision, versionOf.size + 1);
  }
  const capturesOf = (review: any): ReviewTrailCapture[] => {
    const viewIds: string[] = review.view_screenshot_ids_json ? JSON.parse(review.view_screenshot_ids_json) : [];
    return [review.screenshot_id as string, ...viewIds].map((id, position) => ({
      id,
      label:
        position === 0
          ? null
          : (((labelOf.get(id, widgetId) as { view_label: string | null } | undefined)?.view_label ?? null) as
              string | null),
      redrawable: resolveCaptureSnapshot(db, widgetId, id) !== null,
    }));
  };
  const answerOf = (item: FeedbackItem, response: FeedbackResponseRecord): ReviewTrailResponse => ({
    label: item.label,
    kind: item.kind,
    decision: response.decision,
    note: response.note,
  });

  const answersBefore = new Map<number, Array<{ answer: ReviewTrailResponse; at: number; htmlRevision: number }>>();
  const trailing: Array<{ answer: ReviewTrailResponse; at: number; htmlRevision: number }> = [];
  for (const item of items) {
    for (const response of item.responses) {
      if (response.source !== 'revision') continue;
      const checkedBy = item.checks.find((check) => check.responseId === response.id)?.reviewId;
      let index = checkedBy !== undefined ? (reviewIndex.get(checkedBy) ?? -1) : -1;
      if (index < 0) index = reviews.findIndex((review) => review.created_at >= response.createdAt);
      const entry = { answer: answerOf(item, response), at: response.createdAt, htmlRevision: response.htmlRevision };
      if (index < 1) trailing.push(entry);
      else answersBefore.set(index, [...(answersBefore.get(index) ?? []), entry]);
    }
  }

  const steps: ReviewTrailStep[] = [];
  reviews.forEach((review, index) => {
    const version = versionOf.get(review.html_revision)!;
    const reviewedAt = (review.captured_at as number | null) ?? review.created_at;
    if (index === 0) {
      steps.push({ type: 'submit', version, at: reviewedAt, captures: capturesOf(review) });
    } else {
      const answers = answersBefore.get(index) ?? [];
      const htmlChanged = review.html_revision !== reviews[index - 1].html_revision;
      if (htmlChanged || answers.length > 0) {
        steps.push({
          type: 'revision',
          version,
          htmlChanged,
          at: answers.length > 0 ? Math.min(...answers.map((entry) => entry.at)) : reviewedAt,
          captures: capturesOf(review),
          responses: answers.map((entry) => entry.answer),
        });
      }
    }
    steps.push({
      type: 'review',
      number: index + 1,
      version,
      htmlRevision: review.html_revision,
      stateVersion: review.state_version,
      status: review.overall_status,
      at: review.created_at,
      feedbackRecorded: review.feedback_recorded === 1,
      checks: items.flatMap((item) =>
        item.checks
          .filter((check) => check.reviewId === review.id)
          .map((check) => ({
            label: item.label,
            kind: item.kind,
            outcome: check.outcome,
            justification: check.justification,
            reopened: checkReopensBlocking(item, check.outcome),
          })),
      ),
      raised: items
        .filter((item) => item.reviewId === review.id)
        .map((item) => ({ label: item.label, kind: item.kind, dimension: item.dimension, text: item.text })),
      legacy: {
        revisionInstructions: review.revision_instructions || null,
        advice: (review.design_layer_json ? JSON.parse(review.design_layer_json).advice : null) || null,
      },
      reviewerModel: review.reviewer_model ?? null,
      authorModel: review.author_model ?? null,
    });
  });
  if (trailing.length > 0) {
    const htmlRevision = Math.max(...trailing.map((entry) => entry.htmlRevision));
    const reviewed = versionOf.get(htmlRevision);
    steps.push({
      type: 'revision',
      version: reviewed ?? versionOf.size + 1,
      htmlChanged: reviewed === undefined,
      at: Math.min(...trailing.map((entry) => entry.at)),
      captures: [],
      responses: trailing.map((entry) => entry.answer),
    });
  }
  for (const publication of publications) {
    const step: ReviewTrailPublicationStep = {
      type: 'publication',
      version: versionOf.get(publication.html_revision) ?? null,
      at: publication.published_at,
      declines: items.flatMap((item) =>
        item.responses
          .filter((response) => response.source === 'publication' && response.publicationId === publication.id)
          .map((response) => answerOf(item, response)),
      ),
    };
    const after = steps.findIndex((entry, position) => position > 0 && entry.at > publication.published_at);
    if (after < 0) steps.push(step);
    else steps.splice(after, 0, step);
  }

  const reviewSteps = steps.filter((step): step is ReviewTrailReviewStep => step.type === 'review');
  const lastReview = reviewSteps.at(-1);
  const lastPublication = steps
    .filter((step): step is ReviewTrailPublicationStep => step.type === 'publication')
    .at(-1);
  const count = (status: FeedbackStatus) => items.filter((item) => item.status === status).length;
  return {
    steps,
    items: items.map((item) => ({
      label: item.label,
      kind: item.kind,
      dimension: item.dimension,
      status: item.status,
      checks: item.checks.map((check) => ({
        review: (reviewIndex.get(check.reviewId) ?? -1) + 1,
        outcome: check.outcome,
      })),
      revisionDecisions: item.responses
        .filter((response) => response.source === 'revision')
        .map((response) => response.decision),
    })),
    feedbackRecorded: reviewSteps.some((step) => step.feedbackRecorded),
    summary: {
      reviews: reviewSteps.length,
      revisions: steps.filter((step) => step.type === 'revision').length,
      items: items.length,
      implemented: count('implemented'),
      reasonAccepted: count('reason_accepted'),
      declinedAtPublication: count('declined_at_publication'),
      notImplemented: count('not_implemented'),
      reasonRejected: count('reason_rejected'),
      open: count('awaiting_response') + count('awaiting_check'),
      lastVerdict: lastReview?.status ?? null,
      lastVersion: lastReview?.version ?? null,
      publishedVersion: lastPublication?.version ?? null,
    },
  };
}
