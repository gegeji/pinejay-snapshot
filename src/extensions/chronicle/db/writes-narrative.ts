import { snapshotById, writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { nowIso, parseSourceFlagsCsv, todayLocalDate, type SourceFlags } from './helpers.js';

export interface AddFragmentInput {
  rawText: string;
  sourceMessageIds?: string | null;
  conversationDate?: string | null;
  isSelf?: boolean;
  isHearsay?: boolean;
  isArchival?: boolean;
  isAiGenerated?: boolean;
}

export interface AddFragmentResult {
  id: number;
  stubSourceDocumentId?: number;
  message: string;
}

export function addFragment(input: AddFragmentInput, actor: string): AddFragmentResult {
  if (!input.rawText) throw new Error('raw_text required');

  const db = getWritableDb();
  const ts = nowIso();
  const convDate =
    input.conversationDate && input.conversationDate.length > 0 ? input.conversationDate : todayLocalDate();
  const sourceIds = input.sourceMessageIds && input.sourceMessageIds.length > 0 ? input.sourceMessageIds : null;

  const flags: SourceFlags = {
    isSelf: input.isSelf ?? false,
    isHearsay: input.isHearsay ?? false,
    isArchival: input.isArchival ?? false,
    isAiGenerated: input.isAiGenerated ?? false,
  };
  if (!flags.isSelf && !flags.isHearsay && !flags.isArchival && !flags.isAiGenerated) flags.isSelf = true;

  const txn = db.transaction((): AddFragmentResult => {
    const info = db
      .prepare(
        `INSERT INTO fragments (raw_text, source_message_ids, conversation_date,
                                 is_self, is_hearsay, is_archival, is_ai_generated, created_at)
         VALUES ($rawText, $sourceIds, $convDate,
                 $isSelf, $isHearsay, $isArchival, $isAiGenerated, $ts)`,
      )
      .run({
        rawText: input.rawText,
        sourceIds: sourceIds,
        convDate: convDate,
        isSelf: flags.isSelf ? 1 : 0,
        isHearsay: flags.isHearsay ? 1 : 0,
        isArchival: flags.isArchival ? 1 : 0,
        isAiGenerated: flags.isAiGenerated ? 1 : 0,
        ts: ts,
      });

    const id = Number(info.lastInsertRowid);
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'fragments',
      rowId: String(id),
      reason: 'add-fragment',
      oldValues: null,
      newValues: snapshotById(db, 'fragments', id),
    });

    let stubId: number | undefined;
    const flagList = (
      [
        ['isSelf', 'self'],
        ['isHearsay', 'hearsay'],
        ['isArchival', 'archival'],
        ['isAiGenerated', 'ai_generated'],
      ] as const
    )
      .filter(([key]) => flags[key])
      .map(([, name]) => name);
    let message = `Fragment added (id=${id}, source_flags=${flagList.join(',')})`;

    if (flags.isArchival) {
      const stubInfo = db
        .prepare(
          `INSERT INTO source_documents (document_type, raw_content, source_fragment_id, created_at, conversation_date)
           VALUES ('other', $rawContent, $fragmentId, $ts, $convDate)`,
        )
        .run({
          rawContent: input.rawText,
          fragmentId: id,
          ts: ts,
          convDate: convDate,
        });

      stubId = Number(stubInfo.lastInsertRowid);
      writeAudit(db, actor, {
        action: 'INSERT',
        tableName: 'source_documents',
        rowId: String(stubId),
        reason: `auto-stub for archival fragment#${id}`,
        oldValues: null,
        newValues: snapshotById(db, 'source_documents', stubId),
      });

      message += `\n  → Auto-created stub source_document (id=${stubId}) — enrich metadata with add-source-document`;
    }

    return stubId !== undefined ? { id, stubSourceDocumentId: stubId, message } : { id, message };
  });

  return txn();
}

export type NarrativeOp = (argv: string[], actor: string) => { message: string };

export interface AddFragmentIfNewResult extends AddFragmentResult {
  skipped: boolean;
  existingId?: number;
}

export function addFragmentIfNew(input: AddFragmentInput, actor: string): AddFragmentIfNewResult {
  if (!input.rawText) throw new Error('raw_text required');
  if (!input.sourceMessageIds) throw new Error('source_message_ids required for add-fragment-if-new');

  const db = getWritableDb();
  const existing = db
    .prepare(`SELECT id FROM fragments WHERE source_message_ids = $sourceIds LIMIT 1`)
    .get({ sourceIds: input.sourceMessageIds }) as { id: number } | undefined;
  if (existing) {
    return {
      id: existing.id,
      existingId: existing.id,
      skipped: true,
      message: `Fragment dedup hit — existing id=${existing.id}, source_message_ids matched`,
    };
  }
  const inserted = addFragment(input, actor);
  return { ...inserted, skipped: false };
}

export const NARRATIVE_OPS: Record<string, NarrativeOp> = {
  'add-fragment': (argv, actor) => {
    const flags = parseSourceFlagsCsv(argv[3]);
    const result = addFragment(
      {
        rawText: argv[0] ?? '',
        sourceMessageIds: argv[1] || null,
        conversationDate: argv[2] || null,
        ...flags,
      },
      actor,
    );
    return { message: result.message };
  },

  'add-fragment-if-new': (argv, actor) => {
    const flags = parseSourceFlagsCsv(argv[3]);
    const result = addFragmentIfNew(
      {
        rawText: argv[0] ?? '',
        sourceMessageIds: argv[1] || null,
        conversationDate: argv[2] || null,
        ...flags,
      },
      actor,
    );
    return { message: result.message };
  },
};
