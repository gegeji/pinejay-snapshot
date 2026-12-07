import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { storageHomeDir } from './roots-config.js';
import { classifyStateCategory } from './state-policy.js';
import { buildStateReport, classifyRelativePath } from './state-report.js';

export const MANIFEST_FORMAT_VERSION = 1;

export type MigrationDestination = 'state' | 'state-private' | 'workspace' | 'cache' | 'skip';

export interface MigrationEntry {
  relativePath: string;
  categoryId: string;
  owner: string;
  destination: MigrationDestination;
  allocatedBytes: number;
  mtime: string;
  symlinkTarget: string | null;
  sha256: string | null;
}

export interface MigrationManifest {
  formatVersion: number;
  installId: string;
  createdAt: string;
  entries: MigrationEntry[];
  totals: { files: number; bytes: number; byDestination: Record<string, number> };
  manifestHash: string;
}

export function destinationFor(categoryId: string): MigrationDestination {
  const category = classifyStateCategory(categoryId);

  if (category.id === 'group-workspace') return 'workspace';

  if (category.rebuildable) return 'skip';

  if (category.root === 'cache') return 'cache';
  return 'state';
}

function hashFile(absolutePath: string): string | null {
  try {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(absolutePath));
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export interface BuildManifestOptions {
  checkoutRoot: string;
  installId: string;
  hash?: boolean;
  extraRoots?: string[];
  now?: string;
}

export function buildMigrationManifest(options: BuildManifestOptions): MigrationManifest {
  const report = buildStateReport(options.checkoutRoot, options.extraRoots ?? []);
  if (report.unclassifiedBytes > 0) {
    const worst = report.topUnclassified
      .slice(0, 5)
      .map((u) => u.path)
      .join(', ');
    throw new Error(
      `inventory refuses to run: ${report.unclassifiedBytes} byte(s) do not classify into any state-policy ` +
        `category (largest: ${worst}). Add a category and a rule before migrating.`,
    );
  }
  if (report.unreadable.length > 0) {
    throw new Error(
      `inventory refuses to run: ${report.unreadable.length} path(s) could not be read, so the total is a ` +
        `lower bound. Migrating on a lower bound silently leaves state behind.`,
    );
  }

  const entries: MigrationEntry[] = [];
  const byDestination: Record<string, number> = {};
  let totalBytes = 0;

  const walk = (root: string): void => {
    const stack = [root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of dirents) {
        const full = path.join(current, entry.name);
        const relative = path.relative(options.checkoutRoot, full).split(path.sep).join('/');

        if (entry.isSymbolicLink()) {
          const stat = fs.lstatSync(full);
          const categoryId = classifyPath(relative);
          entries.push({
            relativePath: relative,
            categoryId,
            owner: classifyStateCategory(categoryId).owner,
            destination: 'skip',
            allocatedBytes: stat.blocks * 512,
            mtime: stat.mtime.toISOString(),
            symlinkTarget: fs.readlinkSync(full),
            sha256: null,
          });
          continue;
        }
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }

        const stat = fs.lstatSync(full);
        const categoryId = classifyPath(relative);
        const category = classifyStateCategory(categoryId);
        const destination = destinationFor(categoryId);
        const bytes = stat.blocks * 512;
        totalBytes += bytes;
        byDestination[destination] = (byDestination[destination] ?? 0) + bytes;
        entries.push({
          relativePath: relative,
          categoryId,
          owner: category.owner,
          destination,
          allocatedBytes: bytes,
          mtime: stat.mtime.toISOString(),
          symlinkTarget: null,
          sha256: options.hash && destination !== 'skip' ? hashFile(full) : null,
        });
      }
    }
  };

  for (const root of ['data', 'groups', 'logs'].map((r) => path.join(options.checkoutRoot, r))) {
    if (fs.existsSync(root)) walk(root);
  }

  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const manifestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(entries.map((e) => [e.relativePath, e.categoryId, e.destination, e.allocatedBytes])))
    .digest('hex');

  return {
    formatVersion: MANIFEST_FORMAT_VERSION,
    installId: options.installId,
    createdAt: options.now ?? new Date().toISOString(),
    entries,
    totals: { files: entries.length, bytes: totalBytes, byDestination },
    manifestHash,
  };
}

function classifyPath(relativePath: string): string {
  const id = classifyRelativePath(relativePath);
  if (!id) throw new Error(`path does not classify: ${relativePath}`);
  return id;
}

export function migrationDestinations(home: string = os.homedir()): Record<MigrationDestination, string> {
  const base = storageHomeDir(home);
  return {
    state: path.join(base, 'state'),
    'state-private': path.join(base, 'state', 'private'),
    workspace: path.join(base, 'workspaces'),
    cache: path.join(base, 'cache'),
    skip: '',
  };
}

export interface CopyOutcome {
  copied: number;
  bytes: number;
  skipped: number;
  verified: number;
  failures: { relativePath: string; reason: string }[];
}

export function destinationPathFor(
  entry: MigrationEntry,
  roots: Record<MigrationDestination, string>,
  folderToGroupId: Map<string, string>,
): string | null {
  if (entry.destination === 'skip') return null;

  if (entry.destination === 'workspace') {
    const parts = entry.relativePath.split('/');
    const folder = parts[1];
    if (!folder) return null;
    const groupId = folderToGroupId.get(folder);
    if (!groupId) return null;
    return path.join(roots.workspace, groupId, ...parts.slice(2));
  }

  const relative = entry.relativePath.replace(/^data\//, '');
  return path.join(roots[entry.destination], relative);
}

export function copyManifest(
  manifest: MigrationManifest,
  checkoutRoot: string,
  roots: Record<MigrationDestination, string>,
  folderToGroupId: Map<string, string>,
): CopyOutcome {
  const outcome: CopyOutcome = { copied: 0, bytes: 0, skipped: 0, verified: 0, failures: [] };

  for (const entry of manifest.entries) {
    const target = destinationPathFor(entry, roots, folderToGroupId);
    if (target === null) {
      outcome.skipped += 1;
      if (entry.destination === 'workspace') {
        outcome.failures.push({
          relativePath: entry.relativePath,
          reason: 'workspace folder has no agent_groups row; not copied to a guessed destination',
        });
      }
      continue;
    }

    const source = path.join(checkoutRoot, entry.relativePath);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const partial = `${target}.partial-${process.pid}`;
      fs.copyFileSync(source, partial);

      const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
      const copyHash = crypto.createHash('sha256').update(fs.readFileSync(partial)).digest('hex');
      if (sourceHash !== copyHash) {
        fs.rmSync(partial, { force: true });
        outcome.failures.push({ relativePath: entry.relativePath, reason: 'hash mismatch after copy' });
        continue;
      }
      fs.renameSync(partial, target);
      outcome.copied += 1;
      outcome.verified += 1;
      outcome.bytes += entry.allocatedBytes;
    } catch (error) {
      outcome.failures.push({
        relativePath: entry.relativePath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return outcome;
}
