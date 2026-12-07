import { snapshot, snapshotById, writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { foldedAliasAdditions } from './han-normalize.js';
import {
  auditReason,
  ChronicleInvalidInputError,
  nowIso,
  nullableJsonText,
  nullableText,
  parseStringArray,
} from './helpers.js';
import { assertNotNegated } from './negations.js';
import { normalizeColumnValue } from './write-contract.js';

export interface AddEntityInput {
  type: string;
  canonicalName: string;
  displayName: string;
  aliases?: string | null;
  rationale?: string | null;
}

export interface AddEntityResult {
  id: number;
  message: string;
}

export function addEntity(input: AddEntityInput, actor: string): AddEntityResult {
  const type = normalizeColumnValue('entities', 'type', input.type) as string;
  const db = getWritableDb();
  return db.transaction(() => {
    assertNotNegated(db, 'add-entity', [
      input.canonicalName,
      input.displayName,
      ...parseStringArray(nullableJsonText(input.aliases ?? null)),
    ]);
    const ts = nowIso();
    const existingAliases = parseStringArray(nullableJsonText(input.aliases ?? null));
    const aliasAdds = foldedAliasAdditions(input.canonicalName, input.displayName, existingAliases);
    const aliasesToStore =
      aliasAdds.length > 0
        ? JSON.stringify([...existingAliases, ...aliasAdds])
        : nullableJsonText(input.aliases ?? null);
    const info = db
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, aliases, first_mentioned, last_updated)
         VALUES ($type, $canonical, $display, $aliases, $ts, $ts)`,
      )
      .run({
        type,
        canonical: input.canonicalName,
        display: input.displayName,
        aliases: aliasesToStore,
        ts: ts,
      });
    const id = Number(info.lastInsertRowid);
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'entities',
      rowId: String(id),
      reason: auditReason('add-entity', input.rationale),
      newValues: snapshotById(db, 'entities', id),
    });
    return { id, message: `Entity added: ${input.displayName} (id=${id})` };
  })();
}

export interface LinkResult {
  message: string;
}

export const STRUCTURE_OPS = {
  'add-entity': (argv: string[], actor: string): LinkResult => {
    if (argv[4] && argv[4] !== 'null')
      throw new ChronicleInvalidInputError('entity metadata is not stored; use add-statements with an attribute');
    const result = addEntity(
      {
        type: argv[0]!,
        canonicalName: argv[1]!,
        displayName: argv[2]!,
        aliases: nullableJsonText(argv[3] ?? null),
        rationale: nullableText(argv[5] ?? null),
      },
      actor,
    );
    return { message: result.message };
  },
} as const;

export { snapshot };
