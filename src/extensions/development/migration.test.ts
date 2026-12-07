import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { migrateLegacy } from './migration.js';
import type { NewWorkItem, WorkItem } from './types.js';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));
it('imports open topics idempotently without overwriting an existing item', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-migration-'));
  temporary.push(root);
  fs.mkdirSync(path.join(root, 'coordination'));
  fs.writeFileSync(
    path.join(root, 'coordination/topics.json'),
    JSON.stringify({
      topics: [
        { slug: 'remaining', status: 'active', plan: 'docs/plan.md', scope: [] },
        { slug: 'old', status: 'closed' },
      ],
    }),
  );
  const items = new Map<string, NewWorkItem>();
  const store = {
    markMigrated() {},
    importItem(input: NewWorkItem): WorkItem {
      if (!items.has(input.id!)) items.set(input.id!, input);
      return items.get(input.id!) as WorkItem;
    },
  };
  migrateLegacy(store, root);
  items.get('WF-remaining')!.title = 'Owner correction';
  migrateLegacy(store, root);
  expect([...items.keys()]).toEqual(['WF-remaining']);
  expect(items.get('WF-remaining')!.title).toBe('Owner correction');
  expect(items.get('WF-remaining')!.sources).toContain('docs/plan.md');
  expect(items.get('WF-remaining')).not.toHaveProperty('status');
});
