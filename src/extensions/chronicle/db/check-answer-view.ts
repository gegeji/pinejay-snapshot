import type { Database } from 'better-sqlite3';

import { answerRevision, requestAnswers, requestRow, requestStatement } from './check-answers.js';
import { checkIssue } from './check-issues.js';
import { effectiveView } from './check-template-view.js';
import { getReadonlyDb } from './connection.js';
import { requirePositiveInteger } from './helpers.js';
import type { QueryTable } from './types.js';

function latestVerify(db: Database, statementId: number): number | null {
  try {
    return (
      (
        db
          .prepare(
            `SELECT id FROM check_records WHERE check_kind = 'statement_verify' AND target_type = 'statement'
              AND target_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1`,
          )
          .get(String(statementId)) as { id: number } | undefined
      )?.id ?? null
    );
  } catch {
    return null;
  }
}

export function checkIssueWithAnswer(id: number): QueryTable {
  const base = checkIssue(requirePositiveInteger('id', id));
  const db = getReadonlyDb();
  const asked = db
    .prepare('SELECT asked_count, last_asked_at, next_ask_after FROM clarification_requests WHERE id = ?')
    .get(id) as Record<string, unknown>;
  const row = requestRow(db, id);
  const statement = requestStatement(db, row);
  const extra: Record<string, unknown> = {
    ...asked,
    verify_record_id: statement ? latestVerify(db, statement.id) : null,
    answers: JSON.stringify(requestAnswers(db, id)),
    check_view: JSON.stringify(effectiveView(db, row)),
    answer_revision: answerRevision(db, id),
  };
  const columns = [...base.columns, ...Object.keys(extra).filter((c) => !base.columns.includes(c))];
  return { columns, rows: base.rows.map((r) => ({ ...r, ...extra })) };
}

export const CHECK_ANSWER_QUERY_OPS = { 'check-issue': (argv: string[]) => checkIssueWithAnswer(Number(argv[0])) };
