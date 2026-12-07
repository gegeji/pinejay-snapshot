import fs from 'node:fs';
import path from 'node:path';

import { getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { resolveGroupFolderPath } from '../../shared/groups-host/group-folder.js';
import { log } from '../../shared/log.js';
import type { AgentGroup } from '../../shared/types.js';
import { settleAbandonedRuns } from './run-ledger.js';

export const SNAPSHOT_RETENTION_DAYS = 30;

export function pruneReviewSnapshots(groupDir: string, now: Date, retentionDays = SNAPSHOT_RETENTION_DAYS): string[] {
  const root = path.join(groupDir, '.review-snapshot');
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  const removed: string[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (stat.mtimeMs >= cutoff) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  if (removed.length === names.length) fs.rmSync(root, { recursive: true, force: true });
  return removed;
}

export function createSnapshotPruner(
  listGroups: () => readonly AgentGroup[] = getAllAgentGroups,
  groupDir: (group: AgentGroup) => string = (group) => resolveGroupFolderPath(group.folder),
) {
  let lastGroupId: string | null = null;
  return (now: Date): void => {
    const groups = [...listGroups()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (groups.length === 0) return;
    const next = groups.find((group) => lastGroupId === null || group.id > lastGroupId) ?? groups[0];
    lastGroupId = next.id;
    const removed = pruneReviewSnapshots(groupDir(next), now);
    if (removed.length > 0) log.info('Pruned old review snapshots', { groupId: next.id, count: removed.length });
  };
}

export function createRetrospectiveUpkeep(prune: (now: Date) => void = createSnapshotPruner()) {
  return ({ now }: { now: Date }): void => {
    settleAbandonedRuns(now);
    try {
      prune(now);
    } catch (err) {
      log.warn('Review snapshot prune failed', { err });
    }
  };
}
