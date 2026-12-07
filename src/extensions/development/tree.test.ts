import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkStore } from './store.js';
import { childProgress, childSegment } from './tree.js';
import type { NewWorkItem } from './types.js';

const item = (id: string, extra: Partial<NewWorkItem> = {}): NewWorkItem => ({
  id,
  title: `title ${id}`,
  kind: 'feature',
  module: 'workflow',
  purpose: 'group related work',
  impact: 'related work is scattered',
  description: 'tree test item',
  acceptance: ['works'],
  ...extra,
});
const mainline = (id: string, extra: Partial<NewWorkItem> = {}) =>
  item(id, { kind: 'mainline', authorizedBy: 'user set this goal', ...extra });

let directory: string;
let file: string;
let store: WorkStore;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-tree-'));
  file = path.join(directory, 'items.sqlite');
  store = new WorkStore(file);
});
afterEach(() => {
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function threeLevels() {
  store.create(mainline('ML'));
  store.create(item('MID', { parent: 'ML' }));
  store.create(item('LEAF', { parent: 'MID' }));
}

describe('item tree', () => {
  it('reads the root mainline through every level and refuses a fourth level', () => {
    threeLevels();
    expect(store.get('LEAF').item).toMatchObject({ parent: 'MID', mainline: 'ML' });
    expect(store.list().find((entry) => entry.id === 'LEAF')).toMatchObject({ parent: 'MID', mainline: 'ML' });
    expect(() => store.create(item('DEEP', { parent: 'LEAF' }))).toThrow('at most 3 levels');
    store.create(item('OTHER', { parent: 'ML' }));
    expect(() => store.setParent('MID', 'OTHER', 'move')).toThrow('at most 3 levels');
    expect(
      store
        .mainlines()
        .mainlines[0].members.map((member) => member.id)
        .sort(),
    ).toEqual(['LEAF', 'MID', 'OTHER']);
  });

  it('refuses loops and closed parents, and records each move in the history', () => {
    threeLevels();
    expect(() => store.setParent('MID', 'LEAF', 'loop')).toThrow('its own child');
    expect(() => store.setParent('MID', 'MID', 'self')).toThrow('under itself');
    store.create(item('GONE'));
    store.transition('GONE', 'withdrawn', 'not needed', undefined, 'obsolete');
    expect(() => store.setParent('LEAF', 'GONE', 'move')).toThrow('hang the item under an open item');
    const moved = store.setParent('LEAF', 'ML', 'regroup');
    expect(moved).toMatchObject({ parent: 'ML', mainline: 'ML', reason: 'regroup' });
    const [latest] = store.historyEntries('LEAF', { limit: 1 }).items;
    expect(latest.changed).toContain('parent');
    expect(store.setParent('LEAF', null, 'own item').parent).toBeUndefined();
    expect(store.get('LEAF').item.mainline).toBeUndefined();
  });

  it('moves open children up one level when their parent is withdrawn', () => {
    threeLevels();
    store.create(item('DONE-LATER', { parent: 'MID' }));
    store.transition('DONE-LATER', 'withdrawn', 'dropped', undefined, 'abandoned');
    store.transition('MID', 'withdrawn', 'split differently', undefined, 'obsolete');
    expect(store.get('LEAF').item).toMatchObject({ parent: 'ML', mainline: 'ML' });
    expect(store.get('DONE-LATER').item.parent).toBe('MID');
    store.transition('ML', 'withdrawn', 'goal dropped', 'user');
    expect(store.get('LEAF').item.parent).toBeUndefined();
  });

  it('closes a mainline only once nothing below is open, withdrawing or moving what is', () => {
    threeLevels();
    expect(() => store.transition('ML', 'done', 'finished', 'user')).toThrow('still has open child items: LEAF, MID');
    expect(() => store.closeParent('ML', { children: 'keep', by: 'owner' })).toThrow('still has open child items');
    store.create(mainline('NEXT'));
    const moved = store.closeParent('ML', { children: 'move', moveTo: 'NEXT', by: 'owner' });
    expect(moved.item).toMatchObject({ status: 'done', authorizedBy: 'Closed by owner on the website' });
    expect(store.get('MID').item).toMatchObject({ parent: 'NEXT', mainline: 'NEXT' });
    expect(store.get('LEAF').item).toMatchObject({ parent: 'MID', mainline: 'NEXT' });
    const closed = store.closeParent('NEXT', { children: 'withdraw', by: 'owner' });
    expect(closed.item.status).toBe('done');
    expect(store.get('MID').item).toMatchObject({
      status: 'withdrawn',
      parent: 'NEXT',
      withdrawal: { kind: 'abandoned' },
    });
    expect(store.get('LEAF').item).toMatchObject({ status: 'withdrawn', parent: 'MID' });
    expect(() => store.closeParent('MID', { children: 'keep', by: 'owner' })).toThrow('not a mainline');
  });

  it('withdraws a duplicate only with the repeated item named in the reason', () => {
    store.create(item('FIRST'));
    store.create(item('AGAIN'));
    expect(() => store.transition('AGAIN', 'withdrawn', 'same thing', undefined, 'duplicate')).toThrow(
      'names the item it repeats',
    );
    expect(store.transition('AGAIN', 'withdrawn', 'same as FIRST', undefined, 'duplicate').withdrawal).toMatchObject({
      kind: 'duplicate',
    });
  });

  it('reads records that name a mainline as their parent, migrates them after a backup and can write them back', () => {
    store.create(mainline('ML'));
    store.create(item('OLD'));
    store.create(item('SUB'));
    store.close();
    const db = new Database(file);
    const legacy = (id: string, fields: Record<string, string>) => {
      const row = db.prepare('SELECT payload FROM work_items WHERE id=?').get(id) as { payload: string };
      db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(
        JSON.stringify({ ...JSON.parse(row.payload), ...fields }),
        id,
      );
    };
    legacy('OLD', { mainline: 'ML' });
    legacy('SUB', { parent: 'OLD' });
    db.close();
    store = new WorkStore(file);
    expect(store.get('OLD').item).toMatchObject({ parent: 'ML', mainline: 'ML' });
    expect(store.get('SUB').item).toMatchObject({ parent: 'OLD', mainline: 'ML' });
    expect(store.parentMigration()).toEqual({ pending: 1, migratedAt: null });
    const result = store.migrateParents({ approvedBy: 'user approved the migration' });
    expect(result).toMatchObject({ pending: 0, moved: 1 });
    expect(fs.existsSync(result.backupPath!)).toBe(true);
    expect(store.migrateParents({ approvedBy: 'again' })).toMatchObject({ moved: 0, backupPath: null });
    const raw = () => {
      const check = new Database(file, { readonly: true });
      try {
        return Object.fromEntries(
          (check.prepare('SELECT id, payload FROM work_items').all() as { id: string; payload: string }[]).map(
            (row) => [row.id, JSON.parse(row.payload) as { parent?: string; mainline?: string }],
          ),
        );
      } finally {
        check.close();
      }
    };
    expect(raw().OLD).toMatchObject({ parent: 'ML' });
    expect(raw().OLD.mainline).toBeUndefined();
    store.setParent('SUB', 'ML', 'flatten');
    expect(raw().SUB.mainline).toBeUndefined();
    store.setParent('SUB', 'OLD', 'back');
    expect(store.revertParentMigration({ approvedBy: 'user rolls back' }).restored).toBe(2);
    expect(raw().OLD).toMatchObject({ parent: 'ML', mainline: 'ML' });
    expect(raw().SUB).toMatchObject({ parent: 'OLD', mainline: 'ML' });
    expect(store.get('SUB').item).toMatchObject({ parent: 'OLD', mainline: 'ML' });

    store.create(mainline('ML2'));
    store.close();
    const old = new Database(file);
    const rewrite = (id: string, change: (payload: Record<string, unknown>) => void) => {
      const row = old.prepare('SELECT payload FROM work_items WHERE id=?').get(id) as { payload: string };
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      change(payload);
      old.prepare('UPDATE work_items SET payload=? WHERE id=?').run(JSON.stringify(payload), id);
    };
    rewrite('SUB', (payload) => (payload.mainline = 'ML2'));
    rewrite('OLD', (payload) => delete payload.mainline);
    old.close();
    store = new WorkStore(file);
    expect(store.get('SUB').item).toMatchObject({ parent: 'ML2', mainline: 'ML2' });
    expect(store.get('OLD').item.parent).toBeUndefined();
    store.setParent('SUB', 'ML', 'back');
    expect(raw().SUB).toEqual(expect.not.objectContaining({ revertedMainline: expect.anything() }));
  });

  it('keeps an older client amend from moving an item when it sends the mainline it read', () => {
    threeLevels();
    expect(store.assignMainline('LEAF', 'ML', 'older client').parent).toBe('MID');
    const read = store.get('LEAF').item;
    const amended = store.amend('LEAF', { ...item('LEAF'), mainline: read.mainline }, 'retitle');
    expect(amended.parent).toBe('MID');
    expect(store.amend('LEAF', { ...item('LEAF'), parent: 'ML' }, 'regroup').parent).toBe('ML');
  });
});

describe('child progress', () => {
  it('splits merged-before-review from waiting and orders the segments as the bar draws them', () => {
    expect(childSegment({ stage: 'follow-up', flags: ['merged-unverified'] })).toBe('merged-unverified');
    expect(childSegment({ stage: 'mergeable' })).toBe('waiting');
    expect(childSegment({ stage: 'deferred' })).toBe('todo');
    const progress = childProgress([
      { stage: 'done' },
      { stage: 'review', flags: ['sent-back'] },
      { stage: 'withdrawn' },
      { stage: 'todo' },
    ]);
    expect(progress).toEqual({
      total: 4,
      counts: { done: 1, review: 1, 'merged-unverified': 0, waiting: 0, todo: 1, withdrawn: 1 },
    });
  });
});
