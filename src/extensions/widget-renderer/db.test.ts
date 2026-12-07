import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import {
  createWidget,
  patchWidgetHtml,
  publishWidget,
  getLatestWidgetPublication,
  getPublicationPngRecord,
  recordPublicationPng,
  writeScreenshotCapture,
  writeVisualReview,
  getCurrentVisualReview,
  getWidget,
  listWidgets,
  countWidgets,
  InvalidWidgetCursorError,
  reapStaleStreamingWidgets,
  softDeleteWidget,
  generateWidgetId,
  getCurrentMarkerVerification,
  getCurrentMapReviewViews,
  putWidgetState,
  writeMarkerVerification,
  writeRouteVerification,
  WidgetReviewStaleError,
} from './db.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

let db: BetterSqlite3.Database;
beforeEach(() => {
  db = new BetterSqlite3(migratedCentralDbImage());
});

const passing = { status: 'pass' as const, justification: 'clear and accurate enough' };

test('dark review captures cannot replace the light map detail evidence', () => {
  const widget = createWidget(db, { agentGroupId: 'g', html: '<p>Map</p>' });
  const metadata = { mapContentSha256: 'routes', theme: 'light' as const };
  writeScreenshotCapture(db, widget.id, 1, 0, 'same-map-pixels', {
    ...metadata,
    reviewKind: 'map-overview',
    mapCamera: { zoom: 6 },
  });
  const lightDetail = writeScreenshotCapture(db, widget.id, 1, 0, 'same-map-pixels', {
    ...metadata,
    reviewKind: 'map-detail',
    mapCamera: { zoom: 8 },
  });
  writeScreenshotCapture(db, widget.id, 1, 0, 'same-camera-dark-pixels', {
    ...metadata,
    theme: 'dark',
    reviewKind: 'map-detail',
    mapCamera: { zoom: 8 },
  });
  const views = getCurrentMapReviewViews(db, widget.id, 'routes');
  expect(views.detail?.id).toBe(lightDetail.id);
  expect(views.overview?.pngSha256).toBe(views.detail?.pngSha256);
});
function passReview(id: string, sha = 'reviewed-sha') {
  const w = getWidget(db, id)!;
  const version = (db.prepare('SELECT state_version FROM widgets WHERE id=?').get(id) as any).state_version;
  const capture = writeScreenshotCapture(db, id, w.htmlRevision, version, sha);
  return writeVisualReview(db, id, capture.id, {
    design: passing,
    informationAccuracy: passing,
    aesthetics: passing,
    kindClassification: { observedKind: 'chart', matchesDeclaredKind: true, justification: 'a chart as declared' },
    styleCompliance: { ...passing, almaLikeComposition: false },
    copyTone: passing,
  });
}

describe('generateWidgetId', () => {
  test('returns widget_<32 hex>', () => {
    const id = generateWidgetId();
    expect(id).toMatch(/^widget_[0-9a-f]{32}$/);
  });
  test('returns unique ids on repeated calls', () => {
    const a = generateWidgetId();
    const b = generateWidgetId();
    expect(a).not.toBe(b);
  });
});

describe('createWidget', () => {
  test('inserts a row, returns row metadata', () => {
    const w = createWidget(db, {
      agentGroupId: 'chronicle_agent',
      sessionId: 'sess_abc',
      title: 'Hi',
      html: '<h1>start</h1>',
    });
    expect(w.id).toMatch(/^widget_/);
    expect(w.status).toBe('draft');
    expect(w.createdAt).toBeGreaterThan(0);
    const row = db.prepare('SELECT * FROM widgets WHERE id=?').get(w.id) as any;
    expect(row.html).toBe('<h1>start</h1>');
    expect(row.title).toBe('Hi');
  });
  test('html defaults to empty string when omitted', () => {
    const w = createWidget(db, { agentGroupId: 'g' });
    const row = db.prepare('SELECT html FROM widgets WHERE id=?').get(w.id) as any;
    expect(row.html).toBe('');
  });
});

describe('patchWidgetHtml', () => {
  test('updates html when streaming', () => {
    const w = createWidget(db, { agentGroupId: 'g' });
    patchWidgetHtml(db, w.id, '<p>new</p>');
    const got = getWidget(db, w.id);
    expect(got?.html).toBe('<p>new</p>');
    expect(got?.status).toBe('draft');
    expect(got?.htmlRevision).toBe(2);
  });
  test('same HTML is not a new revision', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<p>same</p>' });
    patchWidgetHtml(db, w.id, '<p>same</p>');
    expect(getWidget(db, w.id)?.htmlRevision).toBe(1);
  });
  test('throws on a published widget', () => {
    const w = createWidget(db, { agentGroupId: 'g' });
    publishWidget(db, w.id);
    expect(() => patchWidgetHtml(db, w.id, '<p>x</p>')).toThrow(/published/);
  });
});

describe('publishWidget', () => {
  test('records one publication with the certified revision, snapshots, digest and review id', () => {
    const w = createWidget(db, { agentGroupId: 'g', sessionId: 'sess', html: '<p>v1</p>', initialState: { a: 1 } });
    const review = passReview(w.id, 'sha-reviewed');
    const published = publishWidget(db, w.id);
    expect(published.created).toBe(true);
    expect(published.widget.status).toBe('published');
    expect(published.publication).toMatchObject({
      widgetId: w.id,
      htmlRevision: 1,
      stateVersion: 1,
      htmlSnapshot: '<p>v1</p>',
      stateSnapshot: { a: 1 },
      pngSha256: 'sha-reviewed',
      reviewId: review.id,
      sessionId: 'sess',
      backfilled: false,
    });
    expect(published.publication.id).toMatch(/^pub_[0-9a-f]{32}$/);
    expect(published.publication.attachmentMessageId).toBe(`msg-${published.publication.id}`);
  });

  test('a repeated publish returns the same publication, also after a later state change', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<p>x</p>', initialState: { view: 'a' } });
    passReview(w.id);
    const first = publishWidget(db, w.id);
    const again = publishWidget(db, w.id);
    expect(again.created).toBe(false);
    expect(again.publication).toEqual(first.publication);
    putWidgetState(db, w.id, { view: 'b' });
    const afterState = publishWidget(db, w.id);
    expect(afterState.publication).toEqual(first.publication);
    expect(afterState.publication.stateSnapshot).toEqual({ view: 'a' });
    const count = db.prepare('SELECT COUNT(*) AS n FROM widget_publications WHERE widget_id=?').get(w.id) as any;
    expect(count.n).toBe(1);
  });

  test('a final HTML becomes a new revision before the snapshot; no review leaves the review fields empty', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<p>draft</p>' });
    const { publication } = publishWidget(db, w.id, { html: '<p>final</p>' });
    expect(getWidget(db, w.id)?.html).toBe('<p>final</p>');
    expect(publication).toMatchObject({
      htmlRevision: 2,
      htmlSnapshot: '<p>final</p>',
      reviewId: null,
      pngSha256: null,
    });
  });

  test('a deleted widget cannot be published', () => {
    const w = createWidget(db, { agentGroupId: 'g' });
    softDeleteWidget(db, w.id);
    expect(() => publishWidget(db, w.id)).toThrow(/deleted/);
  });
});

describe('writeVisualReview copy tone', () => {
  test('a copy-tone revise makes the whole review revise and is read back', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<p>教学假设，非实测</p>' });
    const version = (db.prepare('SELECT state_version FROM widgets WHERE id=?').get(w.id) as any).state_version;
    const capture = writeScreenshotCapture(db, w.id, w.htmlRevision, version, 'sha');
    const copyTone = { status: 'revise' as const, justification: 'The footer reads 教学假设，非实测.' };
    const receipt = writeVisualReview(db, w.id, capture.id, {
      design: passing,
      informationAccuracy: passing,
      aesthetics: passing,
      kindClassification: { observedKind: 'chart', matchesDeclaredKind: true, justification: 'a chart as declared' },
      styleCompliance: { ...passing, almaLikeComposition: false },
      copyTone,
      revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
    });
    expect(receipt.status).toBe('revise');
    expect(getCurrentVisualReview(db, w.id)?.copyTone).toEqual(copyTone);
  });

  test('a review recorded before copy tone reads back without a copy verdict and links no publication', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<p>v1</p>' });
    passReview(w.id);
    db.prepare('UPDATE widget_visual_reviews SET copy_status=NULL, copy_justification=NULL WHERE widget_id=?').run(
      w.id,
    );
    const review = getCurrentVisualReview(db, w.id);
    expect(review?.status).toBe('pass');
    expect(review?.copyTone).toBeNull();
    expect(publishWidget(db, w.id).publication.reviewId).toBeNull();
  });
});

describe('getWidget', () => {
  test('returns null for unknown id', () => {
    expect(getWidget(db, 'widget_unknown')).toBeNull();
  });
});

describe('listWidgets', () => {
  test('filters by agent group + sorts by created_at desc', () => {
    createWidget(db, { agentGroupId: 'A', title: 'a1' });
    createWidget(db, { agentGroupId: 'B', title: 'b1' });
    createWidget(db, { agentGroupId: 'A', title: 'a2' });
    const list = listWidgets(db, { agentGroupId: 'A', limit: 10 });
    expect(list.widgets.length).toBe(2);
    expect(list.widgets[0].title).toBe('a2');
    expect(list.widgets[1].title).toBe('a1');
  });
});

describe('listWidgets paging', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function walk(limit: number): string[] {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const page = listWidgets(db, { limit, cursor });
      seen.push(...page.widgets.map((w) => w.title ?? ''));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return seen;
  }

  test('rows sharing one millisecond are not lost across a page boundary', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_780_000_000_000);
    for (let i = 0; i < 7; i++) createWidget(db, { agentGroupId: 'A', title: `w${i}` });
    expect(walk(3)).toEqual(['w6', 'w5', 'w4', 'w3', 'w2', 'w1', 'w0']);
  });

  test('paging continues across millisecond changes and tied rows together', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 9; i++) {
      vi.setSystemTime(1_780_000_000_000 + Math.floor(i / 3));
      createWidget(db, { agentGroupId: 'A', title: `w${i}` });
    }
    expect(walk(2)).toEqual(['w8', 'w7', 'w6', 'w5', 'w4', 'w3', 'w2', 'w1', 'w0']);
  });

  test('the cursor is an opaque string and a malformed one is rejected', () => {
    createWidget(db, { agentGroupId: 'A', title: 'a' });
    createWidget(db, { agentGroupId: 'A', title: 'b' });
    const page = listWidgets(db, { limit: 1 });
    expect(typeof page.nextCursor).toBe('string');
    expect(() => listWidgets(db, { cursor: 'not-a-cursor' })).toThrow(InvalidWidgetCursorError);
  });
});

describe('countWidgets', () => {
  test('counts per agent group over live rows of one origin, independent of paging', () => {
    createWidget(db, { agentGroupId: 'A', title: 'a1' });
    createWidget(db, { agentGroupId: 'A', title: 'a2' });
    const gone = createWidget(db, { agentGroupId: 'B', title: 'b1' });
    createWidget(db, { agentGroupId: 'B', title: 'b2' });
    softDeleteWidget(db, gone.id);
    db.prepare("UPDATE widgets SET origin='host:nmem' WHERE title='a2'").run();
    expect(countWidgets(db, 'agent')).toEqual({ total: 2, byAgentGroup: { A: 1, B: 1 }, names: {} });
    expect(countWidgets(db, 'host')).toEqual({ total: 1, byAgentGroup: { A: 1 }, names: {} });
  });

  test('carries agent display names and leaves out groups without one', () => {
    db.prepare(
      "INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('A', '美妆课', 'a', '2026-01-01')",
    ).run();
    createWidget(db, { agentGroupId: 'A', title: 'a1' });
    createWidget(db, { agentGroupId: 'B', title: 'b1' });
    expect(countWidgets(db, 'agent')).toEqual({
      total: 2,
      byAgentGroup: { A: 1, B: 1 },
      names: { A: '美妆课' },
    });
  });
});

describe('softDeleteWidget', () => {
  test('sets tombstone + clears html, snapshots and PNG record, keeps id, metadata and publication', () => {
    const w = createWidget(db, { agentGroupId: 'g', title: 'T', html: '<h1>x</h1>', initialState: { a: 1 } });
    const { publication } = publishWidget(db, w.id);
    recordPublicationPng(db, publication.id, 'sha-a');
    const res = softDeleteWidget(db, w.id);
    expect(res).toEqual({ found: true, alreadyDeleted: false, title: 'T' });
    const got = getWidget(db, w.id)!;
    expect(got.status).toBe('deleted');
    expect(got.deletedAt).toBeGreaterThan(0);
    expect(got.html).toBe('');
    expect(got.title).toBe('T');
    const kept = getLatestWidgetPublication(db, w.id)!;
    expect(kept).toMatchObject({ id: publication.id, htmlSnapshot: '', stateSnapshot: null });
    expect(getPublicationPngRecord(db, publication.id)).toBeNull();
  });

  test('a tombstone never gets a cache record back (render finishing after delete)', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<h1>x</h1>' });
    const { publication } = publishWidget(db, w.id);
    softDeleteWidget(db, w.id);
    expect(recordPublicationPng(db, publication.id, 'sha-late')).toBe(false);
    const row = db.prepare('SELECT rendered_png_sha256 FROM widget_publications WHERE id=?').get(publication.id);
    expect(row).toEqual({ rendered_png_sha256: null });
  });

  test('idempotent — deleting a tombstone reports alreadyDeleted', () => {
    const w = createWidget(db, { agentGroupId: 'g', title: 'T' });
    softDeleteWidget(db, w.id);
    const res = softDeleteWidget(db, w.id);
    expect(res).toEqual({ found: true, alreadyDeleted: true, title: 'T' });
  });

  test('unknown id → found=false', () => {
    expect(softDeleteWidget(db, 'widget_nope')).toEqual({ found: false, alreadyDeleted: false, title: null });
  });

  test('listWidgets excludes deleted widgets', () => {
    const a = createWidget(db, { agentGroupId: 'g', title: 'keep' });
    const b = createWidget(db, { agentGroupId: 'g', title: 'drop' });
    softDeleteWidget(db, b.id);
    const list = listWidgets(db, { limit: 10 });
    expect(list.widgets.map((w) => w.id)).toEqual([a.id]);
  });
});

describe('reapStaleStreamingWidgets', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const backdate = (id: string, ageMs: number) =>
    db
      .prepare('UPDATE widgets SET created_at=?, html_updated_at=? WHERE id=?')
      .run(Date.now() - ageMs, Date.now() - ageMs, id);

  test('tombstones only drafts past the TTL', () => {
    const staleStreaming = createWidget(db, { agentGroupId: 'g', title: 'stale', html: '<p>x</p>' });
    backdate(staleStreaming.id, 2 * DAY_MS);
    const freshStreaming = createWidget(db, { agentGroupId: 'g', title: 'fresh' });
    const staleFinalized = createWidget(db, { agentGroupId: 'g', title: 'done' });
    publishWidget(db, staleFinalized.id);
    backdate(staleFinalized.id, 2 * DAY_MS);

    const { reapedIds } = reapStaleStreamingWidgets(db, DAY_MS);
    expect(reapedIds).toEqual([staleStreaming.id]);

    const reaped = getWidget(db, staleStreaming.id)!;
    expect(reaped.deletedAt).toBeGreaterThan(0);
    expect(reaped.status).toBe('deleted');
    expect(reaped.html).toBe('');
    expect(reaped.title).toBe('stale');
    expect(getWidget(db, freshStreaming.id)!.status).toBe('draft');
    expect(getWidget(db, staleFinalized.id)!.deletedAt).toBeNull();
  });

  test('already-deleted rows are untouched; reaped rows leave listings', () => {
    const tombstone = createWidget(db, { agentGroupId: 'g' });
    softDeleteWidget(db, tombstone.id);
    const deletedAt = getWidget(db, tombstone.id)!.deletedAt;
    backdate(tombstone.id, 2 * DAY_MS);
    const stale = createWidget(db, { agentGroupId: 'g' });
    backdate(stale.id, 2 * DAY_MS);
    const keep = createWidget(db, { agentGroupId: 'g', title: 'keep' });

    const { reapedIds } = reapStaleStreamingWidgets(db, DAY_MS);
    expect(reapedIds).toEqual([stale.id]);
    expect(getWidget(db, tombstone.id)!.deletedAt).toBe(deletedAt);
    expect(listWidgets(db, { limit: 10 }).widgets.map((w) => w.id)).toEqual([keep.id]);
  });

  test('judges a draft by its last HTML edit or state write, not by its creation', () => {
    const edited = createWidget(db, { agentGroupId: 'g', title: 'edited', html: '<p>a</p>' });
    backdate(edited.id, 3 * DAY_MS);
    patchWidgetHtml(db, edited.id, '<p>b</p>');
    expect(getWidget(db, edited.id)!.htmlUpdatedAt).toBeGreaterThan(Date.now() - 60_000);
    const stateful = createWidget(db, { agentGroupId: 'g', title: 'stateful', initialState: { step: 1 } });
    backdate(stateful.id, 3 * DAY_MS);
    db.prepare('UPDATE widgets SET last_updated_at=? WHERE id=?').run(Date.now(), stateful.id);
    const idle = createWidget(db, { agentGroupId: 'g', title: 'idle', html: '<p>c</p>' });
    backdate(idle.id, 3 * DAY_MS);

    expect(reapStaleStreamingWidgets(db, DAY_MS).reapedIds).toEqual([idle.id]);
    expect(getWidget(db, edited.id)!.status).toBe('draft');
    expect(getWidget(db, stateful.id)!.status).toBe('draft');
  });

  test('no stale rows → empty result', () => {
    createWidget(db, { agentGroupId: 'g' });
    expect(reapStaleStreamingWidgets(db, DAY_MS).reapedIds).toEqual([]);
  });
});

describe('getPublicationPngRecord + recordPublicationPng', () => {
  test('stores only the digest on the publication and survives later state changes', () => {
    const w = createWidget(db, { agentGroupId: 'g', initialState: { selected: 'a' } });
    const { publication } = publishWidget(db, w.id);
    expect(getPublicationPngRecord(db, publication.id)).toBeNull();
    expect(recordPublicationPng(db, publication.id, 'sha-1')).toBe(true);
    putWidgetState(db, w.id, { selected: 'b' });
    const got = getPublicationPngRecord(db, publication.id);
    expect(got).toMatchObject({ sha256: 'sha-1' });
    expect(got?.renderedAt).toBeGreaterThan(0);
    const columns = (db.prepare('PRAGMA table_info(widgets)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).not.toContain('png_sha256');
  });
});

describe('marker verification evidence freshness', () => {
  function identity(id: string): { htmlRevision: number; stateVersion: number } {
    const row = db.prepare('SELECT html_revision, state_version FROM widgets WHERE id=?').get(id) as {
      html_revision: number;
      state_version: number;
    };
    return { htmlRevision: row.html_revision, stateVersion: row.state_version };
  }

  test('receipt is current only for the exact HTML revision and state version', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<div/>', initialState: { places: ['a'] } });
    let at = identity(w.id);
    writeMarkerVerification(db, w.id, at.htmlRevision, at.stateVersion, 'pass', { status: 'pass' });
    expect(getCurrentMarkerVerification(db, w.id)?.status).toBe('pass');

    putWidgetState(db, w.id, { places: ['b'] });
    expect(getCurrentMarkerVerification(db, w.id)).toBeNull();

    at = identity(w.id);
    writeMarkerVerification(db, w.id, at.htmlRevision, at.stateVersion, 'pass', { status: 'pass' });
    patchWidgetHtml(db, w.id, '<div>changed</div>');
    expect(getCurrentMarkerVerification(db, w.id)).toBeNull();
  });

  test('a write for a superseded revision is rejected instead of certifying it', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<div/>', initialState: { places: ['a'] } });
    const verifiedAt = identity(w.id);

    putWidgetState(db, w.id, { places: ['b'] });

    expect(() =>
      writeMarkerVerification(db, w.id, verifiedAt.htmlRevision, verifiedAt.stateVersion, 'pass', { status: 'pass' }),
    ).toThrow(WidgetReviewStaleError);
    expect(getCurrentMarkerVerification(db, w.id)).toBeNull();
  });

  test('route receipts carry the same staleness guard', () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<div/>', initialState: { routes: ['a'] } });
    const verifiedAt = identity(w.id);
    putWidgetState(db, w.id, { routes: ['b'] });

    expect(() =>
      writeRouteVerification(db, w.id, verifiedAt.htmlRevision, verifiedAt.stateVersion, 'pass', { status: 'pass' }),
    ).toThrow(WidgetReviewStaleError);
  });
});
