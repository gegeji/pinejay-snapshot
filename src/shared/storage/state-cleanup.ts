import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { classifyStateCategory } from './state-policy.js';
import { buildStateReport, classifyRelativePath } from './state-report.js';

export const CLEANUP_MANIFEST_FORMAT_VERSION = 2;
const FILE_TYPE_MASK = 0o170000n;
const DECIMAL_BIGINT = /^(0|[1-9]\d*)$/;

export interface CleanupCandidate {
  relativePath: string;
  categoryId: string;
  owner: string;
  recoverySource: string;
  allocatedBytes: number;
  device: string;
  inode: string;
  size: string;
  fileType: string;
  mtimeNs: string;
  ctimeNs: string;
}

export interface CleanupManifest {
  formatVersion: number;
  operationId: string;
  createdAt: string;
  candidates: CleanupCandidate[];
  totalBytes: number;
  manifestHash: string;
}

function hashCandidates(candidates: CleanupCandidate[]): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify(
        candidates.map((c) => [
          c.relativePath,
          c.categoryId,
          c.allocatedBytes,
          c.device,
          c.inode,
          c.size,
          c.fileType,
          c.mtimeNs,
          c.ctimeNs,
        ]),
      ),
    )
    .digest('hex');
}

function statIdentity(
  stat: fs.BigIntStats,
): Pick<CleanupCandidate, 'device' | 'inode' | 'size' | 'fileType' | 'mtimeNs' | 'ctimeNs'> {
  return {
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    fileType: (stat.mode & FILE_TYPE_MASK).toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}

function hasCurrentIdentity(candidate: CleanupCandidate): boolean {
  return [
    candidate.device,
    candidate.inode,
    candidate.size,
    candidate.fileType,
    candidate.mtimeNs,
    candidate.ctimeNs,
  ].every((value) => typeof value === 'string' && DECIMAL_BIGINT.test(value));
}

export interface PlanCleanupOptions {
  checkoutRoot: string;
  operationId: string;
  now?: string;
}

export function planStateCleanup(options: PlanCleanupOptions): CleanupManifest {
  const report = buildStateReport(options.checkoutRoot);
  if (report.unclassifiedBytes > 0) {
    throw new Error(
      `cleanup refuses to plan: ${report.unclassifiedBytes} unclassified byte(s). ` +
        'Deleting against an incomplete picture of the disk is how a category nobody decided about gets removed.',
    );
  }

  const candidates: CleanupCandidate[] = [];
  const walk = (root: string): void => {
    const stack = [root];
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
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        const relative = path.relative(options.checkoutRoot, full).split(path.sep).join('/');
        const categoryId = classifyRelativePath(relative);
        if (!categoryId) continue;
        const category = classifyStateCategory(categoryId);
        if (category.cleanup !== 'rebuildable-cleanup' || !category.rebuildable) continue;

        const stat = fs.lstatSync(full, { bigint: true });
        candidates.push({
          relativePath: relative,
          categoryId,
          owner: category.owner,
          recoverySource: category.backupMethod,
          allocatedBytes: Number(stat.blocks * 512n),
          ...statIdentity(stat),
        });
      }
    }
  };

  for (const root of ['data', 'groups', 'logs'].map((r) => path.join(options.checkoutRoot, r))) {
    if (fs.existsSync(root)) walk(root);
  }

  candidates.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    formatVersion: CLEANUP_MANIFEST_FORMAT_VERSION,
    operationId: options.operationId,
    createdAt: options.now ?? new Date().toISOString(),
    candidates,
    totalBytes: candidates.reduce((sum, c) => sum + c.allocatedBytes, 0),
    manifestHash: hashCandidates(candidates),
  };
}

export interface CleanupOutcome {
  deleted: number;
  bytes: number;
  refused: { relativePath: string; reason: string }[];
}

function driftReason(candidate: CleanupCandidate, absolute: string, root: string): string | null {
  const realRoot = fs.realpathSync.native(root);
  const real = fs.realpathSync.native(path.dirname(absolute));
  if (path.relative(realRoot, real).startsWith('..')) return 'path escapes the root after symlink resolution';
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(absolute, { bigint: true });
  } catch {
    return 'gone since the manifest was written';
  }
  if (stat.isSymbolicLink()) return 'became a symlink since the manifest was written';
  const current = statIdentity(stat);
  if (
    current.device !== candidate.device ||
    current.inode !== candidate.inode ||
    current.fileType !== candidate.fileType
  )
    return 'recreated as a different file';
  if (current.size !== candidate.size || current.mtimeNs !== candidate.mtimeNs || current.ctimeNs !== candidate.ctimeNs)
    return 'modified since the manifest was written';
  return null;
}

export interface ExecuteOptions {
  checkoutRoot: string;
  manifest: CleanupManifest;
  approvedManifestHash: string;
  withExclusiveLease: <T>(resourceKey: string, run: () => T) => T;
}

export function executeStateCleanup(options: ExecuteOptions): CleanupOutcome {
  const { manifest } = options;
  if (manifest.formatVersion !== CLEANUP_MANIFEST_FORMAT_VERSION) {
    throw new Error(
      `cleanup refused: manifest format ${manifest.formatVersion} is not supported; plan again with format ${CLEANUP_MANIFEST_FORMAT_VERSION}`,
    );
  }
  if (manifest.candidates.some((candidate) => !hasCurrentIdentity(candidate))) {
    throw new Error('cleanup refused: manifest candidate lacks the current high-resolution file identity; plan again');
  }
  if (options.approvedManifestHash !== manifest.manifestHash) {
    throw new Error(
      `cleanup refused: approved hash ${options.approvedManifestHash} does not match manifest ${manifest.manifestHash}`,
    );
  }
  if (hashCandidates(manifest.candidates) !== manifest.manifestHash) {
    throw new Error('cleanup refused: the manifest does not hash to its own recorded value');
  }

  const outcome: CleanupOutcome = { deleted: 0, bytes: 0, refused: [] };
  for (const candidate of manifest.candidates) {
    const absolute = path.join(options.checkoutRoot, candidate.relativePath);
    const sessionMatch = candidate.relativePath.match(/v2-sessions\/[^/]+\/([^/]+)\//);
    const resourceKey = sessionMatch ? `session:${sessionMatch[1]}` : `path:${candidate.relativePath}`;
    try {
      options.withExclusiveLease(resourceKey, () => {
        const drift = driftReason(candidate, absolute, options.checkoutRoot);
        if (drift) {
          outcome.refused.push({ relativePath: candidate.relativePath, reason: drift });
          return;
        }
        fs.rmSync(absolute);
        outcome.deleted += 1;
        outcome.bytes += candidate.allocatedBytes;
      });
    } catch (error) {
      outcome.refused.push({
        relativePath: candidate.relativePath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcome;
}
