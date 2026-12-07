#!/usr/bin/env tsx
/**
 * Reclaim the mechanically rebuildable parts of every per-session Codex home.
 *
 * Codex assumes one home per machine and materializes the OpenAI curated
 * plugin marketplace into whichever CODEX_HOME it starts in.
 *
 * Only RECLAIMABLE_DIRS are removed, all of which Codex rebuilds from network
 * or config on demand; transcripts, logs, databases, auth.json, config.toml
 * and skill links are untouched. A path this installation currently has
 * bind-mounted is refused, and an unavailable container control plane counts
 * as "cannot prove safety". Nothing is deleted without --apply.
 *
 * Usage:
 *   pnpm exec tsx scripts/reclaim-codex-cache.ts            # dry run, prints the plan
 *   pnpm exec tsx scripts/reclaim-codex-cache.ts --apply    # actually delete
 *   pnpm exec tsx scripts/reclaim-codex-cache.ts --json     # machine-readable plan
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { DATA_DIR } from '../src/shared/config.js';
import { listMountedHostPathsForInstall } from '../src/core/container/container-runtime.js';
import { readRequiredInstallId } from '../src/shared/installation/install-id.js';
import { sessionsBaseDir } from '../src/core/session/session-manager.js';

const RECLAIMABLE_DIRS = ['plugins', '.tmp', 'cache'] as const;

interface SessionPlan {
  agentGroupId: string;
  sessionId: string;
  codexDir: string;
  targets: Array<{ dir: string; bytes: number }>;
  bytes: number;
}

interface ReclaimPlan {
  scannedHomes: number;
  skippedMounted: number;
  sessions: SessionPlan[];
  totalBytes: number;
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      try {
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) continue;
        total += stat.size;
      } catch {
        continue;
      }
    }
  }
  return total;
}

function isUnderAnyMount(codexDir: string, mountedPaths: readonly string[]): boolean {
  const normalized = codexDir.replace(/\/+$/, '');
  return mountedPaths.some((mounted) => normalized === mounted || normalized.startsWith(`${mounted}/`));
}

export function buildReclaimPlan(sessionsRoot: string, mountedPaths: readonly string[]): ReclaimPlan {
  const plan: ReclaimPlan = { scannedHomes: 0, skippedMounted: 0, sessions: [], totalBytes: 0 };
  if (!fs.existsSync(sessionsRoot)) return plan;

  for (const groupEntry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!groupEntry.isDirectory()) continue;
    const groupDir = path.join(sessionsRoot, groupEntry.name);
    for (const sessionEntry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionPath = path.join(groupDir, sessionEntry.name);
      const codexDir = path.join(sessionPath, 'codex');
      if (!fs.existsSync(codexDir)) continue;
      plan.scannedHomes += 1;

      if (isUnderAnyMount(sessionPath, mountedPaths) || isUnderAnyMount(codexDir, mountedPaths)) {
        plan.skippedMounted += 1;
        continue;
      }

      const targets: SessionPlan['targets'] = [];
      let bytes = 0;
      for (const name of RECLAIMABLE_DIRS) {
        const target = path.join(codexDir, name);
        if (!fs.existsSync(target)) continue;
        const size = dirSizeBytes(target);
        targets.push({ dir: target, bytes: size });
        bytes += size;
      }
      if (targets.length === 0) continue;

      plan.sessions.push({
        agentGroupId: groupEntry.name,
        sessionId: sessionEntry.name,
        codexDir,
        targets,
        bytes,
      });
      plan.totalBytes += bytes;
    }
  }

  plan.sessions.sort((a, b) => b.bytes - a.bytes);
  return plan;
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function applyPlan(plan: ReclaimPlan): { removed: number; failures: Array<{ dir: string; error: string }> } {
  const failures: Array<{ dir: string; error: string }> = [];
  let removed = 0;
  for (const session of plan.sessions) {
    for (const target of session.targets) {
      const expected = RECLAIMABLE_DIRS.map((name) => path.join(session.codexDir, name));
      if (!expected.includes(target.dir)) {
        failures.push({ dir: target.dir, error: 'refused: not a declared reclaimable directory' });
        continue;
      }
      try {
        fs.rmSync(target.dir, { recursive: true, force: true });
        removed += 1;
      } catch (err) {
        failures.push({ dir: target.dir, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return { removed, failures };
}

function main(): void {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const asJson = argv.includes('--json');

  let mountedPaths: string[];
  try {
    const installId = readRequiredInstallId(path.join(DATA_DIR, 'install-id'));
    mountedPaths = listMountedHostPathsForInstall(installId);
  } catch (err) {
    console.error(
      `Cannot enumerate this installation's mounted paths, so nothing can be proven unmounted: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    process.exitCode = 1;
    return;
  }

  const plan = buildReclaimPlan(sessionsBaseDir(), mountedPaths);

  if (asJson) {
    console.log(JSON.stringify({ ...plan, applied: apply }, null, 2));
  } else {
    console.log(`codex homes scanned:      ${plan.scannedHomes}`);
    console.log(`skipped (mounted live):   ${plan.skippedMounted}`);
    console.log(`sessions with reclaimable: ${plan.sessions.length}`);
    console.log(`reclaimable total:        ${formatGiB(plan.totalBytes)}`);
    console.log('');
    for (const session of plan.sessions.slice(0, 15)) {
      console.log(`  ${formatGiB(session.bytes).padStart(10)}  ${session.agentGroupId}/${session.sessionId}`);
    }
    if (plan.sessions.length > 15) console.log(`  … and ${plan.sessions.length - 15} more`);
  }

  if (!apply) {
    console.log('');
    console.log('Dry run. Nothing was deleted. Re-run with --apply to reclaim.');
    return;
  }

  const result = applyPlan(plan);
  console.log('');
  console.log(`removed ${result.removed} directories, reclaimed ${formatGiB(plan.totalBytes)}`);
  for (const failure of result.failures) {
    console.error(`  FAILED ${failure.dir}: ${failure.error}`);
  }
  if (result.failures.length > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('reclaim-codex-cache.ts')) {
  main();
}
