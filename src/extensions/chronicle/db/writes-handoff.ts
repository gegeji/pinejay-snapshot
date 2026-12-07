import { snapshotById, writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { ChronicleInvalidInputError, nowIso } from './helpers.js';
import { retractStatement } from './statements.js';
import { addFragmentIfNew } from './writes-narrative.js';

export const HANDOFF_SOURCE_PREFIXES = ['wiki:', 'lody:'] as const;
const SOURCE_KEY = /^(wiki|lody):[A-Za-z0-9_.:-]{3,200}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function sourceKeyArg(value: string | undefined): string {
  const key = (value ?? '').trim();
  if (!SOURCE_KEY.test(key)) {
    throw new ChronicleInvalidInputError(
      `source_key must start with ${HANDOFF_SOURCE_PREFIXES.join(' or ')}; got "${key}"`,
    );
  }
  return key;
}

export function isHandoffSource(sourceMessageIds: string | null): boolean {
  if (!sourceMessageIds) return false;
  try {
    const ids = JSON.parse(sourceMessageIds) as unknown;
    return (
      Array.isArray(ids) &&
      ids.length === 1 &&
      typeof ids[0] === 'string' &&
      HANDOFF_SOURCE_PREFIXES.some((prefix) => (ids[0] as string).startsWith(prefix))
    );
  } catch {
    return false;
  }
}

export function addHandoffFragment(
  input: { rawText: string; sourceKey: string; conversationDate: string },
  actor: string,
): { id: number; inserted: boolean; message: string } {
  if (!input.rawText.trim()) throw new ChronicleInvalidInputError('raw_text required');
  const key = sourceKeyArg(input.sourceKey);
  if (!DAY.test(input.conversationDate)) {
    throw new ChronicleInvalidInputError(`conversation_date must be YYYY-MM-DD; got "${input.conversationDate}"`);
  }
  const result = addFragmentIfNew(
    {
      rawText: input.rawText,
      sourceMessageIds: JSON.stringify([key]),
      conversationDate: input.conversationDate,
      isSelf: true,
    },
    actor,
  );
  const inserted = !result.skipped;
  return {
    id: result.id,
    inserted,
    message: `Handoff fragment id=${result.id} (${inserted ? 'inserted' : 'existing'})`,
  };
}

export function retractHandoffFragment(
  fragmentId: number,
  reason: string,
  actor: string,
  now: Date = new Date(),
): { retracted: number; message: string } {
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const fragment = db
      .prepare('SELECT id, source_message_ids, statement_status FROM fragments WHERE id = ?')
      .get(fragmentId) as
      { id: number; source_message_ids: string | null; statement_status: string | null } | undefined;
    if (!fragment) throw new ChronicleInvalidInputError(`fragment ${fragmentId} not found`);
    if (!isHandoffSource(fragment.source_message_ids)) {
      throw new ChronicleInvalidInputError(`fragment ${fragmentId} did not come from a wiki hand-off`);
    }
    const held = db
      .prepare('SELECT session_id FROM fragment_claims WHERE fragment_id = ? AND lease_expires_at > ?')
      .get(fragmentId, now.toISOString()) as { session_id: string } | undefined;
    if (held) {
      throw new ChronicleInvalidInputError(
        `nothing written; fragment ${fragmentId} is held by a compiler session right now. Try again after it is written.`,
      );
    }
    const live = db
      .prepare('SELECT id FROM statements WHERE fragment_id = ? AND retracted_at IS NULL ORDER BY id')
      .all(fragmentId) as { id: number }[];
    for (const statement of live) retractStatement(statement.id, reason, actor);
    if (fragment.statement_status !== 'nothing_to_record') {
      const old = snapshotById(db, 'fragments', fragmentId);
      db.prepare(`UPDATE fragments SET statement_status = 'nothing_to_record', statement_note = ? WHERE id = ?`).run(
        reason.trim(),
        fragmentId,
      );
      writeAudit(db, actor, {
        action: 'UPDATE',
        tableName: 'fragments',
        rowId: String(fragmentId),
        reason: `retract-handoff-fragment: ${reason.trim()}`,
        oldValues: old,
        newValues: snapshotById(db, 'fragments', fragmentId),
      });
    }
    return {
      retracted: live.length,
      message: `Handoff fragment ${fragmentId}: ${live.length} statement(s) retracted at ${nowIso()}`,
    };
  })();
}

function fragmentIdArg(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new ChronicleInvalidInputError(`fragment_id must be a positive integer`);
  return id;
}

export const HANDOFF_OPS: Record<string, (argv: string[], actor: string) => { message: string }> = {
  'add-handoff-fragment': (argv, actor) =>
    addHandoffFragment({ rawText: argv[0] ?? '', sourceKey: argv[1] ?? '', conversationDate: argv[2] ?? '' }, actor),
  'retract-handoff-fragment': (argv, actor) => retractHandoffFragment(fragmentIdArg(argv[0]), argv[1] ?? '', actor),
};
