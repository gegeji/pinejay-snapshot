import { setupChronicleTestDb, teardownChronicleTestDb } from '../db/test-support.js';
import { type ServerResponse } from 'http';

import { describe, expect, it, vi } from 'vitest';

import { handleChronicleReadRoute } from './read-routes.js';

function fakeRes(): { res: ServerResponse; calls: { status?: number; body?: string } } {
  const calls: { status?: number; body?: string } = {};
  const res = {
    writeHead: (status: number) => {
      calls.status = status;
      return res;
    },
    end: (body?: string) => {
      calls.body = body;
      return res;
    },
  } as unknown as ServerResponse;
  return { res, calls };
}

describe('handleChronicleReadRoute', () => {
  it('dispatches the additive statement views through typed JSON ops', () => {
    for (const [path, op, filter] of [
      ['statements/11', 'view-statement', { statement_id: 11 }],
      ['occurrences/12', 'view-occurrence', { occurrence_id: 12 }],
      ['profiles/13', 'view-profile', { entity_id: 13 }],
      ['days/2026-09-01', 'view-day', { date: '2026-09-01' }],
      ['statement-fragments/14', 'view-fragment', { fragment_id: 14 }],
      ['legacy-events/975', 'resolve-legacy-event', { legacy_event_id: 975 }],
    ] as const) {
      const reader = vi.fn().mockReturnValue({ ok: true, payload: { view: op }, durationMs: 1 });
      const { res, calls } = fakeRes();
      expect(handleChronicleReadRoute(`/api/chronicle/${path}`, new URLSearchParams(), res, reader)).toBe(true);
      expect(reader).toHaveBeenCalledWith({ op, argv: [JSON.stringify(filter)] });
      expect(calls.status).toBe(200);
    }
  });

  it('converts statement pagination and exact boolean literals to JSON values', () => {
    const reader = vi.fn().mockReturnValue({ ok: true, payload: { view: 'statements', total: 2 }, durationMs: 1 });
    const { res, calls } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/statements',
      new URLSearchParams('kind=view&entity_id=12&limit=10&offset=0&retracted=false&q=abc'),
      res,
      reader,
    );
    expect(reader).toHaveBeenCalledWith({
      op: 'list-statements',
      argv: [
        JSON.stringify({
          kind: 'view',
          entity_id: 12,
          limit: 10,
          offset: 0,
          retracted: false,
          q: 'abc',
        }),
      ],
    });
    expect(JSON.parse(calls.body ?? '').payload.total).toBe(2);
    const { res: res2 } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/statements', new URLSearchParams('include_retracted=true'), res2, reader);
    expect(reader).toHaveBeenLastCalledWith({ op: 'list-statements', argv: ['{"include_retracted":true}'] });
  });

  it('rejects ambiguous booleans and malformed numeric inputs before invoking the reader', () => {
    for (const query of [
      'retracted=0',
      'retracted=',
      'retracted=TRUE',
      'include_retracted="false"',
      'limit=1.5',
      'entity_id=abc',
      'offset=-1',
      'holder_id=9007199254740992',
    ]) {
      const reader = vi.fn();
      const { res, calls } = fakeRes();
      handleChronicleReadRoute('/api/chronicle/statements', new URLSearchParams(query), res, reader);
      expect(calls.status).toBe(400);
      expect(reader).not.toHaveBeenCalled();
    }
    for (const path of [
      'statements/abc',
      'profiles/abc',
      'occurrences/0',
      'statement-fragments/9007199254740992',
      'legacy-events/-1',
    ]) {
      const reader = vi.fn();
      const { res, calls } = fakeRes();
      handleChronicleReadRoute(`/api/chronicle/${path}`, new URLSearchParams(), res, reader);
      expect(calls.status).toBe(400);
      expect(reader).not.toHaveBeenCalled();
    }
  });

  it('forwards as_of only to profile and occurrence views', () => {
    const reader = vi.fn().mockReturnValue({ ok: true, payload: {}, durationMs: 1 });
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/profiles/12', new URLSearchParams('as_of=2026-09-01'), res, reader);
    expect(reader).toHaveBeenCalledWith({ op: 'view-profile', argv: ['{"entity_id":12,"as_of":"2026-09-01"}'] });
    handleChronicleReadRoute(
      '/api/chronicle/occurrences/12',
      new URLSearchParams('as_of=2026-09-01&from=2025'),
      res,
      reader,
    );
    expect(reader).toHaveBeenCalledWith({ op: 'view-occurrence', argv: ['{"occurrence_id":12,"as_of":"2026-09-01"}'] });
  });

  it('removes the retired stats endpoint', () => {
    const reader = vi.fn().mockReturnValue({ ok: true, payload: { sections: [] }, durationMs: 1 });
    const { res, calls } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/stats', new URLSearchParams(''), res, reader);
    expect(reader).not.toHaveBeenCalled();
    expect(calls.status).toBe(404);
  });

  it('maps CHRONICLE_INVALID_INPUT to 400', () => {
    const reader = vi.fn().mockReturnValue({ ok: false, error: 'bad', code: 'CHRONICLE_INVALID_INPUT' });
    const { res, calls } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/entities', new URLSearchParams(''), res, reader);
    expect(calls.status).toBe(400);
  });

  it('404s unknown /api/chronicle/* paths without calling the reader', () => {
    const reader = vi.fn();
    const { res, calls } = fakeRes();
    const handled = handleChronicleReadRoute('/api/chronicle/nope', new URLSearchParams(''), res, reader);
    expect(handled).toBe(true);
    expect(calls.status).toBe(404);
    expect(reader).not.toHaveBeenCalled();
  });

  it('returns false for non-chronicle paths', () => {
    const { res } = fakeRes();
    expect(handleChronicleReadRoute('/runtime/', new URLSearchParams(''), res, vi.fn())).toBe(false);
  });

  const okReader = () => vi.fn().mockReturnValue({ ok: true, payload: { columns: [], rows: [] }, durationMs: 1 });

  it('forwards audit stream offsets', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/audit', new URLSearchParams('limit=50&offset=150'), res, reader);
    expect(reader).toHaveBeenLastCalledWith({ op: 'audit-recent', argv: ['--limit', '50', '--offset', '150'] });
  });

  it('answers 400 for a malformed percent-escape instead of throwing URIError', () => {
    for (const bad of ['%E0%A4%A', '%GG', '%']) {
      const reader = vi.fn();
      const { res, calls } = fakeRes();
      expect(() =>
        handleChronicleReadRoute(`/api/chronicle/checks/issues/${bad}`, new URLSearchParams(''), res, reader),
      ).not.toThrow();
      expect(calls.status).toBe(400);
      expect(reader).not.toHaveBeenCalled();
    }
  });

  it('routes /clarification-list with segment, category, page and one record', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-list',
      new URLSearchParams('segment=handled&category=other&label=称呼&limit=100&offset=3&entity_id=12&q=+老师+'),
      res,
      reader,
    );
    expect(reader).toHaveBeenLastCalledWith({
      op: 'clarification-list',
      argv: ['handled', 'other', '100', '3', 'entity:12', '老师', '称呼'],
    });
    handleChronicleReadRoute('/api/chronicle/clarification-list', new URLSearchParams(), res, reader);
    expect(reader).toHaveBeenLastCalledWith({ op: 'clarification-list', argv: ['decide', '', '', '', '', '', ''] });
    reader.mockClear();
    const bad = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-list',
      new URLSearchParams('entity_id=1&fragment_id=2'),
      bad.res,
      reader,
    );
    expect(bad.calls.status).toBe(400);
    handleChronicleReadRoute('/api/chronicle/clarification-list', new URLSearchParams('limit=x'), bad.res, reader);
    expect(bad.calls.status).toBe(400);
    expect(reader).not.toHaveBeenCalled();
  });

  it('routes /clarification-requests with status and limit', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=closed&limit=30'),
      res,
      reader,
    );
    expect(reader).toHaveBeenCalledWith({ op: 'clarification-requests-panel', argv: ['closed', '30', '0'] });
  });

  it('answers clarification requests with typed records beside the table rows', () => {
    const rows = [
      {
        id: 5,
        status: 'open',
        related_entity_ids: '[2]',
        related_entities: '[{"id":2,"label":"实体 #2","name":null}]',
      },
    ];
    const reader = vi.fn().mockReturnValue({ ok: true, payload: { columns: ['id'], rows }, durationMs: 1 });
    const { res, calls } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/clarification-requests', new URLSearchParams(), res, reader);
    const body = JSON.parse(calls.body!);
    expect(calls.status).toBe(200);
    expect(body.payload.rows).toEqual(rows);
    expect(body.payload.requests[0]).toMatchObject({
      id: 5,
      relatedEntityIds: [2],
      relatedEntities: [{ id: 2, name: null }],
    });
  });

  it('forwards one record filter for clarification requests', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=active&fragment_id=40'),
      res,
      reader,
    );
    expect(reader).toHaveBeenCalledWith({
      op: 'clarification-requests-panel',
      argv: ['active', '200', '0', '', 'fragment:40'],
    });
  });

  it('forwards with_total for clarification requests after the optional id and record', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=active&limit=1&with_total=1'),
      res,
      reader,
    );
    expect(reader).toHaveBeenLastCalledWith({
      op: 'clarification-requests-panel',
      argv: ['active', '1', '0', '', '', '1'],
    });
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=active&entity_id=3&with_total=1'),
      res,
      reader,
    );
    expect(reader).toHaveBeenLastCalledWith({
      op: 'clarification-requests-panel',
      argv: ['active', '200', '0', '', 'entity:3', '1'],
    });
  });

  it('forwards the keyword, request type and risk for clarification requests after the with_total slot', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=active&q=%20Alice%20&request_type=date_conflict&risk=high'),
      res,
      reader,
    );
    expect(reader).toHaveBeenLastCalledWith({
      op: 'clarification-requests-panel',
      argv: ['active', '200', '0', '', '', '', 'Alice', 'date_conflict', 'high'],
    });
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=all&limit=1&with_total=1&event_id=4&risk=low'),
      res,
      reader,
    );
    expect(reader).toHaveBeenLastCalledWith({
      op: 'clarification-requests-panel',
      argv: ['all', '1', '0', '', 'event:4', '1', '', '', 'low'],
    });
  });

  it.each([
    ['/api/chronicle/clarification-requests', 'status=active&entity_id=0'],
    ['/api/chronicle/clarification-requests', 'event_id=00'],
    ['/api/chronicle/clarification-requests', 'fragment_id=-3'],
    ['/api/chronicle/statements', 'entity_id=0'],
    ['/api/chronicle/statements', 'holder_id=0'],
    ['/api/chronicle/profiles/0', ''],
    ['/api/chronicle/checks/issues/0', ''],
  ])('answers 400 CHRONICLE_INVALID_INPUT for a non-positive id: %s?%s', (path, query) => {
    const reader = vi.fn();
    const { res, calls } = fakeRes();
    handleChronicleReadRoute(path, new URLSearchParams(query), res, reader);
    expect(calls.status).toBe(400);
    expect(JSON.parse(calls.body!)).toMatchObject({ ok: false, code: 'CHRONICLE_INVALID_INPUT' });
    expect(reader).not.toHaveBeenCalled();
  });

  it('still accepts offset=0 on statements', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/statements', new URLSearchParams('entity_id=4&offset=0'), res, reader);
    expect(reader).toHaveBeenCalledWith({ op: 'list-statements', argv: ['{"entity_id":4,"offset":0}'] });
  });

  it('forwards clarification pagination offset', () => {
    const reader = vi.fn().mockReturnValue({ ok: true, payload: { columns: [], rows: [] } });
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/clarification-requests',
      new URLSearchParams('status=all&limit=50&offset=100'),
      res,
      reader,
    );
    expect(reader).toHaveBeenCalledWith({ op: 'clarification-requests-panel', argv: ['all', '50', '100'] });
  });

  it('routes /entities with filters to list-entities', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/entities', new URLSearchParams('type=person&q=al&limit=20'), res, reader);
    expect(reader).toHaveBeenCalledWith({
      op: 'list-entities',
      argv: ['--type', 'person', '--q', 'al', '--limit', '20'],
    });
  });

  it('routes /fragments with source-type to list-fragments', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/fragments', new URLSearchParams('source-type=self'), res, reader);
    expect(reader).toHaveBeenCalledWith({ op: 'list-fragments', argv: ['--source-type', 'self'] });
  });

  it('routes the statement timeline to the typed view without using the legacy timeline', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute(
      '/api/chronicle/statement-timeline',
      new URLSearchParams('from=2025&to=2026&entity_id=5&as_of=2026-09-01'),
      res,
      reader,
    );
    expect(reader).toHaveBeenCalledWith({
      op: 'view-timeline',
      argv: [JSON.stringify({ from: '2025', to: '2026', entity_id: '5', as_of: '2026-09-01' })],
    });
  });

  it.each([
    '/api/chronicle/places',
    '/api/chronicle/on-this-day',
    '/api/chronicle/events',
    '/api/chronicle/events/12',
    '/api/chronicle/entities/5',
    '/api/chronicle/fragments/9',
    '/api/chronicle/observations',
    '/api/chronicle/timeline',
    '/api/chronicle/relation-audit',
  ])('no longer serves the retired %s page read', (path) => {
    const reader = okReader();
    const { res, calls } = fakeRes();
    handleChronicleReadRoute(path, new URLSearchParams(''), res, reader);
    expect(reader).not.toHaveBeenCalled();
    expect(calls.status).toBe(404);
  });

  it('routes /search?q= to search and 400s a missing q', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/search', new URLSearchParams('q=penang'), res, reader);
    expect(reader).toHaveBeenCalledWith({ op: 'search', argv: ['penang'] });

    const reader2 = vi.fn();
    const { res: res2, calls } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/search', new URLSearchParams(''), res2, reader2);
    expect(calls.status).toBe(400);
    expect(reader2).not.toHaveBeenCalled();
  });

  it('routes /audit to audit-recent and /audit?today= to audit-today', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/audit', new URLSearchParams('limit=10'), res, reader);
    handleChronicleReadRoute('/api/chronicle/audit', new URLSearchParams('today=1&actor=编纂官'), res, reader);
    expect(reader).toHaveBeenNthCalledWith(1, { op: 'audit-recent', argv: ['--limit', '10'] });
    expect(reader).toHaveBeenNthCalledWith(2, { op: 'audit-today', argv: ['编纂官'] });
  });

  it('routes /audit/:table/:rowId to audit-history', () => {
    const reader = okReader();
    const { res } = fakeRes();
    handleChronicleReadRoute('/api/chronicle/audit/events/12', new URLSearchParams(''), res, reader);
    expect(reader).toHaveBeenCalledWith({ op: 'audit-history', argv: ['events', '12'] });
  });
});

it.each([
  ['CHRONICLE_INVALID_INPUT', 400, 'chronicle_invalid_input'],
  ['CHRONICLE_NOT_FOUND', 404, 'chronicle_not_found'],
  ['UNKNOWN_OP', 400, 'chronicle_unknown_op'],
  ['CHRONICLE_WRITE_TIMEOUT', 500, 'chronicle_read_timeout'],
  ['CHRONICLE_WRITE_NONZERO_EXIT', 500, 'chronicle_read_failed'],
  ['CHRONICLE_WRITE_SPAWN_FAILED', 500, 'chronicle_read_failed'],
  ['CHRONICLE_INTERNAL_ERROR', 500, 'chronicle_read_failed'],
] as const)('keeps %s and its HTTP status while attaching a stable explanation', (code, status, errorCode) => {
  const { res, calls } = fakeRes();
  handleChronicleReadRoute('/api/chronicle/statements', new URLSearchParams(), res, () => ({
    ok: false,
    code,
    error: 'raw diagnostic',
  }));
  expect(calls.status).toBe(status);
  expect(JSON.parse(calls.body!)).toMatchObject({
    ok: false,
    code,
    error: 'raw diagnostic',
    errorCode,
    errorMessage: { params: {} },
  });
});

describe('entity page reads', () => {
  const okReader = () => vi.fn().mockReturnValue({ ok: true, payload: { sections: [] }, durationMs: 1 });
  const call = (reader: ReturnType<typeof okReader>, path: string, query = ''): number | undefined => {
    const { res, calls } = fakeRes();
    handleChronicleReadRoute(`/api/chronicle/${path}`, new URLSearchParams(query), res, reader);
    return calls.status;
  };

  it('turns the new parameters into the typed ops and their arguments', () => {
    const reader = okReader();
    call(reader, 'profiles/13', 'as_of=2026-09-01&limit=50');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'view-profile',
      argv: [JSON.stringify({ entity_id: 13, as_of: '2026-09-01', limit: 50 })],
    });
    call(reader, 'profiles/13', 'lang=en');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'view-profile',
      argv: [JSON.stringify({ entity_id: 13, lang: 'en' })],
    });
    call(reader, 'profiles/13/sections/fact', 'as_of=2026-09-01&limit=30&offset=60');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'view-profile-section',
      argv: [JSON.stringify({ entity_id: 13, section: 'fact', as_of: '2026-09-01', limit: 30, offset: 60 })],
    });
    call(reader, 'profiles/13/sections/occurrences');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'view-profile-section',
      argv: [JSON.stringify({ entity_id: 13, section: 'occurrences' })],
    });
    call(reader, 'checks/entities/13', 'limit=30&offset=30');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'check-entity',
      argv: ['13', '--limit', '30', '--offset', '30'],
    });
    call(reader, 'checks/finding-board', 'state=fixed&entity_id=13&limit=30');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'check-finding-board',
      argv: ['--state', 'fixed', '--limit', '30', '--entity-id', '13'],
    });
    call(reader, 'entities', 'type=person&q=a&limit=30&offset=30&with_counts=1');
    expect(reader).toHaveBeenLastCalledWith({
      op: 'list-entities',
      argv: ['--type', 'person', '--q', 'a', '--limit', '30', '--offset', '30', '--with-counts', '1'],
    });
    call(reader, 'entities', 'with_checks=1');
    expect(reader).toHaveBeenLastCalledWith({ op: 'list-entities', argv: ['--with-checks', '1'] });
    call(reader, 'entities', 'include_occurrences=1');
    expect(reader).toHaveBeenLastCalledWith({ op: 'list-entities', argv: ['--include-occurrences', '1'] });
  });

  it('leaves the old routes and their arguments as they were', () => {
    const reader = okReader();
    call(reader, 'profiles/13');
    expect(reader).toHaveBeenLastCalledWith({ op: 'view-profile', argv: ['{"entity_id":13}'] });
    call(reader, 'checks/entities/13');
    expect(reader).toHaveBeenLastCalledWith({ op: 'check-entity', argv: ['13'] });
    call(reader, 'entities', 'limit=51&offset=0');
    expect(reader).toHaveBeenLastCalledWith({ op: 'list-entities', argv: ['--limit', '51', '--offset', '0'] });
    call(reader, 'entities', 'q=a&limit=20');
    expect(reader).toHaveBeenLastCalledWith({ op: 'list-entities', argv: ['--q', 'a', '--limit', '20'] });
  });

  it('answers 400 before the reader for malformed ids and page numbers', () => {
    for (const [path, query] of [
      ['profiles/13', 'limit=abc'],
      ['profiles/13/sections/fact', 'limit=1.5'],
      ['profiles/13/sections/fact', 'offset=-1'],
      ['profiles/x/sections/fact', ''],
      ['checks/finding-board', 'entity_id=abc'],
      ['checks/finding-board', 'entity_id=0'],
      ['checks/entities/x', ''],
    ] as const) {
      const reader = okReader();
      expect(call(reader, path, query)).toBe(400);
      expect(reader).not.toHaveBeenCalled();
    }
  });
});

it('serves the entity page reads from a real chronicle and refuses what the ops refuse', () => {
  const db = setupChronicleTestDb('entity-page-routes-');
  try {
    const get = (path: string, query = '') => {
      const { res, calls } = fakeRes();
      handleChronicleReadRoute(`/api/chronicle/${path}`, new URLSearchParams(query), res);
      return { status: calls.status, body: JSON.parse(calls.body!) };
    };
    expect(get('profiles/1/sections/fact', 'limit=5')).toMatchObject({
      status: 200,
      body: { ok: true, payload: { view: 'profile-section', entity_id: 1, section: 'fact', limit: 5, offset: 0 } },
    });
    expect(get('profiles/1')).toMatchObject({
      status: 200,
      body: { payload: { counts: { fact: expect.any(Number) } } },
    });
    expect(get('profiles/1/sections/gossip').status).toBe(400);
    expect(get('profiles/1/sections/fact', 'limit=500').status).toBe(400);
    expect(get('profiles/1/sections/fact', 'as_of=2026-02-31').status).toBe(400);
    expect(get('profiles/1', 'as_of=2026-02-31').status).toBe(400);
    expect(get('profiles/999999/sections/fact').status).toBe(404);
    expect(get('checks/entities/1', 'limit=500').status).toBe(400);
    expect(get('checks/entities/1', 'limit=30')).toMatchObject({
      status: 200,
      body: { payload: { sections: [{ heading: 'Counts' }, { heading: 'Findings' }, { heading: 'Findings page' }] } },
    });
    expect(get('clarification-requests', 'status=active&limit=1&with_total=1')).toMatchObject({
      status: 200,
      body: {
        payload: { sections: [{ heading: 'Clarification requests' }, { heading: 'Clarification requests page' }] },
      },
    });
    expect(get('clarification-requests', 'with_total=yes').status).toBe(400);
    expect(get('entities', 'with_counts=1')).toMatchObject({
      status: 200,
      body: {
        payload: { sections: [{ heading: 'Entities' }, { heading: 'Entity page' }, { heading: 'Entity types' }] },
      },
    });
    expect(get('entities', 'limit=5')).toMatchObject({
      status: 200,
      body: { payload: { columns: expect.any(Array) } },
    });
  } finally {
    teardownChronicleTestDb(db.testDir);
  }
}, 60_000);
