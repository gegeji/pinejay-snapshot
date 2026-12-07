import { getReadonlyDb } from './connection.js';

export const LINKABLE_ENTITY_TYPES: readonly string[] = ['person', 'group', 'organization', 'occurrence'];

const MAX_MERGE_HOPS = 16;

export interface LinkedEntityAnswer {
  readonly id: number;
  readonly type: string;
  readonly displayName: string;
  readonly live: boolean;
}

interface EntityRow {
  id: number;
  type: string;
  display_name: string;
  merged_into: number | null;
}

export function resolveLinkedEntities(ids: readonly number[]): Map<number, LinkedEntityAnswer | null> {
  const db = getReadonlyDb();
  const byId = db.prepare('SELECT id, type, display_name, merged_into FROM entities WHERE id = ?');
  const live = db.prepare(
    `SELECT 1 FROM statements WHERE retracted_at IS NULL
       AND (subject_id = ? OR object_id = ? OR occurrence_id = ? OR holder_id = ?) LIMIT 1`,
  );
  const answers = new Map<number, LinkedEntityAnswer | null>();
  for (const requested of new Set(ids)) {
    let row = byId.get(requested) as EntityRow | undefined;
    for (let hop = 0; row && row.merged_into !== null && hop < MAX_MERGE_HOPS; hop += 1) {
      row = byId.get(row.merged_into) as EntityRow | undefined;
    }
    if (!row || row.merged_into !== null) {
      answers.set(requested, null);
      continue;
    }
    answers.set(requested, {
      id: row.id,
      type: row.type,
      displayName: row.display_name,
      live: !!live.get(row.id, row.id, row.id, row.id),
    });
  }
  return answers;
}

export function idsMergedInto(entityId: number): number[] {
  const db = getReadonlyDb();
  const children = db.prepare('SELECT id FROM entities WHERE merged_into = ?');
  const found = new Set<number>([entityId]);
  const queue = [entityId];
  while (queue.length > 0 && found.size < 1000) {
    const next = queue.shift()!;
    for (const { id } of children.all(next) as { id: number }[]) {
      if (!found.has(id)) {
        found.add(id);
        queue.push(id);
      }
    }
  }
  return [...found];
}
