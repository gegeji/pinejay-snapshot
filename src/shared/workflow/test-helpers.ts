import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { CANONICAL_BRANCH } from './types.js';

export interface CreateWorkflowTestRepoOptions {
  withCoordination?: boolean;
}

export function createWorkflowTestRepo(prefix: string, options: CreateWorkflowTestRepoOptions = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  initWorkflowTestRepo(root);
  if (options.withCoordination) {
    fs.mkdirSync(path.join(root, 'coordination'));
  }
  return root;
}

export function initWorkflowTestRepo(dir: string): void {
  execFileSync('git', ['init', '-b', CANONICAL_BRANCH], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'workflow@example.test'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Workflow Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  execFileSync('git', ['add', 'base.txt'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
}

export function createMergedFeatureBranch(root: string, branch: string): void {
  execFileSync('git', ['branch', branch], { cwd: root, stdio: 'ignore' });
  const marker = `advance-${branch.replace(/[^a-zA-Z0-9]/g, '-')}.txt`;
  fs.writeFileSync(path.join(root, marker), 'advance\n');
  execFileSync('git', ['add', marker], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', `advance main past ${branch}`], { cwd: root, stdio: 'ignore' });
}
