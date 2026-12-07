import { chronicleReadFailure, productFailure } from '../../../shared/i18n/product-errors.js';
import type { ServerResponse } from 'http';

import type { BoardRoute } from '../../../shared/contracts/host-service.js';

import type { ChronicleApplyResult, ChronicleQueryResult } from '../db/types.js';
import { apply as chronicleRead } from '../host/chronicle-reader.js';
import { withClarificationRecords } from './clarification-records.js';

export type ChronicleReader = (input: { op: string; argv: string[] }) => ChronicleQueryResult;

export function statusForResult(result: ChronicleQueryResult | ChronicleApplyResult): number {
  if (result.ok) return 200;
  if (result.code === 'UNKNOWN_OP' || result.code === 'CHRONICLE_INVALID_INPUT') return 400;
  if (result.code === 'CHRONICLE_NOT_FOUND') return 404;
  return 500;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const failureBody = body as { ok?: boolean; code?: string; error?: string };
  const failure =
    failureBody.ok === false
      ? failureBody.error === 'q required'
        ? productFailure('chronicle_search_required', {})
        : failureBody.error === 'not-found'
          ? productFailure('chronicle_not_found', {})
          : failureBody.error === 'invalid relation id'
            ? productFailure('chronicle_invalid_input', {})
            : chronicleReadFailure(failureBody.code)
      : null;
  const payload = JSON.stringify(
    failure ? { ...failureBody, errorCode: failure.code, errorMessage: failure.message } : body,
  );
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload).toString(),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function parseId(seg: string): number | null {
  if (!/^\d+$/.test(seg)) return null;
  const n = Number(seg);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function entitiesArgv(params: URLSearchParams): string[] {
  const argv: string[] = [];
  const type = params.get('type');
  const q = params.get('q');
  const limit = params.get('limit');
  const offset = params.get('offset');
  const withCounts = params.get('with_counts');
  const withChecks = params.get('with_checks');
  if (type) argv.push('--type', type);
  if (q) argv.push('--q', q);
  if (limit) argv.push('--limit', limit);
  if (offset) argv.push('--offset', offset);
  if (withCounts) argv.push('--with-counts', withCounts);
  if (withChecks) argv.push('--with-checks', withChecks);
  const includeOccurrences = params.get('include_occurrences');
  if (includeOccurrences) argv.push('--include-occurrences', includeOccurrences);
  return argv;
}

function fragmentsArgv(params: URLSearchParams): string[] {
  const argv: string[] = [];
  const st = params.get('source-type');
  const since = params.get('since');
  const until = params.get('until');
  const q = params.get('q');
  const limit = params.get('limit');
  const offset = params.get('offset');
  if (st) argv.push('--source-type', st);
  if (since) argv.push('--since', since);
  if (until) argv.push('--until', until);
  if (q) argv.push('--q', q);
  if (limit) argv.push('--limit', limit);
  if (offset) argv.push('--offset', offset);
  return argv;
}

function auditArgv(params: URLSearchParams): { op: string; argv: string[] } {
  if (params.get('today')) {
    const actor = params.get('actor');
    return { op: 'audit-today', argv: actor ? [actor] : [] };
  }
  const limit = params.get('limit');
  const offset = params.get('offset');
  return { op: 'audit-recent', argv: [...(limit ? ['--limit', limit] : []), ...(offset ? ['--offset', offset] : [])] };
}

export function handleChronicleReadRoute(
  pathname: string,
  searchParams: URLSearchParams,
  res: ServerResponse,
  reader: ChronicleReader = chronicleRead,
): boolean {
  if (!pathname.startsWith('/api/chronicle/')) return false;
  const rest = pathname.slice('/api/chronicle/'.length).replace(/\/$/, '');
  const segs = rest.length > 0 ? rest.split('/') : [];

  const run = (op: string, argv: string[]): boolean => {
    const result = reader({ op, argv });
    sendJson(res, statusForResult(result), result);
    return true;
  };
  const badId = (): boolean => {
    sendJson(res, 400, { ok: false, code: 'CHRONICLE_INVALID_INPUT', error: 'invalid id' });
    return true;
  };
  const invalid = (error: string): boolean => {
    sendJson(res, 400, { ok: false, code: 'CHRONICLE_INVALID_INPUT', error });
    return true;
  };
  const numericParams = (filter: Record<string, unknown>, keys: string[]): string | null => {
    for (const key of keys) {
      const value = searchParams.get(key);
      if (value === null) continue;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return `${key} must be an integer`;
      filter[key] = Number(value);
    }
    return null;
  };

  if (segs.length === 1 && segs[0] === 'statements') {
    const filter: Record<string, unknown> = {};
    for (const [key, value] of searchParams) {
      if (key === 'retracted' || key === 'include_retracted') {
        if (value !== 'true' && value !== 'false') {
          sendJson(res, 400, { ok: false, code: 'CHRONICLE_INVALID_INPUT', error: `${key} must be true or false` });
          return true;
        }
        filter[key] = value === 'true';
      } else if (['entity_id', 'occurrence_id', 'holder_id'].includes(key)) {
        const id = parseId(value);
        if (id === null || !Number.isSafeInteger(id)) {
          sendJson(res, 400, {
            ok: false,
            code: 'CHRONICLE_INVALID_INPUT',
            error: `${key} must be a positive integer`,
          });
          return true;
        }
        filter[key] = id;
      } else if (key === 'limit' || key === 'offset') {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
          sendJson(res, 400, { ok: false, code: 'CHRONICLE_INVALID_INPUT', error: `${key} must be an integer` });
          return true;
        }
        filter[key] = Number(value);
      } else {
        filter[key] = value;
      }
    }
    return run('list-statements', [JSON.stringify(filter)]);
  }

  if (segs.length === 2) {
    const [head, tail] = segs;
    const statementDetails: Record<string, [string, string]> = {
      statements: ['view-statement', 'statement_id'],
      occurrences: ['view-occurrence', 'occurrence_id'],
      profiles: ['view-profile', 'entity_id'],
      'statement-fragments': ['view-fragment', 'fragment_id'],
      'legacy-events': ['resolve-legacy-event', 'legacy_event_id'],
    };
    if (head === 'days') return run('view-day', [JSON.stringify({ date: tail })]);
    if (Object.hasOwn(statementDetails, head)) {
      const id = parseId(tail);
      if (id === null || !Number.isSafeInteger(id)) return badId();
      const [op, key] = statementDetails[head];
      const filter: Record<string, unknown> = { [key]: id };
      const asOf = searchParams.get('as_of');
      if (asOf !== null && (head === 'occurrences' || head === 'profiles')) filter.as_of = asOf;
      if (head === 'profiles') {
        const lang = searchParams.get('lang');
        if (lang !== null) filter.lang = lang;
        const error = numericParams(filter, ['limit']);
        if (error) return invalid(error);
      }
      return run(op, [JSON.stringify(filter)]);
    }
  }

  if (segs.length === 4 && segs[0] === 'profiles' && segs[2] === 'sections') {
    const id = parseId(segs[1]);
    if (id === null || !Number.isSafeInteger(id)) return badId();
    const filter: Record<string, unknown> = { entity_id: id, section: segs[3] };
    const asOf = searchParams.get('as_of');
    if (asOf !== null) filter.as_of = asOf;
    const error = numericParams(filter, ['limit', 'offset']);
    if (error) return invalid(error);
    return run('view-profile-section', [JSON.stringify(filter)]);
  }

  if (segs[0] === 'checks' && segs.length >= 2) {
    const flags = (names: readonly string[]): string[] => {
      const argv: string[] = [];
      for (const name of names) {
        const v = searchParams.get(name);
        if (v) argv.push(`--${name.replace(/_/g, '-')}`, v);
      }
      return argv;
    };
    if (segs.length === 3 && segs[1] === 'entities') {
      const id = parseId(segs[2]);
      if (id === null) return badId();
      return run('check-entity', [String(id), ...flags(['limit', 'offset'])]);
    }
    if (segs.length === 2 && segs[1] === 'finding-board') {
      const entityId = searchParams.get('entity_id');
      if (entityId !== null && parseId(entityId) === null) return invalid('entity_id must be a positive integer');
      return run('check-finding-board', flags(['state', 'limit', 'offset', 'waiting_limit', 'entity_id']));
    }
    if (segs.length === 2 && segs[1] === 'home') return run('check-home', []);
    if (segs.length === 2 && segs[1] === 'autofixes') {
      const date = searchParams.get('date');
      if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return invalid('date must be YYYY-MM-DD');
      return run('check-autofixes', date ? ['--date', date] : []);
    }
    if (segs.length === 3 && segs[1] === 'issues') {
      const id = parseId(segs[2]);
      if (id === null) return badId();
      return run('check-issue', [String(id)]);
    }
  }

  if (segs.length === 3 && segs[0] === 'audit') {
    return run('audit-history', [segs[1], segs[2]]);
  }

  if (segs.length === 1) {
    switch (segs[0]) {
      case 'entities':
        return run('list-entities', entitiesArgv(searchParams));
      case 'fragments':
        return run('list-fragments', fragmentsArgv(searchParams));
      case 'statement-timeline': {
        const filter: Record<string, unknown> = {};
        for (const key of ['from', 'to', 'entity_id', 'as_of', 'limit']) {
          const value = searchParams.get(key);
          if (value !== null) filter[key] = value;
        }
        return run('view-timeline', [JSON.stringify(filter)]);
      }
      case 'search': {
        const q = searchParams.get('q');
        if (!q) {
          sendJson(res, 400, { ok: false, error: 'q required' });
          return true;
        }
        return run('search', [q]);
      }
      case 'audit': {
        const { op, argv } = auditArgv(searchParams);
        return run(op, argv);
      }
      case 'clarification-list': {
        const record = (['entity', 'event', 'fragment'] as const)
          .map((kind) => [kind, searchParams.get(`${kind}_id`)] as const)
          .filter(([, value]) => value !== null);
        if (record.length > 1 || record.some(([, value]) => parseId(value!) === null)) {
          return invalid('one positive integer record id required');
        }
        const page: Record<string, unknown> = {};
        const bad = numericParams(page, ['limit', 'offset']);
        if (bad) return invalid(bad);
        const q = (searchParams.get('q') ?? '').trim();
        const label = (searchParams.get('label') ?? '').trim();
        if (q.length > 100 || label.length > 40) return invalid('q at most 100 characters, label at most 40');
        return run('clarification-list', [
          searchParams.get('segment') || 'decide',
          searchParams.get('category') ?? '',
          page.limit === undefined ? '' : String(page.limit),
          page.offset === undefined ? '' : String(page.offset),
          record.length ? `${record[0]![0]}:${record[0]![1]}` : '',
          q,
          label,
        ]);
      }
      case 'clarification-requests': {
        const status = searchParams.get('status') || 'all';
        const limit = searchParams.get('limit');
        const offset = searchParams.get('offset');
        const record = (['entity', 'event', 'fragment'] as const)
          .map((kind) => [kind, searchParams.get(`${kind}_id`)] as const)
          .filter(([, value]) => value !== null);
        if (record.length > 1 || record.some(([, value]) => parseId(value!) === null)) {
          sendJson(res, 400, {
            ok: false,
            code: 'CHRONICLE_INVALID_INPUT',
            error: 'one positive integer record id required',
          });
          return true;
        }
        const withTotal = searchParams.get('with_total');
        const argv = [status, limit || '200', offset || '0'];
        if (record.length || withTotal) argv.push('', record.length ? `${record[0][0]}:${record[0][1]}` : '');
        if (withTotal) argv.push(withTotal);
        const keyword = (searchParams.get('q') ?? '').trim();
        const requestType = searchParams.get('request_type') ?? '';
        const risk = searchParams.get('risk') ?? '';
        if (keyword || requestType || risk) {
          while (argv.length < 6) argv.push('');
          argv.push(keyword, requestType, risk);
        }
        const result = reader({ op: 'clarification-requests-panel', argv });
        sendJson(
          res,
          statusForResult(result),
          result.ok ? { ...result, payload: withClarificationRecords(result.payload) } : result,
        );
        return true;
      }
    }
  }

  sendJson(res, 404, { ok: false, error: 'not-found' });
  return true;
}

export function chronicleReadBoardRoute(reader: ChronicleReader = chronicleRead): BoardRoute {
  return {
    name: 'chronicle reads',
    pathPrefix: '/api/chronicle/',
    endpoints: [
      {
        method: 'GET',
        path: '/api/chronicle/statements',
        access: 'read',
        purpose: 'Statements, filtered.',
        request:
          'entity_id, occurrence_id, holder_id, retracted, include_retracted, limit, offset and other filter keys',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/days/:date',
        access: 'read',
        purpose: 'Everything recorded on one day.',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/statements/:id',
        access: 'read',
        purpose: 'One statement.',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/occurrences/:id',
        access: 'read',
        purpose: 'One occurrence.',
        request: 'as_of',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/profiles/:id',
        access: 'read',
        purpose: 'Profile of an entity.',
        request: 'as_of, lang, limit',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/profiles/:id/sections/:section',
        access: 'read',
        purpose: 'One section of an entity profile.',
        request: 'as_of, limit, offset',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/statement-fragments/:id',
        access: 'read',
        purpose: 'One statement fragment.',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/legacy-events/:id',
        access: 'read',
        purpose: 'Where a legacy event id now lives.',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/checks/entities/:id',
        access: 'read',
        purpose: 'System check items about one entity: counts by group and a page of items.',
        request: 'limit, offset',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/checks/finding-board',
        access: 'read',
        purpose:
          'System check items board: suspects by group (fixed, with_user, system, upheld, shelved, stale, reverted) and the open check requests. Each Waiting row carries inline_answer: null, or JSON {source, revision, yes, no, unsure} naming the options of the view (source generated or template, revision = answer_revision) that answer yes, no and not sure in place; post them to check-actions/issues/:id/choose as {kind:"option", source, option}.',
        request: 'state, limit, offset, waiting_limit, entity_id',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/checks/home',
        access: 'read',
        purpose:
          'Totals of the system check page: requests waiting, items the system is handling, automatic corrections, model calls today, and coverage of fragment screening, entity scans and rule scans.',
        response: 'ChronicleQueryResult with a MultiSectionResult payload: Summary, Progress, Calls',
      },
      {
        method: 'GET',
        path: '/api/chronicle/checks/autofixes',
        access: 'read',
        purpose:
          "The automatic corrections of one local day (Host timezone, default today): the written change lines, field before and after, the proposer's and the reviewer's reasons, and the undo action.",
        request: 'date (YYYY-MM-DD)',
        response:
          'ChronicleQueryResult with a QueryTable payload: answer_id, request_id, state, applied_at, undone_at, suspect_id, source, aspect, note, statement_ids, lines, changes, proposal_reason, review_reason, review_model, undo_action',
      },
      {
        method: 'GET',
        path: '/api/chronicle/checks/issues/:id',
        access: 'read',
        purpose:
          'One check request with suggestion, current values, revision, answer and the generated first-step view (check_view: ChronicleCheckView with Host dry-run change lists).',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/audit/:table/:rowId',
        access: 'read',
        purpose: 'Audit history of one row.',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/entities',
        access: 'read',
        purpose:
          'Entities, filtered. type=any searches people, groups, places, organizations and events by name, alias and recorded names, with a type_label column.',
        request: 'type (a type or any), q, limit, offset, with_counts, with_checks, include_occurrences',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/fragments',
        access: 'read',
        purpose: 'Fragments, filtered.',
        request: 'source-type, since, until, q, limit, offset',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/statement-timeline',
        access: 'read',
        purpose: 'Statement timeline.',
        request: 'from, to, entity_id, as_of, limit',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/search',
        access: 'read',
        purpose: 'Search across Chronicle.',
        request: 'q (required)',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/audit',
        access: 'read',
        purpose: 'Recent audit entries, or today with today=1.',
        request: 'today, actor, limit, offset',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/clarification-list',
        access: 'read',
        purpose:
          'The clarification list as the owner reads it: counts of the three segments (decide, checking, handled) and the chosen segment grouped by category, each row titled by the record it checks.',
        request:
          'segment (decide, checking, handled), category (one group, paged), label (with category=other: one custom category made a category of its own), limit (rows per group, default 3), offset, entity_id | event_id | fragment_id, q (search object titles, question text and names; still grouped)',
        response: 'ChronicleClarificationList (shared/contracts/shared/chronicle-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/chronicle/clarification-requests',
        access: 'read',
        purpose: 'Clarification requests with provenance; `requests` holds them as typed records with id arrays.',
        request:
          'status (active, closed, all or one status), limit, offset, entity_id | event_id | fragment_id, with_total=1, q, request_type, risk',
        response:
          'ChronicleQueryResult (extensions/chronicle/db/types.ts) with a QueryTable or MultiSectionResult payload (shared/contracts/shared/chronicle-wire.ts); payload.requests: ChronicleClarificationRequest[] (shared/contracts/shared/chronicle-wire.ts)',
      },
    ],
    matches: (method, pathname) =>
      method === 'GET' &&
      !pathname.startsWith('/api/chronicle/conversations') &&
      !pathname.startsWith('/api/chronicle/check-actions') &&
      !pathname.startsWith('/api/chronicle/wiki-topics/'),
    async handle(_method, pathname, req, res) {
      return handleChronicleReadRoute(pathname, new URL(req.url ?? pathname, 'http://board').searchParams, res, reader);
    },
  };
}
