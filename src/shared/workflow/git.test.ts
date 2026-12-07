import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

import { describe, expect, it } from 'vitest';

import {
  changedPathsBetween,
  parseChangedPaths,
  parsePorcelainWorktrees,
  parseSourceCommits,
  isAncestor,
  isBranchMergedIntoMain,
} from './git.js';
import { initWorkflowTestRepo } from './test-helpers.js';

describe('workflow git helpers', () => {
  it('parses git worktree porcelain output', () => {
    const output = [
      'worktree /Users/example/Downloads/NanoClaw',
      'HEAD f82c6ee',
      'branch refs/heads/main',
      '',
      'worktree /Users/example/Downloads/NanoClaw/.worktrees/reliability-message-fidelity',
      'HEAD 158cd41',
      'branch refs/heads/feature/reliability-message-fidelity',
      '',
    ].join('\n');

    expect(parsePorcelainWorktrees(output)).toEqual([
      {
        path: '/Users/example/Downloads/NanoClaw',
        head: 'f82c6ee',
        branch: 'main',
      },
      {
        path: '/Users/example/Downloads/NanoClaw/.worktrees/reliability-message-fidelity',
        head: '158cd41',
        branch: 'feature/reliability-message-fidelity',
      },
    ]);
  });

  it('parses source commit lines', () => {
    const output = [
      'e27f350 feat(v2): gate Chronicle recording through harness policy',
      '9abea28 feat(v2): inject verification policy into agent prompts',
    ].join('\n');

    expect(parseSourceCommits(output)).toEqual([
      { sha: 'e27f350', subject: 'feat(v2): gate Chronicle recording through harness policy' },
      { sha: '9abea28', subject: 'feat(v2): inject verification policy into agent prompts' },
    ]);
  });

  it('parses source commit lines with flexible whitespace', () => {
    const output = ['abc123   subject with extra spaces', 'def456\tsubject after tab'].join('\n');

    expect(parseSourceCommits(output)).toEqual([
      { sha: 'abc123', subject: 'subject with extra spaces' },
      { sha: 'def456', subject: 'subject after tab' },
    ]);
  });

  it('parses NUL-delimited additions, modifications, and deletions', () => {
    expect(parseChangedPaths('A\0new file.ts\0M\0src/with\ttab.ts\0D\0old\nfile.ts\0')).toEqual([
      { status: 'A', path: 'new file.ts' },
      { status: 'M', path: 'src/with\ttab.ts' },
      { status: 'D', path: 'old\nfile.ts' },
    ]);
  });

  it('parses rename and copy scores with both paths', () => {
    expect(parseChangedPaths('R100\0old name.ts\0new name.ts\0C075\0source.ts\0copy.ts\0')).toEqual([
      { status: 'R', previousPath: 'old name.ts', path: 'new name.ts' },
      { status: 'C', previousPath: 'source.ts', path: 'copy.ts' },
    ]);
  });

  it('rejects truncated or unsupported records instead of dropping deployment inputs', () => {
    expect(() => parseChangedPaths('R090\0only-old.ts\0')).toThrow('Malformed git diff record');
    expect(() => parseChangedPaths('Q\0mystery.ts\0')).toThrow('Unsupported git diff status');
  });

  it('reads committed renames and deletions between refs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'changedpaths-between-'));
    initWorkflowTestRepo(root);
    fs.writeFileSync(path.join(root, 'rename me.txt'), 'rename\n');
    fs.writeFileSync(path.join(root, 'delete me.txt'), 'delete\n');
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add fixtures'], { cwd: root, stdio: 'ignore' });
    const from = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

    fs.renameSync(path.join(root, 'rename me.txt'), path.join(root, 'renamed file.txt'));
    fs.rmSync(path.join(root, 'delete me.txt'));
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'rename and delete'], { cwd: root, stdio: 'ignore' });

    expect(changedPathsBetween(root, from, 'HEAD')).toEqual([
      { status: 'D', path: 'delete me.txt' },
      { status: 'R', previousPath: 'rename me.txt', path: 'renamed file.txt' },
    ]);
  });
});

describe('isBranchMergedIntoMain', () => {
  it('returns true for main itself', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isbranchmerged-main-'));
    initWorkflowTestRepo(root);
    expect(isBranchMergedIntoMain(root, 'main')).toBe(true);
  });

  it('returns true for an ancestor branch', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isbranchmerged-ancestor-'));
    initWorkflowTestRepo(root);
    execFileSync('git', ['branch', 'feature/old'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'after.txt'), 'after\n');
    execFileSync('git', ['add', 'after.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'advance main'], { cwd: root, stdio: 'ignore' });
    expect(isBranchMergedIntoMain(root, 'feature/old')).toBe(true);
  });

  it('returns false for a non-ancestor branch', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isbranchmerged-divergent-'));
    initWorkflowTestRepo(root);
    execFileSync('git', ['checkout', '-b', 'feature/divergent'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'diverge.txt'), 'diverge\n');
    execFileSync('git', ['add', 'diverge.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'diverge'], { cwd: root, stdio: 'ignore' });
    expect(isBranchMergedIntoMain(root, 'feature/divergent')).toBe(false);
  });

  it('returns false when branch does not exist', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isbranchmerged-missing-'));
    initWorkflowTestRepo(root);
    expect(isBranchMergedIntoMain(root, 'feature/never-existed')).toBe(false);
  });
});

describe('isAncestor', () => {
  it('returns true for a commit SHA reachable from the target', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isancestor-reachable-'));
    initWorkflowTestRepo(root);
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(root, 'after.txt'), 'after\n');
    execFileSync('git', ['add', 'after.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'advance main'], { cwd: root, stdio: 'ignore' });
    expect(isAncestor(root, base, 'main')).toBe(true);
  });

  it('returns false for a commit SHA not reachable from the target', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isancestor-divergent-'));
    initWorkflowTestRepo(root);
    execFileSync('git', ['checkout', '-b', 'feature/divergent'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'diverge.txt'), 'diverge\n');
    execFileSync('git', ['add', 'diverge.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'diverge'], { cwd: root, stdio: 'ignore' });
    const divergent = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    expect(isAncestor(root, divergent, 'main')).toBe(false);
  });

  it('returns false for an unknown SHA (bad ref, exit 128)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'isancestor-badref-'));
    initWorkflowTestRepo(root);
    expect(isAncestor(root, 'deadbeef', 'main')).toBe(false);
  });
});
