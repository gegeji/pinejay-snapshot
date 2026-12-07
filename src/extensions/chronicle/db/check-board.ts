import type { Database } from 'better-sqlite3';

import { requestRow } from './check-answers.js';
import { coverageTotals, ids, localDayBounds } from './check-suspects.js';
import { inlineAnswers } from './check-template-view.js';
import { getReadonlyDb } from './connection.js';
import { ChronicleInvalidInputError, pageFlag } from './helpers.js';
import type { MultiSectionResult } from './queries.js';
import type { QueryTable } from './types.js';

export const CHECK_REQUEST_TYPES = [
  'system_check',
  'correction_target',
  'relation_conflict',
  'date_conflict',
  'narrative_conflict',
  'person_gender',
  'entity_merge',
] as const;
const CHECK_TYPES_SQL = CHECK_REQUEST_TYPES.map((t) => `'${t}'`).join(', ');

export const BOARD_GROUPS = ['fixed', 'with_user', 'system', 'upheld', 'shelved', 'stale', 'reverted'] as const;
const GROUP_NAMES = ['all', ...BOARD_GROUPS] as const;

const GROUP_SQL = `CASE
  WHEN s.state = 'fixed' AND a.undone_at IS NOT NULL THEN 'reverted'
  WHEN s.state = 'fixed' THEN 'fixed'
  WHEN s.state = 'asked' THEN 'with_user'
  WHEN s.state = 'cleared' THEN 'upheld'
  WHEN s.state = 'failed' THEN 'shelved'
  WHEN s.state = 'stale' THEN 'stale'
  ELSE 'system' END`;

const ROW_SQL = `
  SELECT s.id AS record_id, 'suspect:' || s.source AS check_kind, 'statement' AS target_type,
         CAST(json_extract(s.statement_ids, '$[0]') AS TEXT) AS target_id,
         json_extract(s.proposal, '$.verdict') AS verdict, s.created_at AS checked_at, NULL AS run_id,
         s.id AS case_id, s.state AS case_state, s.error AS state_reason, s.aspect AS step,
         CASE WHEN s.proposal IS NULL THEN NULL ELSE 'claude' END AS first_model,
         CASE WHEN s.review IS NULL THEN NULL ELSE 'codex' END AS review_model,
         s.request_id, cq.status AS request_status, cq.question,
         CASE WHEN s.state = 'fixed' THEN a.applied_at END AS fixed_at, a.undone_at AS reverted_at,
         ${GROUP_SQL} AS board_group, s.note,
         CASE WHEN s.review IS NULL THEN NULL
              WHEN json_extract(s.review, '$.agree') THEN 'agree' ELSE 'disagree' END AS review_verdict,
         cq.request_type, cq.context, cq.created_at AS request_created_at, cq.last_asked_at, cq.asked_count,
         s.proposal, s.review, s.statement_ids, s.entity_ids, s.fragment_id
    FROM check_suspects s
    LEFT JOIN clarification_requests cq ON cq.id = s.request_id
    LEFT JOIN clarification_answers a ON a.id = s.answer_id`;

const ENTITY_SQL = `(
  EXISTS (SELECT 1 FROM json_each(s.entity_ids) e WHERE CAST(e.value AS INTEGER) = $entity)
  OR EXISTS (SELECT 1 FROM json_each(s.statement_ids) j JOIN statements st ON st.id = CAST(j.value AS INTEGER)
              WHERE st.subject_id = $entity OR st.object_id = $entity OR st.holder_id = $entity))`;

type Row = Record<string, unknown>;

function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k?.startsWith('--')) throw new ChronicleInvalidInputError(`unexpected argument ${k}`);
    out[k.slice(2)] = argv[i + 1] ?? '';
  }
  return out;
}

function count(db: Database, sql: string, params: Record<string, unknown> = {}): number {
  return (db.prepare(sql).get(params) as { n: number | null }).n ?? 0;
}

function sourceOf(db: Database, row: Row): string | null {
  const fid = Number(row.fragment_id);
  const sid = Number(row.target_id);
  const f = Number.isSafeInteger(fid)
    ? (db.prepare('SELECT conversation_date AS date FROM fragments WHERE id = ?').get(fid) as
        { date: string | null } | undefined)
    : undefined;
  const s = Number.isSafeInteger(sid)
    ? (db.prepare('SELECT excerpt, content FROM statements WHERE id = ?').get(sid) as
        { excerpt: string; content: string } | undefined)
    : undefined;
  return JSON.stringify({ date: f?.date ?? null, excerpt: s?.excerpt ?? null, content: s?.content ?? null });
}

function shape(db: Database, rows: Row[]): Row[] {
  return rows.map((r) => {
    const proposal = r.proposal ? (JSON.parse(String(r.proposal)) as Row) : null;
    const review = r.review ? (JSON.parse(String(r.review)) as Row) : null;
    return {
      ...r,
      source_check: sourceOf(db, r),
      case_detail: JSON.stringify({
        statements: ids(String(r.statement_ids)),
        entities: ids(String(r.entity_ids)),
        proposal: proposal ? { verdict: proposal.verdict, reason: proposal.reason, lines: proposal.lines ?? [] } : null,
        review: review ? { agree: review.agree, reason: review.reason } : null,
      }),
      proposal: undefined,
      review: undefined,
    };
  });
}

function inlineAnswer(db: Database, requestId: number): string | null {
  try {
    const found = inlineAnswers(db, requestRow(db, requestId));
    return found ? JSON.stringify(found) : null;
  } catch {
    return null;
  }
}

function waiting(db: Database, limit: number): Row[] {
  if (limit <= 0) return [];
  const rows = db
    .prepare(
      `SELECT s.id AS record_id, cq.id AS request_id, cq.status AS request_status, cq.question, cq.request_type,
              cq.context, cq.created_at AS request_created_at, cq.last_asked_at, cq.asked_count,
              CAST(json_extract(s.statement_ids, '$[0]') AS TEXT) AS target_id, s.note, s.aspect AS step,
              s.fragment_id, 'with_user' AS board_group
         FROM clarification_requests cq
         LEFT JOIN check_suspects s ON s.id = (SELECT MAX(x.id) FROM check_suspects x WHERE x.request_id = cq.id)
        WHERE cq.status IN ('open','asked') AND cq.request_type IN (${CHECK_TYPES_SQL})
        ORDER BY cq.created_at DESC, cq.id DESC LIMIT ?`,
    )
    .all(limit) as Row[];
  return rows.map((r) => ({
    ...r,
    source_check: sourceOf(db, r),
    inline_answer: inlineAnswer(db, Number(r.request_id)),
  }));
}

const BOARD_COLUMNS = [
  'record_id',
  'check_kind',
  'target_type',
  'target_id',
  'verdict',
  'checked_at',
  'run_id',
  'case_id',
  'case_state',
  'state_reason',
  'step',
  'first_model',
  'review_model',
  'request_id',
  'request_status',
  'question',
  'fixed_at',
  'reverted_at',
  'board_group',
  'note',
  'review_verdict',
  'request_type',
  'context',
  'request_created_at',
  'last_asked_at',
  'asked_count',
  'case_detail',
  'source_check',
];

export function checkFindingBoard(argv: string[], db: Database = getReadonlyDb()): MultiSectionResult {
  const f = flags(argv);
  const state = f.state ?? 'all';
  if (!(GROUP_NAMES as readonly string[]).includes(state))
    throw new ChronicleInvalidInputError(`state must be one of ${GROUP_NAMES.join(', ')}`);
  const limit = pageFlag(f.limit, 'limit', 20, 1, 200);
  const offset = pageFlag(f.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const waitingLimit = pageFlag(f['waiting-limit'], 'waiting-limit', 5, 0, 50);
  const entity =
    f['entity-id'] !== undefined ? pageFlag(f['entity-id'], 'entity-id', 1, 1, Number.MAX_SAFE_INTEGER) : null;
  const where = entity === null ? '1 = 1' : ENTITY_SQL;
  const params = { entity };
  const counts = new Map<string, number>(GROUP_NAMES.map((g) => [g, 0]));
  for (const r of db
    .prepare(
      `SELECT ${GROUP_SQL} AS g, COUNT(*) AS n FROM check_suspects s
         LEFT JOIN clarification_answers a ON a.id = s.answer_id WHERE ${where} GROUP BY 1`,
    )
    .all(params) as Array<{ g: string; n: number }>) {
    counts.set(r.g, r.n);
    counts.set('all', (counts.get('all') ?? 0) + r.n);
  }
  const groupWhere = state === 'all' ? '' : `AND ${GROUP_SQL} = $state`;
  const rows = db
    .prepare(`${ROW_SQL} WHERE ${where} ${groupWhere} ORDER BY s.id DESC LIMIT $limit OFFSET $offset`)
    .all({ ...params, state, limit, offset }) as Row[];
  const previous =
    offset > 0
      ? ((
          db
            .prepare(
              `SELECT s.id FROM check_suspects s LEFT JOIN clarification_answers a ON a.id = s.answer_id
                       WHERE ${where} ${groupWhere} ORDER BY s.id DESC LIMIT 1 OFFSET $prev`,
            )
            .get({ ...params, state, prev: offset - 1 }) as { id: number } | undefined
        )?.id ?? null)
      : null;
  const total = counts.get(state) ?? 0;
  return {
    sections: [
      { heading: 'Findings', table: { columns: BOARD_COLUMNS, rows: shape(db, rows) } },
      {
        heading: 'Findings page',
        table: {
          columns: ['state', 'limit', 'offset', 'total', 'has_more', 'previous_record_id'],
          rows: [
            {
              state,
              limit,
              offset,
              total,
              has_more: offset + rows.length < total ? 1 : 0,
              previous_record_id: previous,
            },
          ],
        },
      },
      {
        heading: 'Counts',
        table: { columns: ['state', 'n'], rows: GROUP_NAMES.map((g) => ({ state: g, n: counts.get(g) })) },
      },
      { heading: 'Waiting', table: { columns: [...BOARD_COLUMNS, 'inline_answer'], rows: waiting(db, waitingLimit) } },
    ],
  };
}

export interface HomeSettings {
  dailyCalls: number;
  autofixDaily: number;
  autofixOpen: boolean;
}

let homeSettings: () => HomeSettings = () => ({ dailyCalls: 0, autofixDaily: 0, autofixOpen: false });

export function setCheckHomeSettings(read: () => HomeSettings): void {
  homeSettings = read;
}

export function checkHome(db: Database = getReadonlyDb(), now = new Date()): MultiSectionResult {
  const settings = homeSettings();
  const { from, to } = localDayBounds(now);
  const since30 = new Date(now.getTime() - 30 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const since7 = new Date(now.getTime() - 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const waitingRow = db
    .prepare(
      `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM clarification_requests
        WHERE status IN ('open','asked') AND request_type IN (${CHECK_TYPES_SQL})`,
    )
    .get() as { n: number; oldest: string | null };
  const systemStates = Object.fromEntries(
    (
      db
        .prepare(
          `SELECT state, COUNT(*) AS n FROM check_suspects WHERE state IN ('open','working','review','held') GROUP BY state`,
        )
        .all() as Array<{ state: string; n: number }>
    ).map((r) => [r.state, r.n]),
  );
  const fixed = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  const fragments = coverageTotals(db, 'fragment');
  const entities = coverageTotals(db, 'entity');
  const totalStatements = count(db, `SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL`);
  const checked = count(
    db,
    `SELECT SUM(ok_count + suspect_count) AS n FROM check_coverage WHERE kind = 'fragment' AND checked_at IS NOT NULL`,
  );
  const suspected = count(
    db,
    `SELECT COUNT(*) AS n FROM check_suspects WHERE source IN ('screen','sample') AND state NOT IN ('cleared','stale')`,
  );
  const perDay = Math.round(
    count(
      db,
      `SELECT SUM(ok_count + suspect_count) AS n FROM check_coverage WHERE kind = 'fragment' AND checked_at >= $since`,
      { since: since7 },
    ) / 7,
  );
  const lastAt = (kind: string) =>
    (db.prepare(`SELECT MAX(checked_at) AS t FROM check_coverage WHERE kind = ?`).get(kind) as { t: string | null }).t;
  const bucket = (where: string) =>
    JSON.stringify(
      Object.fromEntries(
        (
          db.prepare(`SELECT state, COUNT(*) AS n FROM check_suspects WHERE ${where} GROUP BY state`).all() as Array<{
            state: string;
            n: number;
          }>
        ).map((r) => [r.state, r.n]),
      ),
    );
  const ruleTotal = count(db, `SELECT COUNT(*) AS n FROM check_suspects WHERE source = 'rule'`);
  const ruleDone = count(
    db,
    `SELECT COUNT(*) AS n FROM check_suspects WHERE source = 'rule' AND state IN ('cleared','fixed','asked','stale','failed')`,
  );
  const sampled = count(
    db,
    `SELECT COUNT(*) AS n FROM check_suspects WHERE source = 'sample' AND settled_at >= $since`,
    {
      since: since30,
    },
  );
  const missed = count(
    db,
    `SELECT COUNT(*) AS n FROM check_suspects WHERE source = 'sample' AND settled_at >= $since AND state IN ('fixed','asked')`,
    { since: since30 },
  );
  const calls = db
    .prepare(
      `SELECT stage, COUNT(*) AS calls, SUM(ok) AS ok, SUM(COALESCE(input_tokens,0)) AS input_tokens,
              SUM(COALESCE(output_tokens,0)) AS output_tokens, SUM(COALESCE(reasoning_tokens,0)) AS reasoning_tokens,
              SUM(COALESCE(duration_ms,0)) AS duration_ms
         FROM check_calls WHERE started_at >= ? AND started_at < ? GROUP BY stage ORDER BY stage`,
    )
    .all(from, to);
  return {
    sections: [
      {
        heading: 'Summary',
        table: {
          columns: [
            'waiting',
            'waiting_oldest',
            'system',
            'system_states',
            'fixed_30d',
            'fixed_today',
            'fixed_limit',
            'autofix_paused',
            'statements_checked',
            'statements_total',
            'statements_holding',
            'statements_per_day',
            'calls_today',
            'calls_limit',
            'sampled_30d',
            'sample_missed_30d',
          ],
          rows: [
            {
              waiting: waitingRow.n,
              waiting_oldest: waitingRow.oldest,
              system: Object.values(systemStates).reduce((a, b) => a + b, 0),
              system_states: JSON.stringify(systemStates),
              fixed_30d: fixed(
                `SELECT COUNT(*) AS n FROM clarification_answers WHERE choice = 'autofix' AND state = 'applied' AND applied_at >= ?`,
                since30,
              ),
              fixed_today: fixed(
                `SELECT COUNT(*) AS n FROM clarification_answers WHERE choice = 'autofix' AND applied_at >= ? AND applied_at < ?`,
                from,
                to,
              ),
              fixed_limit: settings.autofixDaily,
              autofix_paused: settings.autofixOpen ? 0 : 1,
              statements_checked: checked,
              statements_total: totalStatements,
              statements_holding: Math.max(0, checked - suspected),
              statements_per_day: perDay,
              calls_today: count(
                db,
                `SELECT COUNT(*) AS n FROM check_calls WHERE started_at >= $from AND started_at < $to`,
                {
                  from,
                  to,
                },
              ),
              calls_limit: settings.dailyCalls,
              sampled_30d: sampled,
              sample_missed_30d: missed,
            },
          ],
        },
      },
      {
        heading: 'Progress',
        table: {
          columns: ['group', 'covered', 'total', 'buckets', 'last_checked_at'],
          rows: [
            {
              group: 'screen',
              covered: fragments.covered ?? 0,
              total: fragments.total,
              buckets: bucket(`source IN ('screen','sample')`),
              last_checked_at: lastAt('fragment'),
            },
            {
              group: 'entity',
              covered: entities.covered ?? 0,
              total: entities.total,
              buckets: bucket(`source = 'entity'`),
              last_checked_at: lastAt('entity'),
            },
            {
              group: 'rule',
              covered: ruleDone,
              total: ruleTotal,
              buckets: bucket(`source = 'rule'`),
              last_checked_at: (
                db.prepare(`SELECT MAX(created_at) AS t FROM check_suspects WHERE source = 'rule'`).get() as {
                  t: string | null;
                }
              ).t,
            },
          ],
        },
      },
      {
        heading: 'Calls',
        table: {
          columns: ['stage', 'calls', 'ok', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'duration_ms'],
          rows: calls as Row[],
        },
      },
    ],
  };
}

export function checkAutofixes(argv: string[], db: Database = getReadonlyDb()): QueryTable {
  const f = flags(argv);
  const day = f.date ? new Date(`${f.date}T12:00:00`) : new Date();
  if (Number.isNaN(day.getTime())) throw new ChronicleInvalidInputError('date must be YYYY-MM-DD');
  const { from, to } = localDayBounds(day);
  const rows = db
    .prepare(
      `SELECT a.id AS answer_id, a.request_id, a.state, a.applied_at, a.undone_at, a.result, a.plan,
              s.id AS suspect_id, s.source, s.aspect, s.note, s.statement_ids,
              json_extract(s.proposal, '$.reason') AS proposal_reason,
              json_extract(s.proposal, '$.changes') AS changes,
              json_extract(s.review, '$.reason') AS review_reason, json_extract(s.review, '$.model') AS review_model
         FROM clarification_answers a
         LEFT JOIN check_suspects s ON s.answer_id = a.id
        WHERE a.choice = 'autofix' AND a.applied_at >= ? AND a.applied_at < ?
        ORDER BY a.applied_at DESC, a.id DESC`,
    )
    .all(from, to) as Row[];
  return {
    columns: [
      'answer_id',
      'request_id',
      'state',
      'applied_at',
      'undone_at',
      'suspect_id',
      'source',
      'aspect',
      'note',
      'statement_ids',
      'lines',
      'changes',
      'proposal_reason',
      'review_reason',
      'review_model',
      'undo_action',
    ],
    rows: rows.map((r) => ({
      ...r,
      lines: JSON.stringify((JSON.parse(String(r.result ?? '{}')) as { lines?: unknown }).lines ?? []),
      result: undefined,
      plan: undefined,
      undo_action:
        r.state === 'applied' ? `POST /api/chronicle/check-actions/issues/${String(r.request_id)}/undo-answer` : null,
    })),
  };
}

export function checkEntity(argv: string[], db: Database = getReadonlyDb()): MultiSectionResult {
  const entity = pageFlag(argv[0], 'id', 1, 1, Number.MAX_SAFE_INTEGER);
  const f = flags(argv.slice(1));
  const limit = pageFlag(f.limit, 'limit', 30, 1, 200);
  const offset = pageFlag(f.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const counts = db
    .prepare(
      `SELECT ${GROUP_SQL} AS state, COUNT(*) AS n FROM check_suspects s
         LEFT JOIN clarification_answers a ON a.id = s.answer_id WHERE ${ENTITY_SQL} GROUP BY 1`,
    )
    .all({ entity }) as Row[];
  const rows = db
    .prepare(`${ROW_SQL} WHERE ${ENTITY_SQL} ORDER BY s.id DESC LIMIT $limit OFFSET $offset`)
    .all({ entity, limit, offset }) as Row[];
  const total = (counts as Array<{ n: number }>).reduce((a, r) => a + r.n, 0);
  return {
    sections: [
      { heading: 'Counts', table: { columns: ['state', 'n'], rows: counts } },
      { heading: 'Findings', table: { columns: BOARD_COLUMNS, rows: shape(db, rows) } },
      { heading: 'Findings page', table: { columns: ['limit', 'offset', 'total'], rows: [{ limit, offset, total }] } },
    ],
  };
}

export const CHECK_BOARD_QUERY_OPS: Record<string, (argv: string[]) => MultiSectionResult | QueryTable> = {
  'check-home': () => checkHome(),
  'check-finding-board': (argv) => checkFindingBoard(argv),
  'check-autofixes': (argv) => checkAutofixes(argv),
  'check-entity': (argv) => checkEntity(argv),
};
