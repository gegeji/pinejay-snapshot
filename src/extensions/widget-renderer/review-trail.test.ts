import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { buildSampleTrail } from './__fixtures__/review-trail-sample.js';
import { createWidget, patchWidgetHtml, publishWidget, writeScreenshotCapture, writeVisualReview } from './db.js';
import {
  buildReviewTrail,
  FeedbackValidationError,
  listFeedback,
  parseFeedbackChecks,
  parseFeedbackResponses,
  recordFeedbackResponses,
  resolveCaptureSnapshot,
  stateSnapshotSha,
} from './review-trail.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const pass = { status: 'pass' as const, justification: 'Visible evidence supports this verdict.' };
const verdicts = {
  design: pass,
  informationAccuracy: pass,
  aesthetics: pass,
  kindClassification: { observedKind: 'chart', matchesDeclaredKind: true, justification: 'It is visibly a chart.' },
  styleCompliance: { ...pass, almaLikeComposition: false },
};

let db: BetterSqlite3.Database;
beforeEach(() => {
  db = new BetterSqlite3(migratedCentralDbImage());
});

function reviewWith(id: string, input: Partial<Parameters<typeof writeVisualReview>[3]>) {
  const capture = writeScreenshotCapture(db, id, 1, 0, 'a'.repeat(64));
  return writeVisualReview(db, id, capture.id, { ...verdicts, copyTone: pass, ...input } as any);
}

describe('review trail', () => {
  test('a blocking item still unanswered blocks publication; advice can only be declined there', () => {
    const widget = createWidget(db, { agentGroupId: 'g', html: '<p>x</p>' });
    reviewWith(widget.id, {
      copyTone: { status: 'revise', justification: 'A disclaimer footer is visible.' },
      feedback: [
        { dimension: 'copyTone', text: 'Delete the disclaimer footer line.' },
        { dimension: 'aesthetics', text: 'Use the accent on the headline figure.' },
      ],
    });
    const items = listFeedback(db, widget.id);
    expect(items.map((item) => [item.label, item.kind, item.status])).toEqual([
      ['F1', 'blocking', 'awaiting_response'],
      ['F2', 'advice', 'awaiting_response'],
    ]);
    expect(() => parseFeedbackResponses([], items, 'publication')).toThrow(FeedbackValidationError);
    expect(() =>
      parseFeedbackResponses([{ id: 'F1', decision: 'dispute', note: 'too short' }], items.slice(0, 1), 'revision'),
    ).not.toThrow();
    expect(() =>
      parseFeedbackResponses(
        [{ id: 'F2', decision: 'dispute', note: 'Advice cannot be disputed.' }],
        items.slice(1),
        'revision',
      ),
    ).toThrow(/adopt or decline/);
  });

  test('status follows the latest answer and its check; failed advice closes, failed blocking reopens', () => {
    const widget = createWidget(db, { agentGroupId: 'g', html: '<p>x</p>' });
    reviewWith(widget.id, {
      copyTone: { status: 'revise', justification: 'A disclaimer footer is visible.' },
      feedback: [
        { dimension: 'copyTone', text: 'Delete the disclaimer footer line.' },
        { dimension: 'designLayer', text: 'Push the bold move further across.' },
      ],
    });
    const answers = parseFeedbackResponses(
      [
        { id: 'F1', decision: 'dispute', note: 'The line states a data source.' },
        { id: 'F2', decision: 'adopt', note: 'Widened the stroke.' },
      ],
      listFeedback(db, widget.id),
      'revision',
    );
    recordFeedbackResponses(db, widget.id, answers, { source: 'revision', htmlRevision: 1, stateVersion: 0 });
    expect(listFeedback(db, widget.id).map((item) => item.status)).toEqual(['awaiting_check', 'awaiting_check']);
    const checks = parseFeedbackChecks(
      [
        { id: 'F1', outcome: 'reason_rejected', justification: 'The footer still reads as a disclaimer.' },
        { id: 'F2', outcome: 'not_implemented', justification: 'The stroke width looks unchanged.' },
      ],
      listFeedback(db, widget.id),
    );
    const written = reviewWith(widget.id, { feedback: [], priorChecks: checks });
    expect(written.status).toBe('revise');
    expect(written.reopened).toEqual(['F1']);
    expect(listFeedback(db, widget.id).map((item) => item.status)).toEqual(['awaiting_response', 'not_implemented']);
    const trail = buildReviewTrail(db, widget.id);
    expect(trail.summary).toEqual(expect.objectContaining({ reviews: 2, items: 2, notImplemented: 1, open: 1 }));
    expect(trail.steps.map((step) => step.type)).toEqual(['submit', 'review', 'revision', 'review']);
    const second = trail.steps[3]!;
    expect(second.type === 'review' && second.checks.map((check) => [check.label, check.reopened])).toEqual([
      ['F1', true],
      ['F2', false],
    ]);
  });

  test('captures made before snapshots redraw from a publication of the same revision', () => {
    const widget = createWidget(db, { agentGroupId: 'g', html: '<p>published</p>', initialState: { a: 1 } });
    const capture = writeScreenshotCapture(db, widget.id, 1, 1, 'b'.repeat(64));
    db.prepare('DELETE FROM widget_review_html_snapshots').run();
    db.prepare('DELETE FROM widget_review_state_snapshots').run();
    db.prepare('UPDATE widget_screenshot_captures SET state_sha256=NULL').run();
    expect(resolveCaptureSnapshot(db, widget.id, capture.id)).toBeNull();
    publishWidget(db, widget.id);
    expect(resolveCaptureSnapshot(db, widget.id, capture.id)).toEqual({
      html: '<p>published</p>',
      state: { a: 1 },
      stateVersion: 1,
    });
    expect(stateSnapshotSha({ b: 1, a: 2 })).toBe(stateSnapshotSha({ a: 2, b: 1 }));
  });
});

describe('review trail steps', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function sample() {
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = Date.UTC(2026, 9, 29, 5, 47);
    vi.setSystemTime(now);
    const id = buildSampleTrail(db, (ms) => vi.setSystemTime((now += ms)));
    return buildReviewTrail(db, id);
  }

  test('submission, reviews, revisions and publication follow in time order with consecutive versions', () => {
    const trail = sample();
    expect(
      trail.steps.map((step) =>
        step.type === 'review'
          ? `review ${step.number} v${step.version} ${step.status}`
          : `${step.type} v${step.version}`,
      ),
    ).toEqual([
      'submit v1',
      'review 1 v1 revise',
      'revision v2',
      'review 2 v2 revise',
      'revision v3',
      'review 3 v3 revise',
      'revision v4',
      'review 4 v4 pass',
      'publication v4',
    ]);
    const reviews = trail.steps.filter((step) => step.type === 'review');
    expect(reviews.map((step) => step.htmlRevision)).toEqual([1, 4, 7, 10]);
    const times = trail.steps.map((step) => step.at);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  test('answers sit in the revision that carried them; each review lists its checks, then its new items', () => {
    const trail = sample();
    const revisions = trail.steps.filter((step) => step.type === 'revision');
    expect(revisions.map((step) => step.responses.map((response) => response.label))).toEqual([
      ['F1', 'F2', 'F3', 'F4', 'F5'],
      ['F2', 'F6', 'F7'],
      ['F8'],
    ]);
    expect(revisions.every((step) => step.htmlChanged && step.captures.length === 1)).toBe(true);
    const reviews = trail.steps.filter((step) => step.type === 'review');
    expect(reviews.map((step) => step.checks.map((check) => `${check.label} ${check.outcome}`))).toEqual([
      [],
      ['F1 implemented', 'F2 not_implemented', 'F3 implemented', 'F4 implemented', 'F5 implemented'],
      ['F2 implemented', 'F6 implemented', 'F7 implemented'],
      ['F8 implemented'],
    ]);
    expect(reviews[1]!.checks.filter((check) => check.reopened).map((check) => check.label)).toEqual(['F2']);
    expect(reviews.map((step) => step.raised.map((item) => `${item.label} ${item.kind}`))).toEqual([
      ['F1 blocking', 'F2 blocking', 'F3 blocking', 'F4 advice', 'F5 advice'],
      ['F6 blocking', 'F7 advice'],
      ['F8 blocking'],
      ['F9 advice'],
    ]);
    const publication = trail.steps.at(-1)!;
    expect(publication.type === 'publication' && publication.declines.map((response) => response.label)).toEqual([
      'F9',
    ]);
  });

  test('the by-item table and summary carry every check and the final status', () => {
    const trail = sample();
    const f2 = trail.items.find((item) => item.label === 'F2')!;
    expect(f2.checks).toEqual([
      { review: 2, outcome: 'not_implemented' },
      { review: 3, outcome: 'implemented' },
    ]);
    expect(f2.revisionDecisions).toEqual(['adopt', 'adopt']);
    expect(trail.items.find((item) => item.label === 'F9')!.status).toBe('declined_at_publication');
    expect(trail.summary).toEqual(
      expect.objectContaining({
        reviews: 4,
        revisions: 3,
        items: 9,
        implemented: 8,
        declinedAtPublication: 1,
        open: 0,
        lastVerdict: 'pass',
        lastVersion: 4,
        publishedVersion: 4,
      }),
    );
  });

  test('answers no review has checked yet form a trailing revision of the next version', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.UTC(2026, 9, 29, 5, 47);
    vi.setSystemTime(start);
    const widget = createWidget(db, { agentGroupId: 'g', html: '<p>x</p>' });
    reviewWith(widget.id, {
      copyTone: { status: 'revise', justification: 'A disclaimer footer is visible.' },
      feedback: [{ dimension: 'copyTone', text: 'Delete the disclaimer footer line.' }],
    });
    vi.setSystemTime(start + 60_000);
    const patched = patchWidgetHtml(db, widget.id, '<p>y</p>');
    recordFeedbackResponses(
      db,
      widget.id,
      parseFeedbackResponses(
        [{ id: 'F1', decision: 'adopt', note: 'Footer removed.' }],
        listFeedback(db, widget.id),
        'revision',
      ),
      { source: 'revision', htmlRevision: patched.htmlRevision, stateVersion: 0 },
    );
    const trail = buildReviewTrail(db, widget.id);
    expect(trail.steps.map((step) => step.type)).toEqual(['submit', 'review', 'revision']);
    expect(trail.steps[2]).toEqual(expect.objectContaining({ version: 2, htmlChanged: true, captures: [] }));
    expect(trail.summary).toEqual(expect.objectContaining({ revisions: 1, open: 1, lastVerdict: 'revise' }));
  });
});
