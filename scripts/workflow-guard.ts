#!/usr/bin/env tsx

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function hasFileAtRef(root: string, ref: string, file: string): boolean {
  try {
    git(root, ['cat-file', '-e', `${ref}:${file}`]);
    return true;
  } catch {
    return false;
  }
}

function runArchitectureFromRef(root: string, checkerRef: string | null, args: string[]): number {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-base-architecture-'));
  try {
    if (checkerRef === null) {
      git(root, ['checkout-index', '--all', `--prefix=${temporaryRoot}${path.sep}`]);
    } else {
      if (/^0+$/.test(checkerRef)) {
        throw new Error(
          'the push event has no previous main commit; architecture comparison cannot use an all-zero base',
        );
      }
      git(root, ['rev-parse', '--verify', `${checkerRef}^{commit}`]);
      const archive = path.join(temporaryRoot, 'checker.tar');
      execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, checkerRef], {
        cwd: root,
        stdio: 'ignore',
      });
      execFileSync('tar', ['-xf', archive, '-C', temporaryRoot], { stdio: 'ignore' });
      fs.rmSync(archive);
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(temporaryRoot, 'node_modules'), 'dir');
    const result = spawnSync(
      path.join(root, 'node_modules', '.bin', 'tsx'),
      [path.join(temporaryRoot, 'scripts', 'check-architecture.ts'), ...args],
      { cwd: root, env: process.env, stdio: 'inherit' },
    );
    return result.status ?? 2;
  } catch (error) {
    console.error(`base architecture check could not start: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

const argv = process.argv.slice(2);
const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
const command = argv.find((argument) => !argument.startsWith('--')) ?? 'status';

if (command === 'git-pre-commit') {
  const headHasChecker =
    hasFileAtRef(root, 'HEAD', 'scripts/check-architecture.ts') &&
    hasFileAtRef(root, 'HEAD', 'architecture/ownership.json') &&
    hasFileAtRef(root, 'HEAD', 'architecture/import-baseline.json');
  const status = runArchitectureFromRef(root, headHasChecker ? 'HEAD' : null, [
    '--index',
    '--against',
    'HEAD',
    '--reject-unstaged-checker-changes',
    '--report',
  ]);
  if (status !== 0) process.exit(status);
}

if (command === 'arch-check' && argv.includes('--checker-from-base')) {
  const againstIndex = argv.indexOf('--against');
  const against = againstIndex === -1 ? 'HEAD' : (argv[againstIndex + 1] ?? 'HEAD');
  const status = runArchitectureFromRef(root, against, ['--report', '--against', against]);
  process.exit(status);
}

const { main } = await import('../src/shared/workflow/cli.js');

if (command === 'work-items') {
  const { workItemsCommand } = await import('../src/shared/workflow/development/cli.js');
  process.exitCode = await workItemsCommand(argv, root);
} else process.exitCode = main(argv, root);
