import type { Database } from 'better-sqlite3';

import { writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { argvAt, nowIso, parseStringArray, requirePositiveInteger } from './helpers.js';
const UNIDENTIFIED_MARKER = /身份(?:未详|未核|未明|不明|未细分)/;
const SUFFIX_STRIP = /［已并入[^］]*］$/;

const BRACKET_PAIR = /[（(［[【]([^（()）［[\]］【】]*)[）)］\]】]/g;
const FRAGMENT_REFERENCE = /片段\s*#\s*\d/;
const JOINED_NAMES = /\p{Script=Han}{2,}\s*[和与、]\s*\p{Script=Han}{2,}/u;
const CHAT_GROUP_NAME = /群$/;

function isPlaceholderNote(text: string): boolean {
  return UNIDENTIFIED_MARKER.test(text) || FRAGMENT_REFERENCE.test(text);
}

export function foldableMergeAlias(name: string | null | undefined, entityType: string): string | null {
  if (!name) return null;
  const bare = name.replace(BRACKET_PAIR, (pair, inner: string) => (isPlaceholderNote(inner) ? '' : pair)).trim();
  if (!bare || isPlaceholderNote(bare)) return null;
  if ((entityType === 'person' || entityType === 'group') && JOINED_NAMES.test(bare) && !CHAT_GROUP_NAME.test(bare))
    return null;
  return bare;
}

interface EntityRow {
  id: number;
  type: string;
  canonical_name: string;
  display_name: string;
  aliases: string | null;
  merged_into: number | null;
}

function getEntity(db: Database, id: number): EntityRow | undefined {
  return db
    .prepare(`SELECT id, type, canonical_name, display_name, aliases, merged_into FROM entities WHERE id = $id`)
    .get({ id }) as EntityRow | undefined;
}

export interface MergeEntityInput {
  mergedId: number;
  canonicalId: number;
  reason?: string;
}

export interface MergeEntityResult {
  message: string;
}

const STATEMENT_ENTITY_COLUMNS = ['subject_id', 'object_id', 'holder_id', 'occurrence_id'] as const;

function repointStatementLayer(
  db: Database,
  actor: string,
  mergedId: number,
  canonicalId: number,
  repointed: unknown[],
  dropped: unknown[],
): void {
  const reason = `merge-repoint → #${canonicalId}`;
  const stmts = db
    .prepare(
      `SELECT id, subject_id, object_id, holder_id, occurrence_id FROM statements
        WHERE $m IN (subject_id, object_id, holder_id, occurrence_id)`,
    )
    .all({ m: mergedId }) as Array<Record<(typeof STATEMENT_ENTITY_COLUMNS)[number] | 'id', number | null>>;
  for (const row of stmts) {
    const cols = STATEMENT_ENTITY_COLUMNS.filter((c) => row[c] === mergedId);
    db.prepare(`UPDATE statements SET ${cols.map((c) => `${c} = $c`).join(', ')} WHERE id = $id`).run({
      c: canonicalId,
      id: row.id,
    });
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'statements',
      rowId: String(row.id),
      reason,
      oldValues: JSON.stringify(Object.fromEntries(cols.map((c) => [c, mergedId]))),
      newValues: JSON.stringify(Object.fromEntries(cols.map((c) => [c, canonicalId]))),
    });
    repointed.push({ t: 'stmt', id: row.id, cols });
  }

  const names = db.prepare('SELECT id FROM entity_names WHERE entity_id = $m').all({ m: mergedId }) as Array<{
    id: number;
  }>;
  for (const n of names) {
    const info = db
      .prepare('UPDATE OR IGNORE entity_names SET entity_id = $c WHERE id = $id')
      .run({ c: canonicalId, id: n.id });
    if (info.changes === 0) continue;
    writeAudit(db, actor, { action: 'UPDATE', tableName: 'entity_names', rowId: String(n.id), reason });
    repointed.push({ t: 'name', id: n.id });
  }
  const viewpoints = db.prepare('SELECT id FROM entity_names WHERE perspective_id = $m').all({ m: mergedId }) as Array<{
    id: number;
  }>;
  for (const n of viewpoints) {
    const info = db
      .prepare('UPDATE OR IGNORE entity_names SET perspective_id = $c WHERE id = $id')
      .run({ c: canonicalId, id: n.id });
    if (info.changes === 0) continue;
    writeAudit(db, actor, { action: 'UPDATE', tableName: 'entity_names', rowId: String(n.id), reason });
    repointed.push({ t: 'namep', id: n.id });
  }

  const ancestors = (start: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let at: number | undefined = start; at !== undefined && !seen.has(at);) {
      seen.add(at);
      at = (
        db.prepare('SELECT parent_id FROM occurrence_parents WHERE occurrence_id = ?').get(at) as
          { parent_id: number } | undefined
      )?.parent_id;
      if (at !== undefined) out.push(at);
    }
    return out;
  };
  const upFromKept = ancestors(canonicalId);
  const upFromMerged = ancestors(mergedId);
  if (upFromKept.slice(1).includes(mergedId) || upFromMerged.slice(1).includes(canonicalId)) {
    throw new Error(
      `cannot merge occurrence #${mergedId} into #${canonicalId}: one lies further up the other's chain of larger ` +
        'occurrences. Take it out with set-occurrence-parent first.',
    );
  }

  const parts = db
    .prepare('SELECT occurrence_id FROM occurrence_parents WHERE parent_id = $m')
    .all({ m: mergedId }) as Array<{
    occurrence_id: number;
  }>;
  for (const p of parts) {
    if (p.occurrence_id === canonicalId) {
      db.prepare('DELETE FROM occurrence_parents WHERE occurrence_id = $o').run({ o: p.occurrence_id });
      dropped.push({ t: 'opart', occurrence_id: p.occurrence_id, parent_id: mergedId });
    } else {
      db.prepare('UPDATE occurrence_parents SET parent_id = $c WHERE occurrence_id = $o').run({
        c: canonicalId,
        o: p.occurrence_id,
      });
      repointed.push({ t: 'opart', occurrence_id: p.occurrence_id });
    }
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'occurrence_parents',
      rowId: String(p.occurrence_id),
      reason,
    });
  }
  const own = db.prepare('SELECT parent_id FROM occurrence_parents WHERE occurrence_id = $m').get({ m: mergedId }) as
    { parent_id: number } | undefined;
  if (own) {
    const keptHasParent = db
      .prepare('SELECT 1 FROM occurrence_parents WHERE occurrence_id = $c')
      .get({ c: canonicalId });
    db.prepare('DELETE FROM occurrence_parents WHERE occurrence_id = $m').run({ m: mergedId });
    if (!keptHasParent && own.parent_id !== canonicalId) {
      db.prepare(
        `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES ($c, $p, $a, $t)`,
      ).run({ c: canonicalId, p: own.parent_id, a: actor, t: nowIso() });
      repointed.push({ t: 'oown', parent_id: own.parent_id });
    } else {
      dropped.push({ t: 'oown', parent_id: own.parent_id });
    }
    writeAudit(db, actor, { action: 'UPDATE', tableName: 'occurrence_parents', rowId: String(mergedId), reason });
  }
}
export function mergeEntity(input: MergeEntityInput, actor: string): MergeEntityResult {
  const mergedId = requirePositiveInteger('merged_id', input.mergedId);
  const canonicalId = requirePositiveInteger('canonical_id', input.canonicalId);
  if (mergedId === canonicalId) throw new Error('cannot self-merge an entity');
  const reason = input.reason ?? 'merge-entity';

  const db = getWritableDb();
  const txn = db.transaction((): MergeEntityResult => {
    const merged = getEntity(db, mergedId);
    const canon = getEntity(db, canonicalId);
    if (!merged) throw new Error(`entity#${mergedId} not found`);
    if (!canon) throw new Error(`entity#${canonicalId} not found`);
    if (merged.type !== canon.type)
      throw new Error(`type mismatch: entity#${mergedId} is ${merged.type}, entity#${canonicalId} is ${canon.type}`);
    if (merged.merged_into !== null)
      throw new Error(`entity#${mergedId} is already merged into #${merged.merged_into}`);
    if (canon.merged_into !== null)
      throw new Error(
        `entity#${canonicalId} is already merged into #${canon.merged_into} (merge into the canonical instead)`,
      );
    const inbound = db
      .prepare(`SELECT id FROM entities WHERE merged_into = $m ORDER BY id LIMIT 1`)
      .get({ m: mergedId }) as { id: number } | undefined;
    if (inbound)
      throw new Error(
        `entity#${mergedId} is already the canonical of entity#${inbound.id}; ` +
          `unmerge that pair first, or merge into #${mergedId} instead`,
      );

    const repointed: unknown[] = [];
    const dropped: unknown[] = [];

    repointStatementLayer(db, actor, mergedId, canonicalId, repointed, dropped);

    const canonAliases = parseStringArray(canon.aliases);
    const mergedStrippedName = merged.display_name.replace(SUFFIX_STRIP, '');
    const candidates = [...parseStringArray(merged.aliases), merged.canonical_name, mergedStrippedName];
    const folded: string[] = [];
    for (const candidate of candidates) {
      const a = foldableMergeAlias(candidate, merged.type);
      if (a && a !== canon.canonical_name && !canonAliases.includes(a) && !folded.includes(a)) folded.push(a);
    }
    if (folded.length > 0) {
      const newAliases = JSON.stringify([...canonAliases, ...folded]);
      const oldAliases = canon.aliases;
      db.prepare(`UPDATE entities SET aliases = $a, last_updated = $now WHERE id = $id`).run({
        a: newAliases,
        now: nowIso(),
        id: canonicalId,
      });
      writeAudit(db, actor, {
        action: 'UPDATE',
        tableName: 'entities',
        rowId: String(canonicalId),
        reason: `merge-fold-aliases from #${mergedId}`,
        oldValues: JSON.stringify({ aliases: oldAliases }),
        newValues: JSON.stringify({ aliases: newAliases }),
      });
    }

    const newDisplay = `${mergedStrippedName}［已并入#${canonicalId}］`;
    db.prepare(`UPDATE entities SET merged_into = $c, display_name = $dn, last_updated = $now WHERE id = $id`).run({
      c: canonicalId,
      dn: newDisplay,
      now: nowIso(),
      id: mergedId,
    });
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'entities',
      rowId: String(mergedId),
      reason,
      oldValues: JSON.stringify({ merged_into: null, display_name: merged.display_name }),
      newValues: JSON.stringify({ merged_into: canonicalId, display_name: newDisplay }),
    });

    const ins = db
      .prepare(
        `INSERT INTO entity_merges
           (merged_entity_id, canonical_entity_id, repointed, dropped, folded_aliases, actor, reason, merged_at)
         VALUES ($m, $c, $rp, $dr, $fa, $actor, $reason, $now)`,
      )
      .run({
        m: mergedId,
        c: canonicalId,
        rp: JSON.stringify(repointed),
        dr: JSON.stringify(dropped),
        fa: JSON.stringify(folded),
        actor,
        reason,
        now: nowIso(),
      });
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'entity_merges',
      rowId: String(ins.lastInsertRowid),
      reason,
      newValues: JSON.stringify({ merged_entity_id: mergedId, canonical_entity_id: canonicalId }),
    });

    return { message: `Merged entity#${mergedId} → entity#${canonicalId} (ledger #${ins.lastInsertRowid})` };
  });

  return txn();
}

export interface UnmergeEntityInput {
  mergeId: number;
  reason?: string;
}

export function unmergeEntity(input: UnmergeEntityInput, actor: string): MergeEntityResult {
  const mergeId = requirePositiveInteger('merge_id', input.mergeId);
  const reason = input.reason ?? 'unmerge-entity';
  const db = getWritableDb();

  const txn = db.transaction((): MergeEntityResult => {
    const led = db.prepare(`SELECT * FROM entity_merges WHERE id = $id`).get({ id: mergeId }) as
      | {
          id: number;
          merged_entity_id: number;
          canonical_entity_id: number;
          repointed: string;
          dropped: string;
          folded_aliases: string;
          reversed_at: string | null;
        }
      | undefined;
    if (!led) throw new Error(`entity_merges#${mergeId} not found`);
    if (led.reversed_at !== null) throw new Error(`entity_merges#${mergeId} is already reversed`);

    const mergedId = led.merged_entity_id;
    const canonicalId = led.canonical_entity_id;
    const merged = getEntity(db, mergedId);
    const canon = getEntity(db, canonicalId);
    if (!merged || !canon) throw new Error(`merge endpoints missing for entity_merges#${mergeId}`);
    if (merged.merged_into !== canonicalId)
      throw new Error(`entity#${mergedId} is no longer a tombstone of #${canonicalId}; resolve outer merges first`);

    const repointed = JSON.parse(led.repointed) as Array<Record<string, unknown>>;
    const dropped = JSON.parse(led.dropped) as Array<Record<string, unknown>>;
    const folded = JSON.parse(led.folded_aliases) as string[];

    const revived = merged.display_name.replace(SUFFIX_STRIP, '');
    db.prepare(`UPDATE entities SET merged_into = NULL, display_name = $dn, last_updated = $now WHERE id = $id`).run({
      dn: revived,
      now: nowIso(),
      id: mergedId,
    });
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'entities',
      rowId: String(mergedId),
      reason,
      oldValues: JSON.stringify({ merged_into: canonicalId, display_name: merged.display_name }),
      newValues: JSON.stringify({ merged_into: null, display_name: revived }),
    });

    if (folded.length > 0) {
      const cur = parseStringArray(canon.aliases);
      const next = cur.filter((a) => !folded.includes(a));
      const nextJson = next.length > 0 ? JSON.stringify(next) : null;
      db.prepare(`UPDATE entities SET aliases = $a, last_updated = $now WHERE id = $id`).run({
        a: nextJson,
        now: nowIso(),
        id: canonicalId,
      });
      writeAudit(db, actor, {
        action: 'UPDATE',
        tableName: 'entities',
        rowId: String(canonicalId),
        reason: `unmerge-unfold-aliases (#${mergedId})`,
        oldValues: JSON.stringify({ aliases: canon.aliases }),
        newValues: JSON.stringify({ aliases: nextJson }),
      });
    }

    for (const r of repointed) {
      if (r.t === 'stmt') {
        const cols = (r.cols as string[]).filter((c) => (STATEMENT_ENTITY_COLUMNS as readonly string[]).includes(c));
        db.prepare(`UPDATE statements SET ${cols.map((c) => `${c} = $m`).join(', ')} WHERE id = $id`).run({
          m: mergedId,
          id: r.id,
        });
        writeAudit(db, actor, { action: 'UPDATE', tableName: 'statements', rowId: String(r.id), reason });
      } else if (r.t === 'name' || r.t === 'namep') {
        const col = r.t === 'name' ? 'entity_id' : 'perspective_id';
        db.prepare(`UPDATE entity_names SET ${col} = $m WHERE id = $id`).run({ m: mergedId, id: r.id });
        writeAudit(db, actor, { action: 'UPDATE', tableName: 'entity_names', rowId: String(r.id), reason });
      } else if (r.t === 'opart') {
        db.prepare('UPDATE occurrence_parents SET parent_id = $m WHERE occurrence_id = $o').run({
          m: mergedId,
          o: r.occurrence_id,
        });
        writeAudit(db, actor, {
          action: 'UPDATE',
          tableName: 'occurrence_parents',
          rowId: String(r.occurrence_id),
          reason,
        });
      } else if (r.t === 'oown') {
        db.prepare('DELETE FROM occurrence_parents WHERE occurrence_id = $c AND parent_id = $p').run({
          c: canonicalId,
          p: r.parent_id,
        });
        db.prepare(
          `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES ($m, $p, $a, $t)`,
        ).run({ m: mergedId, p: r.parent_id, a: actor, t: nowIso() });
        writeAudit(db, actor, { action: 'UPDATE', tableName: 'occurrence_parents', rowId: String(mergedId), reason });
      }
    }

    for (const d of dropped) {
      if (d.t === 'opart' || d.t === 'oown') {
        const occurrence = d.t === 'opart' ? d.occurrence_id : mergedId;
        const parent = d.t === 'opart' ? mergedId : d.parent_id;
        db.prepare(
          `INSERT OR REPLACE INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at)
           VALUES ($o, $p, $a, $t)`,
        ).run({ o: occurrence, p: parent, a: actor, t: nowIso() });
        writeAudit(db, actor, {
          action: 'INSERT',
          tableName: 'occurrence_parents',
          rowId: String(occurrence),
          reason: `unmerge-restore dropped occurrence parent`,
        });
      }
    }

    const seen = new Set<number>();
    for (let at: number | undefined = mergedId; at !== undefined && !seen.has(at);) {
      seen.add(at);
      at = (
        db.prepare('SELECT parent_id FROM occurrence_parents WHERE occurrence_id = ?').get(at) as
          { parent_id: number } | undefined
      )?.parent_id;
      if (at === mergedId) {
        throw new Error(
          `cannot unmerge entity#${mergedId}: putting its occurrence rows back would place it inside one of its own ` +
            'parts. Take the part out with set-occurrence-parent first.',
        );
      }
    }

    db.prepare(`UPDATE entity_merges SET reversed_at = $now WHERE id = $id`).run({ now: nowIso(), id: mergeId });
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'entity_merges',
      rowId: String(mergeId),
      reason,
      newValues: JSON.stringify({ reversed_at: 'set' }),
    });

    return { message: `Unmerged entity#${mergedId} ← entity#${canonicalId} (ledger #${mergeId} reversed)` };
  });

  return txn();
}

type MergesOp = (argv: string[], actor: string) => { message: string };
export const MERGES_OPS: Record<string, MergesOp> = {
  'merge-entity': (argv, actor) =>
    mergeEntity(
      {
        mergedId: Number(argvAt(argv, 0, 'merged_id')),
        canonicalId: Number(argvAt(argv, 1, 'canonical_id')),
        reason: argv[2] || undefined,
      },
      actor,
    ),
  'unmerge-entity': (argv, actor) =>
    unmergeEntity({ mergeId: Number(argvAt(argv, 0, 'merge_ledger_id')), reason: argv[1] || undefined }, actor),
};
