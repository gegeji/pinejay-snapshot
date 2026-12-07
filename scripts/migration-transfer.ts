#!/usr/bin/env tsx
/**
 * Copy a finished migration snapshot to the Oracle server over SSH and verify
 * every file against the snapshot's checksums on the server.
 *
 * Dry run unless `--apply`: the rsync itemization shows what would move without
 * writing anything remotely. Verification runs `sha256sum -c` on the server
 * itself, so the proof is about the bytes that landed on the server's disk, not
 * about what this side believes it sent.
 *
 * Every command is an argv array passed to execFileSync, never a shell string.
 * The remote host and directory are still read by the remote login shell (ssh
 * and older rsync protocols hand the remote side one command line), so both are
 * restricted to a conservative character set instead of being quoted.
 * Connection options (port, key, user) belong in ~/.ssh/config under a Host
 * alias; the script accepts no free-form ssh option string.
 *
 * Usage:
 *   pnpm exec tsx scripts/migration-transfer.ts --snapshot <dir> --remote <host> --remote-dir /data/nanoclaw
 *   pnpm exec tsx scripts/migration-transfer.ts ... --apply          # transfer, then verify
 *   pnpm exec tsx scripts/migration-transfer.ts ... --verify-only    # verify an earlier transfer
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { CHECKSUMS_FILENAME, MANIFEST_FILENAME, type SnapshotManifest } from './migration-snapshot.js';

export interface TransferTarget {
  snapshotDir: string;
  remote: string;
  remoteDir: string;
}

const REMOTE_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const REMOTE_DIR_PATTERN = /^\/[A-Za-z0-9._/-]+$/;

export function validateTarget(target: TransferTarget): void {
  if (!REMOTE_HOST_PATTERN.test(target.remote)) {
    throw new Error(`--remote must be an ssh host or user@host alias (letters, digits, . _ @ -), got ${target.remote}`);
  }
  if (!REMOTE_DIR_PATTERN.test(target.remoteDir) || target.remoteDir.split('/').includes('..')) {
    throw new Error(`--remote-dir must be an absolute path of letters, digits, . _ / -, got ${target.remoteDir}`);
  }
}

export function readCompleteManifest(snapshotDir: string): SnapshotManifest {
  const manifestPath = path.join(snapshotDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) throw new Error(`No ${MANIFEST_FILENAME} in ${snapshotDir}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SnapshotManifest;
  if (manifest.failures.length > 0) {
    throw new Error(`Snapshot recorded ${manifest.failures.length} copy failure(s); take a new snapshot`);
  }
  if (!fs.existsSync(path.join(snapshotDir, CHECKSUMS_FILENAME))) {
    throw new Error(`No ${CHECKSUMS_FILENAME} in ${snapshotDir}`);
  }
  return manifest;
}

export function buildRsyncArgs(target: TransferTarget, apply: boolean): string[] {
  const args = ['-aH', '--partial', '--itemize-changes'];
  if (!apply) args.push('--dry-run');
  args.push(`${path.resolve(target.snapshotDir)}/`, `${target.remote}:${target.remoteDir}/`);
  return args;
}

export function remoteChecksumList(checksums: string, remoteDir: string): string {
  return checksums
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
      if (!match) throw new Error(`Malformed checksum line: ${line}`);
      return `${match[1]}  ${remoteDir}/${match[2]}\n`;
    })
    .join('');
}

export function buildVerifyArgs(target: TransferTarget): string[] {
  return [target.remote, 'sha256sum', '--check', '--quiet', '--strict', '-'];
}

function valueAfter(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function main(argv: string[]): void {
  const snapshotDir = valueAfter(argv, '--snapshot');
  const remote = valueAfter(argv, '--remote');
  const remoteDir = valueAfter(argv, '--remote-dir');
  if (!snapshotDir || !remote || !remoteDir) {
    throw new Error(
      'Usage: migration-transfer.ts --snapshot <dir> --remote <host> --remote-dir <abs dir> [--apply | --verify-only]',
    );
  }
  const target: TransferTarget = { snapshotDir, remote, remoteDir: remoteDir.replace(/\/+$/, '') };
  validateTarget(target);
  const manifest = readCompleteManifest(snapshotDir);
  const apply = argv.includes('--apply');
  const verifyOnly = argv.includes('--verify-only');
  const bytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
  console.log(
    `Snapshot ${path.resolve(snapshotDir)}: ${manifest.files.length} files, ${bytes} bytes, taken ${manifest.createdAt}`,
  );

  if (!verifyOnly) {
    const args = buildRsyncArgs(target, apply);
    console.log(`rsync ${args.join(' ')}`);
    execFileSync('rsync', args, { stdio: 'inherit' });
    if (!apply) {
      console.log('\nDry run only. Re-run with --apply to transfer and verify.');
      return;
    }
  }

  const list = remoteChecksumList(
    fs.readFileSync(path.join(snapshotDir, CHECKSUMS_FILENAME), 'utf8'),
    target.remoteDir,
  );
  console.log(`Verifying ${manifest.files.length} files on ${target.remote} with sha256sum --check`);
  execFileSync('ssh', buildVerifyArgs(target), { input: list, stdio: ['pipe', 'inherit', 'inherit'] });
  console.log('Remote verification passed.');
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('migration-transfer.ts')) {
  main(process.argv.slice(2));
}
