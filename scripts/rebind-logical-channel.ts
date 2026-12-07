#!/usr/bin/env tsx
/**
 * Bind endpoints to a logical channel, or put a backup back.
 *
 * Preview by default; nothing is written without --apply:
 *   pnpm exec tsx scripts/rebind-logical-channel.ts --channel <logical-channel-id> --role primary|secondary \
 *     --channel-type telegram --platform-id <platform id> [--thread-id <thread id>]... [--no-thread]
 *   ... --apply
 *   pnpm exec tsx scripts/rebind-logical-channel.ts --replay <backup.json> [--apply]
 *
 * --thread-id may repeat; --no-thread adds the endpoint without a thread. With
 * --apply the current bindings of every named endpoint are saved first under
 * the state directory, and the file path is printed; --replay restores them.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { DATA_DIR } from '../src/shared/config.js';
import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import {
  applyRebind,
  backupEndpoints,
  describeEndpoint,
  planRebind,
  replayBackup,
  type BindingBackup,
  type BindingEndpoint,
} from '../src/extensions/logical-channel-switch/rebind.js';
import type { LogicalChannelBindingRole } from '../src/shared/types.js';

function values(flag: string): string[] {
  const out: string[] = [];
  process.argv.forEach((arg, index) => {
    if (arg === flag && process.argv[index + 1] !== undefined) out.push(process.argv[index + 1]);
  });
  return out;
}

function one(flag: string): string | undefined {
  const all = values(flag);
  if (all.length > 1) throw new Error(`${flag} given more than once`);
  return all[0];
}

function backupPath(now: Date): string {
  const dir = path.join(DATA_DIR, 'maintenance', 'logical-channel-bindings');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `before-${now.toISOString().replace(/[:.]/g, '-')}.json`);
}

function main(): number {
  const apply = process.argv.includes('--apply');
  const db = initDb(path.join(DATA_DIR, 'v2.db'));
  try {
    runMigrations(db);
    const replay = one('--replay');
    if (replay) {
      const backup = JSON.parse(fs.readFileSync(replay, 'utf8')) as BindingBackup;
      for (const entry of backup.entries) {
        const was = entry.binding ? `${entry.binding.logical_channel_id} (${entry.binding.role})` : 'no binding';
        console.log(`${describeEndpoint(entry.endpoint)} -> ${was}`);
      }
      if (!apply) {
        console.log('Preview only. Add --apply to restore these bindings.');
        return 0;
      }
      replayBackup(backup);
      console.log('Restored.');
      return 0;
    }

    const logicalChannelId = one('--channel');
    const role = one('--role') as LogicalChannelBindingRole | undefined;
    const channelType = one('--channel-type');
    const platformId = one('--platform-id');
    if (!logicalChannelId || !role || !channelType || !platformId) {
      console.error('Need --channel, --role, --channel-type and --platform-id, or --replay <file>.');
      return 2;
    }
    const threads: Array<string | null> = values('--thread-id');
    if (process.argv.includes('--no-thread')) threads.push(null);
    if (threads.length === 0) {
      console.error('Name the endpoint thread with --thread-id <id> or --no-thread.');
      return 2;
    }
    const endpoints: BindingEndpoint[] = threads.map((threadId) => ({ channelType, platformId, threadId }));
    const result = planRebind({ logicalChannelId, role, endpoints });
    if (!result.ok) {
      console.error(result.error);
      return 1;
    }
    const { plan } = result;
    console.log(`Logical channel ${plan.logicalChannelId} (agent group ${plan.agentGroupId}), role ${plan.role}`);
    if (plan.primaryBefore) {
      console.log(
        `Current primary: ${describeEndpoint({
          channelType: plan.primaryBefore.channel_type,
          platformId: plan.primaryBefore.platform_id,
          threadId: plan.primaryBefore.thread_id,
        })}`,
      );
    }
    for (const step of plan.steps) {
      const was = step.before ? `${step.before.logical_channel_id} (${step.before.role})` : 'no binding';
      console.log(`${describeEndpoint(step.endpoint)}: ${was} -> ${step.action}`);
    }
    if (!apply) {
      console.log('Preview only. Add --apply to write.');
      return 0;
    }
    const now = new Date();
    const file = backupPath(now);
    fs.writeFileSync(file, `${JSON.stringify(backupEndpoints(endpoints, now), null, 2)}\n`, { mode: 0o600 });
    console.log(`Backup: ${file}`);
    applyRebind(plan, now);
    console.log(`Written. Undo with: pnpm exec tsx scripts/rebind-logical-channel.ts --replay ${file} --apply`);
    return 0;
  } finally {
    closeDb();
  }
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
