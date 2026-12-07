import { execFileSync } from 'child_process';

import { CANONICAL_BRANCH } from './types.js';
import type { ChangedPath } from './deployment-plan.js';

export interface WorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null;
}

export interface SourceCommit {
  sha: string;
  subject: string;
}

export function runGit(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function currentBranch(root: string): string {
  return runGit(root, ['branch', '--show-current']);
}

export function repoRoot(cwd: string): string {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function parsePorcelainWorktrees(output: string): WorktreeInfo[] {
  const entries: WorktreeInfo[] = [];
  let current: WorktreeInfo | null = null;

  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length), head: null, branch: null };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
    if (line.startsWith('branch refs/heads/')) current.branch = line.slice('branch refs/heads/'.length);
  }

  if (current) entries.push(current);
  return entries;
}

export function listWorktrees(root: string): WorktreeInfo[] {
  return parsePorcelainWorktrees(runGit(root, ['worktree', 'list', '--porcelain']));
}

export function parseSourceCommits(output: string): SourceCommit[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = line.match(/^(\S+)(?:\s+(.*))?$/);
      return {
        sha: match?.[1] ?? line,
        subject: match?.[2] ?? '',
      };
    });
}

export function sourceCommits(root: string, mergeBase: string, source: string): SourceCommit[] {
  return parseSourceCommits(runGit(root, ['log', '--format=%h %s', `${mergeBase}..${source}`]));
}

export function mergeBase(root: string, left: string, right: string): string {
  return runGit(root, ['merge-base', left, right]);
}

export function parseChangedPaths(output: string): ChangedPath[] {
  if (output.length === 0) return [];

  const fields = output.split('\0');
  if (fields.at(-1) === '') fields.pop();

  const changed: ChangedPath[] = [];
  for (let index = 0; index < fields.length;) {
    const rawStatus = fields[index++];
    const status = rawStatus?.[0] as ChangedPath['status'] | undefined;
    if (!status || !'ACDMRTUXB'.includes(status)) {
      throw new Error(`Unsupported git diff status: ${rawStatus ?? '<missing>'}`);
    }

    if (status === 'R' || status === 'C') {
      const previousPath = fields[index++];
      const path = fields[index++];
      if (previousPath === undefined || path === undefined) {
        throw new Error(`Malformed git diff record for status ${rawStatus}`);
      }
      changed.push({ status, path, previousPath });
      continue;
    }

    const path = fields[index++];
    if (path === undefined) throw new Error(`Malformed git diff record for status ${rawStatus}`);
    changed.push({ status, path });
  }

  return changed;
}

export function changedPathsBetween(root: string, from: string, to: string): ChangedPath[] {
  const output = execFileSync(
    'git',
    ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '--find-renames', from, to, '--'],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return parseChangedPaths(output);
}

export function isAncestor(root: string, ref: string, into: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ref, into], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
    return false;
  }
}

export function isBranchMergedIntoMain(root: string, branch: string): boolean {
  return branch === CANONICAL_BRANCH || isAncestor(root, branch, CANONICAL_BRANCH);
}
