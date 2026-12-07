import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pass, warn } from './checks.js';
import { installDataDir } from '../storage/install-paths.js';
import { repoRoot } from './git.js';
import Database from 'better-sqlite3';
import { formatBytes } from '../storage/state-report.js';
import {
  type MigrationManifest,
  buildMigrationManifest,
  copyManifest,
  migrationDestinations,
} from '../storage/migrate.js';
import type { CommandContext } from './commands.js';
import type { WorkflowResult } from './types.js';

export interface StorageMigrateOptions {
  copy?: boolean;
  hash?: boolean;
}

function openCentralDb(root: string): Database.Database {
  return new Database(path.join(installDataDir(root), 'v2.db'), { readonly: true, fileMustExist: true });
}

function readInstallId(root: string): string {
  try {
    return fs.readFileSync(path.join(installDataDir(root), 'install-id'), 'utf8').trim();
  } catch {
    return 'unknown';
  }
}

function publishManifest(root: string, manifest: MigrationManifest): string {
  const dir = path.join(installDataDir(root), 'storage-migration');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `manifest-${manifest.manifestHash.slice(0, 16)}.json`);
  const partial = path.join(dir, `.manifest-${process.pid}.partial`);
  fs.writeFileSync(partial, `${JSON.stringify(manifest, null, 2)}\n`);
  JSON.parse(fs.readFileSync(partial, 'utf8'));
  fs.renameSync(partial, target);
  return target;
}

export function storageMigrate(ctx: CommandContext, options: StorageMigrateOptions = {}): WorkflowResult {
  let root: string;
  try {
    root = repoRoot(ctx.cwd);
  } catch {
    root = ctx.cwd;
  }

  let manifest: MigrationManifest;
  try {
    manifest = buildMigrationManifest({
      checkoutRoot: root,
      installId: readInstallId(root),
      hash: options.hash === true,
    });
  } catch (error) {
    return {
      ok: false,
      severity: 'block',
      reason: `storage-migrate inventory refused: ${error instanceof Error ? error.message : String(error)}`,
      nextAction: 'Add a state-policy category and a report rule for the reported paths, then re-run.',
    };
  }

  const manifestPath = publishManifest(root, manifest);
  const destinations = migrationDestinations(os.homedir());
  const byDestination = Object.entries(manifest.totals.byDestination)
    .sort((a, b) => b[1] - a[1])
    .map(([destination, bytes]) => ({
      destination,
      target: destinations[destination as keyof typeof destinations] || '(regenerated, not copied)',
      bytes: formatBytes(bytes),
    }));

  const details = {
    manifest: path.relative(root, manifestPath),
    manifestHash: manifest.manifestHash,
    files: manifest.totals.files,
    total: formatBytes(manifest.totals.bytes),
    byDestination,
    copied: false,
  };

  if (!options.copy) {
    return warn(
      `storage-migrate inventory: ${manifest.totals.files} file(s), ${formatBytes(manifest.totals.bytes)}`,
      'Re-run with --copy to write the copy. Nothing is moved or deleted by either mode.',
      details,
    );
  }

  const folderToGroupId = new Map<string, string>();
  try {
    const db = openCentralDb(root);
    for (const row of db.prepare('SELECT id, folder FROM agent_groups').all() as { id: string; folder: string }[]) {
      folderToGroupId.set(row.folder, row.id);
    }
  } catch (error) {
    return {
      ok: false,
      severity: 'block',
      reason: `storage-migrate --copy cannot read agent_groups: ${error instanceof Error ? error.message : String(error)}`,
      nextAction: 'Workspace destinations are keyed by group id; refusing rather than guessing from directory names.',
    };
  }

  const outcome = copyManifest(manifest, root, destinations, folderToGroupId);
  const copyDetails = {
    ...details,
    copied: true,
    filesCopied: outcome.copied,
    bytesCopied: formatBytes(outcome.bytes),
    verified: outcome.verified,
    skippedRebuildable: outcome.skipped,
    failures: outcome.failures.slice(0, 20),
    failureCount: outcome.failures.length,
  };

  if (outcome.failures.length > 0) {
    return warn(
      `storage-migrate copied ${outcome.copied} file(s) with ${outcome.failures.length} failure(s)`,
      'Every copied file was hash-verified. Nothing was moved or deleted; resolve the failures and re-run.',
      copyDetails,
    );
  }

  return pass(
    `storage-migrate copied and verified ${outcome.copied} file(s), ${formatBytes(outcome.bytes)}`,
    copyDetails,
  );
}
