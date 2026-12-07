import { describe, expect, it } from 'vitest';

import { matchRuntimeBoardRoute } from './routes.js';

describe('matchRuntimeBoardRoute', () => {
  it('matches /snapshot to the snapshot route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/snapshot')).toEqual({ kind: 'snapshot' });
  });

  it('matches /now to the now route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/now')).toEqual({ kind: 'now' });
  });

  it('matches /events to the events route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/events')).toEqual({ kind: 'events' });
  });

  it('no longer serves the retired session-review ledger', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/review-runs')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/review-runs/run%2F1')).toBeNull();
  });

  it('matches issue list and detail routes', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/issues')).toEqual({ kind: 'issues' });
    expect(matchRuntimeBoardRoute('/api/runtime-board/issues/issue-v1-abc')).toEqual({
      kind: 'issue-detail',
      issueKey: 'issue-v1-abc',
    });
  });

  it('matches /events/:id/chain with url-encoded ids', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/events/evt_abc/chain')).toEqual({
      kind: 'event-chain',
      eventId: 'evt_abc',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/events/evt%2Fwith%2Fslash/chain')).toEqual({
      kind: 'event-chain',
      eventId: 'evt/with/slash',
    });
  });

  it('matches /sessions/:id with url-encoded ids', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess-1')).toEqual({
      kind: 'session-drawer',
      sessionId: 'sess-1',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess%201')).toEqual({
      kind: 'session-drawer',
      sessionId: 'sess 1',
    });
  });

  it('matches /tasks to the task-series route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/tasks')).toEqual({ kind: 'task-series' });
  });

  it('matches /viewpoints to its route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/viewpoints')).toEqual({ kind: 'viewpoints' });
  });

  it('matches /sessions/:id/transcript', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess-1/transcript')).toEqual({
      kind: 'session-transcript',
      sessionId: 'sess-1',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess%201/transcript')).toEqual({
      kind: 'session-transcript',
      sessionId: 'sess 1',
    });
  });

  it('matches the turn-paged reading route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess%201/turns')).toEqual({
      kind: 'session-turns',
      sessionId: 'sess 1',
    });
  });

  it('matches the independently paginated human conversation route', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess-1/conversation')).toEqual({
      kind: 'session-conversation',
      sessionId: 'sess-1',
    });
  });

  it('fails closed for malformed percent escapes across every dynamic route family', () => {
    const malformed = [
      '/api/runtime-board/events/%/chain',
      '/api/runtime-board/issues/%E0%A4%A',
      '/api/runtime-board/sessions/%/conversation',
      '/api/runtime-board/sessions/%/transcript',
      '/api/runtime-board/sessions/%/logs',
      '/api/runtime-board/sessions/%/usage',
      '/api/runtime-board/sessions/%',
      '/api/runtime-board/group-configs/%',
      '/api/runtime-board/handbook/%',
      '/api/runtime-board/handbook/%/versions',
      '/api/runtime-board/handbook/%/diff',
      '/api/runtime-board/handbook/documents/system/%',
      '/api/runtime-board/handbook/documents/system/%/versions',
      '/api/runtime-board/handbook/documents/system/%/diff',
    ];
    for (const pathname of malformed) {
      expect(() => matchRuntimeBoardRoute(pathname)).not.toThrow();
      expect(matchRuntimeBoardRoute(pathname)).toBeNull();
    }
  });

  it('matches /sessions/:id/logs', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess-1/logs')).toEqual({
      kind: 'session-logs',
      sessionId: 'sess-1',
    });
  });

  it('matches /sessions/:id/usage', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess-1/usage')).toEqual({
      kind: 'session-usage',
      sessionId: 'sess-1',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess%201/usage')).toEqual({
      kind: 'session-usage',
      sessionId: 'sess 1',
    });
  });

  it('matches session attachment paths and decodes each segment', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/s1/attachments/inbox/msg-1/a%20b.png')).toEqual({
      kind: 'session-attachment',
      sessionId: 's1',
      area: 'inbox',
      messageId: 'msg-1',
      name: 'a b.png',
    });
    const real = '-1003941184946:11552:qa2_agent';
    for (const segment of [real, encodeURIComponent(real)]) {
      expect(matchRuntimeBoardRoute(`/api/runtime-board/sessions/s1/attachments/inbox/${segment}/image.jpg`)).toEqual({
        kind: 'session-attachment',
        sessionId: 's1',
        area: 'inbox',
        messageId: real,
        name: 'image.jpg',
      });
    }
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/s1/attachments/inbox/a%2Fb/x.png')).toMatchObject({
      messageId: 'a/b',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/s1/attachments/inbox/msg-1')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/s1/attachments/inbox/msg-1/a/b.png')).toBeNull();
  });

  it('matches /usage/series and /usage/summary', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/usage/series')).toEqual({ kind: 'usage-series' });
    expect(matchRuntimeBoardRoute('/api/runtime-board/usage/summary')).toEqual({ kind: 'usage-summary' });
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/s1/usage')).toEqual({
      kind: 'session-usage',
      sessionId: 's1',
    });
  });

  it('matches the handbook list and chapter routes', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook')).toEqual({ kind: 'handbook-list' });
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/overview')).toEqual({
      kind: 'handbook-chapter',
      slug: 'overview',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/overview/extra')).toBeNull();
  });

  it('matches the handbook word-diff sub-resources', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/learning/versions')).toEqual({
      kind: 'handbook-versions',
      slug: 'learning',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/learning/diff')).toEqual({
      kind: 'handbook-diff',
      slug: 'learning',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/learning/diff/extra')).toBeNull();
  });

  it('matches collection-qualified handbook document resources', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/documents/system/overview')).toEqual({
      kind: 'handbook-document',
      collection: 'system',
      slug: 'overview',
    });
    expect(
      matchRuntimeBoardRoute('/api/runtime-board/handbook/documents/learning/providers--2026-08-21-routing/versions'),
    ).toEqual({
      kind: 'handbook-document-versions',
      collection: 'learning',
      slug: 'providers--2026-08-21-routing',
    });
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/documents/operations/known-failing-tests/diff')).toEqual(
      {
        kind: 'handbook-document-diff',
        collection: 'operations',
        slug: 'known-failing-tests',
      },
    );
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/documents/unknown/overview')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/documents/system/overview/extra')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/handbook/documents/learning/a%252D%252Db')).toEqual({
      kind: 'handbook-document',
      collection: 'learning',
      slug: 'a%2D%2Db',
    });
  });

  it('returns null for unknown paths', () => {
    expect(matchRuntimeBoardRoute('/api/runtime-board')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/snapshot/extra')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/events/evt-1')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/sessions/sess/extra')).toBeNull();
    expect(matchRuntimeBoardRoute('/runtime')).toBeNull();
    expect(matchRuntimeBoardRoute('/api/runtime-board/kanban/boards')).toBeNull();
  });
});
