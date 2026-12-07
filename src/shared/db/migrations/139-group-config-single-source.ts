import type Database from 'better-sqlite3';

import {
  applyGroupConfigCutover,
  cutoverWorkspaceRoot,
  removeGroupContainerJsonFiles,
  type CutoverPlan,
} from '../group-config-cutover.js';

import type { Migration } from './index.js';

let committed: { workspaceRoot: string | null; plan: CutoverPlan } | null = null;

export const migration139MoveContainerJsonIntoGroupConfig: Migration = {
  version: 139,
  name: 'group-config-single-source',
  up(db: Database.Database) {
    const groups = (db.prepare('SELECT COUNT(*) AS n FROM agent_groups').get() as { n: number }).n;
    const workspaceRoot = cutoverWorkspaceRoot();
    if (groups > 0 && !workspaceRoot) {
      throw new Error(
        'Migration 139 needs the workspace root to carry container.json settings over; start the Host, which provides it',
      );
    }
    committed = { workspaceRoot, plan: applyGroupConfigCutover(db, workspaceRoot) };
  },
  afterCommit() {
    if (!committed) return;
    removeGroupContainerJsonFiles(committed.workspaceRoot, committed.plan);
    committed = null;
  },
};
