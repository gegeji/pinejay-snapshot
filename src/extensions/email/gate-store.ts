import type Database from 'better-sqlite3';

import type { EmailGateCategory, EmailGateInput, EmailGateOutcome, EmailGateSuspicionKind } from './gate.js';

export interface EmailGateRecord {
  readonly emailId: number;
  readonly verdict: 'normal' | 'suspicious' | 'failed';
  readonly suspicionKinds: readonly EmailGateSuspicionKind[];
  readonly category: EmailGateCategory | null;
  readonly deadlines: readonly string[];
  readonly userAction: string | null;
  readonly attempts: number;
}

interface Row {
  email_id: number;
  verdict: EmailGateRecord['verdict'];
  suspicion_kinds_json: string;
  category: EmailGateCategory | null;
  deadlines_json: string;
  user_action: string | null;
  attempts: number;
}

function list<T>(json: string): T[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as T[]) : [];
  } catch {
    return [];
  }
}

export function readGateRecords(db: Database.Database, ids: readonly number[]): Map<number, EmailGateRecord> {
  const out = new Map<number, EmailGateRecord>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += 500) {
    const chunk = unique.slice(start, start + 500);
    const rows = db
      .prepare(
        `SELECT email_id, verdict, suspicion_kinds_json, category, deadlines_json, user_action, attempts
         FROM email_gate_results WHERE email_id IN (${chunk.map(() => '?').join(',')})`,
      )
      .all(...chunk) as Row[];
    for (const row of rows) {
      out.set(row.email_id, {
        emailId: row.email_id,
        verdict: row.verdict,
        suspicionKinds: list<EmailGateSuspicionKind>(row.suspicion_kinds_json),
        category: row.category,
        deadlines: list<string>(row.deadlines_json),
        userAction: row.user_action,
        attempts: row.attempts,
      });
    }
  }
  return out;
}

export function saveGateOutcome(
  db: Database.Database,
  emailId: number,
  outcome: EmailGateOutcome,
  meta: { model: string; promptVersion: number; judgedAt: string },
): void {
  db.prepare(
    `INSERT INTO email_gate_results (
       email_id, verdict, suspicion_kinds_json, category, deadlines_json, user_action, model, prompt_version,
       judged_at, failure, attempts, duration_ms, input_tokens, cached_input_tokens, output_tokens)
     SELECT @emailId, @verdict, @kinds, @category, @deadlines, @action, @model, @promptVersion,
            @judgedAt, @failure, 1, @durationMs, @input, @cached, @output
     WHERE EXISTS (SELECT 1 FROM email_items WHERE id = @emailId)
     ON CONFLICT(email_id) DO UPDATE SET
       verdict = excluded.verdict, suspicion_kinds_json = excluded.suspicion_kinds_json,
       category = excluded.category, deadlines_json = excluded.deadlines_json, user_action = excluded.user_action,
       model = excluded.model, prompt_version = excluded.prompt_version, judged_at = excluded.judged_at,
       failure = excluded.failure, attempts = email_gate_results.attempts + 1,
       duration_ms = excluded.duration_ms, input_tokens = excluded.input_tokens,
       cached_input_tokens = excluded.cached_input_tokens, output_tokens = excluded.output_tokens`,
  ).run({
    emailId,
    verdict: outcome.verdict,
    kinds: JSON.stringify(outcome.suspicionKinds),
    category: outcome.category,
    deadlines: JSON.stringify(outcome.deadlines),
    action: outcome.userAction,
    model: meta.model,
    promptVersion: meta.promptVersion,
    judgedAt: meta.judgedAt,
    failure: outcome.failure,
    durationMs: Math.round(outcome.durationMs),
    input: outcome.usage?.inputTokens ?? null,
    cached: outcome.usage?.cachedInputTokens ?? null,
    output: outcome.usage?.outputTokens ?? null,
  });
}

export function readGateInputs(db: Database.Database, ids: readonly number[]): Map<number, EmailGateInput> {
  const out = new Map<number, EmailGateInput>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += 500) {
    const chunk = unique.slice(start, start + 500);
    const rows = db
      .prepare(
        `SELECT id, from_name, from_email, subject, received_at, body FROM email_items
         WHERE id IN (${chunk.map(() => '?').join(',')})`,
      )
      .all(...chunk) as EmailGateInput[];
    for (const row of rows) out.set(row.id, row);
  }
  return out;
}

export function selectEmailsToJudge(
  db: Database.Database,
  options: { sinceIso: string; maxAttempts: number; limit: number; minId?: number },
): number[] {
  const rows = db
    .prepare(
      `SELECT e.id FROM email_items e
       LEFT JOIN email_gate_results g ON g.email_id = e.id
       WHERE datetime(e.received_at) >= datetime(@since) AND e.id > @minId
         AND (g.email_id IS NULL OR (g.verdict = 'failed' AND g.attempts < @maxAttempts))
       ORDER BY datetime(e.received_at) DESC, e.id DESC
       LIMIT @limit`,
    )
    .all({
      since: options.sinceIso,
      minId: options.minId ?? 0,
      maxAttempts: options.maxAttempts,
      limit: options.limit,
    }) as {
    id: number;
  }[];
  return rows.map((row) => row.id);
}
