/**
 * Read-only preview of the transient Chronicle run-session lifecycle.
 *
 * Prints what the daily host-sweep job would close and delete, per group, with
 * byte counts and the oldest and newest candidate. It opens the central DB and
 * every session database read-only and changes nothing; the host-sweep job is
 * the only executor. A standalone process cannot see the Host's in-memory
 * container map, so this preview relies on `sessions.container_status` alone.
 *
 * Usage: pnpm exec tsx scripts/transient-run-sessions.ts [--json] [--retention-days=7]
 */
import { planTransientRunSessions, TRANSIENT_RUN_RETENTION_DAYS } from '../src/core/session/transient-run-sessions.js';
import { openCentralDb } from './lib/central-db.js';

const args = process.argv.slice(2);
const retentionArg = args.find((arg) => arg.startsWith('--retention-days='));
const retentionDays = retentionArg ? Number(retentionArg.split('=')[1]) : TRANSIENT_RUN_RETENTION_DAYS;
if (!Number.isFinite(retentionDays) || retentionDays < 1) throw new Error('--retention-days must be >= 1');

openCentralDb({ readonly: true });
const plan = planTransientRunSessions({
  now: new Date(),
  retentionDays,
  measureBytes: true,
  isContainerRunning: () => false,
});

interface Summary {
  sessions: number;
  bytes: number;
  oldestFinishedAt: string | null;
  newestFinishedAt: string | null;
}
const summary = new Map<string, Summary>();
for (const item of plan) {
  const key = `${item.agentGroupId}\t${item.action}\t${item.action === 'keep' ? item.reason : ''}`;
  const entry = summary.get(key) ?? { sessions: 0, bytes: 0, oldestFinishedAt: null, newestFinishedAt: null };
  entry.sessions++;
  entry.bytes += item.bytes ?? 0;
  if (item.finishedAt) {
    if (!entry.oldestFinishedAt || item.finishedAt < entry.oldestFinishedAt) entry.oldestFinishedAt = item.finishedAt;
    if (!entry.newestFinishedAt || item.finishedAt > entry.newestFinishedAt) entry.newestFinishedAt = item.finishedAt;
  }
  summary.set(key, entry);
}

if (args.includes('--json')) {
  console.log(JSON.stringify({ retentionDays, items: plan }, null, 2));
} else {
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(2);
  console.log(`retention ${retentionDays} days, ${plan.length} transient run sessions`);
  console.log('group\taction\treason\tsessions\tGB\toldest finished\tnewest finished');
  for (const [key, entry] of [...summary.entries()].sort()) {
    console.log(
      `${key}\t${entry.sessions}\t${gb(entry.bytes)}\t${entry.oldestFinishedAt ?? '-'}\t${entry.newestFinishedAt ?? '-'}`,
    );
  }
  const deleteBytes = plan.filter((item) => item.action === 'delete').reduce((sum, item) => sum + (item.bytes ?? 0), 0);
  console.log(
    `would delete ${plan.filter((item) => item.action === 'delete').length} directories, ${gb(deleteBytes)} GB`,
  );
}
