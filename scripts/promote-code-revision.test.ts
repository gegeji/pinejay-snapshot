import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { performLockedPromotion, runPromotion } from './promote-code-revision.js';

const roots: string[] = [];
const TEST_LEASE = { assertLease: () => {} } as const;

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function makeRepository(): { root: string; first: string; second: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-promotion-'));
  roots.push(root);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'NanoClaw Test']);
  fs.writeFileSync(path.join(root, 'value.txt'), 'first\n');
  git(root, ['add', 'value.txt']);
  git(root, ['commit', '-m', 'first']);
  const first = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'value.txt'), 'second\n');
  git(root, ['commit', '-am', 'second']);
  return { root, first, second: git(root, ['rev-parse', 'HEAD']) };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('locked code revision promotion', () => {
  it('does not accept the private worker flag as maintenance authority', () => {
    const { root, first, second } = makeRepository();
    expect(() => runPromotion([
      '--private-worker',
      '--project-root', root,
      '--revision', first,
      '--expected-branch', 'main',
      '--expected-head', second,
      '--expected-revision', first,
    ])).toThrow(/no Host maintenance lock/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it('creates a recovery ref and reaches the exact target in one clean transaction', () => {
    const { root, first, second } = makeRepository();
    const result = performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
      now: new Date('2026-08-08T01:02:03.000Z'),
    }, TEST_LEASE);

    expect(git(root, ['rev-parse', 'HEAD'])).toBe(first);
    expect(git(root, ['rev-parse', result.backup])).toBe(second);
    expect(git(root, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
  });

  it('does not create a backup or reset after the branch changes during stop', () => {
    const { root, first, second } = makeRepository();
    git(root, ['switch', '-c', 'other']);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, TEST_LEASE)).toThrow(/branch changed during stop/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it('does not create a backup or reset after HEAD changes during stop', () => {
    const { root, first, second } = makeRepository();
    fs.writeFileSync(path.join(root, 'third.txt'), 'third\n');
    git(root, ['add', 'third.txt']);
    git(root, ['commit', '-m', 'third']);
    const third = git(root, ['rev-parse', 'HEAD']);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, TEST_LEASE)).toThrow(/HEAD changed during stop/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(third);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it.each([
    ['staged', (root: string) => {
      fs.writeFileSync(path.join(root, 'staged.txt'), 'staged\n');
      git(root, ['add', 'staged.txt']);
    }],
    ['unstaged', (root: string) => fs.writeFileSync(path.join(root, 'value.txt'), 'changed\n')],
    ['untracked', (root: string) => fs.writeFileSync(path.join(root, 'untracked.txt'), 'untracked\n')],
  ])('does not reset when the %s tree state appears during stop', (_name, dirty) => {
    const { root, first, second } = makeRepository();
    dirty(root);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, TEST_LEASE)).toThrow(/clean canonical working tree and index/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it('does not reset when a mutable target ref changes during stop', () => {
    const { root, first, second } = makeRepository();
    git(root, ['branch', 'reviewed', first]);
    git(root, ['branch', '-f', 'reviewed', second]);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: 'reviewed',
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, TEST_LEASE)).toThrow(/target changed during stop/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it('disables repository hooks for backup and reset writes', () => {
    const { root, first, second } = makeRepository();
    const hook = path.join(root, '.git', 'hooks', 'reference-transaction');
    fs.writeFileSync(
      hook,
      `#!/bin/sh\nprintf hook > ${JSON.stringify(path.join(root, 'hook-ran'))}\n`,
      { mode: 0o755 },
    );

    performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, TEST_LEASE);

    expect(fs.existsSync(path.join(root, 'hook-ran'))).toBe(false);
  });

  it('disables a configured fsmonitor before any repository inspection', () => {
    const { root, first, second } = makeRepository();
    const marker = path.join(root, 'fsmonitor-ran');
    git(root, ['config', 'core.fsmonitor', `printf fsmonitor > ${marker}`]);

    performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, TEST_LEASE);

    expect(fs.existsSync(marker)).toBe(false);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(first);
  });

  it('does not run checkout filters supplied by repository configuration', () => {
    const { root, first, second } = makeRepository();
    const marker = path.join(root, 'filter-ran');
    fs.writeFileSync(path.join(root, '.gitattributes'), 'value.txt filter=external\n');
    git(root, ['add', '.gitattributes']);
    git(root, ['commit', '-m', 'attributes']);
    const head = git(root, ['rev-parse', 'HEAD']);
    git(root, ['config', 'filter.external.smudge', 'cat']);
    git(root, ['config', 'filter.external.clean', `sh -c 'cat; printf filter > ${marker}'`]);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: head,
      expectedRevision: first,
    }, TEST_LEASE)).toThrow(/checkout filter/i);
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
    expect(second).not.toBe(head);
  });

  it('preserves leading spaces in NUL-delimited paths when rejecting filters', () => {
    const { root } = makeRepository();
    const filteredPath = ' leading.txt';
    const marker = path.join(root, 'leading-filter-ran');
    fs.writeFileSync(path.join(root, '.gitattributes'), `"${filteredPath}" filter=external\n`);
    fs.writeFileSync(path.join(root, filteredPath), 'first\n');
    git(root, ['add', '.gitattributes', filteredPath]);
    git(root, ['commit', '-m', 'add leading-space path']);
    const target = git(root, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(root, filteredPath), 'second\n');
    git(root, ['commit', '-am', 'change leading-space path']);
    const head = git(root, ['rev-parse', 'HEAD']);
    git(root, ['config', 'filter.external.smudge', 'cat']);
    git(root, ['config', 'filter.external.clean', `sh -c 'cat; printf filter > ${marker}'`]);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: target,
      expectedBranch: 'main',
      expectedHead: head,
      expectedRevision: target,
    }, TEST_LEASE)).toThrow(new RegExp(`checkout filter for ${filteredPath}`));
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it('rejects a filter introduced only by nested attributes in the incoming tree', () => {
    const { root } = makeRepository();
    const marker = path.join(root, 'incoming-filter-ran');
    fs.mkdirSync(path.join(root, 'nested'));
    fs.writeFileSync(path.join(root, 'nested', '.gitattributes'), '*.txt filter=external\n');
    fs.writeFileSync(path.join(root, 'nested', 'value.txt'), 'target\n');
    git(root, ['add', 'nested']);
    git(root, ['commit', '-m', 'incoming nested attributes']);
    const target = git(root, ['rev-parse', 'HEAD']);
    git(root, ['rm', '-r', 'nested']);
    git(root, ['commit', '-m', 'remove nested attributes']);
    const head = git(root, ['rev-parse', 'HEAD']);
    git(root, ['config', 'filter.external.smudge', `sh -c 'cat; printf filter > ${marker}'`]);
    git(root, ['config', 'filter.external.clean', 'cat']);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: target,
      expectedBranch: 'main',
      expectedHead: head,
      expectedRevision: target,
    }, TEST_LEASE)).toThrow(/nested\/value\.txt in incoming tree/);
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).toBe('');
  });

  it('classifies newline paths and gitlinks in the incoming attribute context', () => {
    const { root } = makeRepository();
    const nested = 'line\nbreak';
    const newlinePath = `${nested}/value.txt`;
    fs.mkdirSync(path.join(root, nested));
    fs.writeFileSync(path.join(root, nested, '.gitattributes'), '*.txt filter=external\n');
    fs.writeFileSync(path.join(root, newlinePath), 'target\n');
    git(root, ['add', nested]);
    git(root, ['commit', '-m', 'newline attribute path']);
    const newlineTarget = git(root, ['rev-parse', 'HEAD']);
    git(root, ['rm', '-r', nested]);
    git(root, ['commit', '-m', 'remove newline path']);
    const newlineHead = git(root, ['rev-parse', 'HEAD']);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: newlineTarget,
      expectedBranch: 'main',
      expectedHead: newlineHead,
      expectedRevision: newlineTarget,
    }, TEST_LEASE)).toThrow(/value\.txt in incoming tree/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(newlineHead);

    fs.writeFileSync(path.join(root, '.gitattributes'), 'vendor filter=external\n');
    git(root, ['add', '.gitattributes']);
    git(root, ['update-index', '--add', '--cacheinfo', `160000,${newlineTarget},vendor`]);
    git(root, ['commit', '-m', 'filtered gitlink']);
    const gitlinkTarget = git(root, ['rev-parse', 'HEAD']);
    git(root, ['rm', '.gitattributes', 'vendor']);
    git(root, ['commit', '-m', 'remove filtered gitlink']);
    const gitlinkHead = git(root, ['rev-parse', 'HEAD']);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: gitlinkTarget,
      expectedBranch: 'main',
      expectedHead: gitlinkHead,
      expectedRevision: gitlinkTarget,
    }, TEST_LEASE)).toThrow(/checkout filter for vendor in incoming tree/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(gitlinkHead);
  });

  it('disables inherited global and system Git attribute configuration', () => {
    const { root, first, second } = makeRepository();
    const marker = path.join(root, 'inherited-filter-ran');
    const inheritedConfigRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-inherited-git-config-'));
    roots.push(inheritedConfigRoot);
    const attributes = path.join(inheritedConfigRoot, 'attributes');
    const config = path.join(inheritedConfigRoot, 'gitconfig');
    fs.writeFileSync(attributes, 'value.txt filter=external\n');
    fs.writeFileSync(
      config,
      `[core]\n\tattributesFile = ${attributes}\n[filter "external"]\n\tclean = sh -c 'cat; printf filter > ${marker}'\n\tsmudge = cat\n`,
    );
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
    const previousSystem = process.env.GIT_CONFIG_SYSTEM;
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_SYSTEM = config;
    try {
      performLockedPromotion({
        projectRoot: root,
        requestedRevision: first,
        expectedBranch: 'main',
        expectedHead: second,
        expectedRevision: first,
      }, TEST_LEASE);
    } finally {
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
      if (previousSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
      else process.env.GIT_CONFIG_SYSTEM = previousSystem;
    }
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(first);
  });

  it('ignores inherited Git routing variables and uses the canonical index', () => {
    const { root, first, second } = makeRepository();
    const previous = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = path.join(root, '.git', 'alternate-index');
    try {
      performLockedPromotion({
        projectRoot: root,
        requestedRevision: first,
        expectedBranch: 'main',
        expectedHead: second,
        expectedRevision: first,
      }, TEST_LEASE);
    } finally {
      if (previous === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previous;
    }
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(first);
    expect(git(root, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
  });

  it('rechecks the real index and worktree after creating the recovery ref', () => {
    const { root, first, second } = makeRepository();
    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, {
      assertLease: () => {},
      afterBackupCreated: () => fs.writeFileSync(path.join(root, 'after-backup.txt'), 'operator edit\n'),
    })).toThrow(/clean canonical working tree and index/);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(fs.readFileSync(path.join(root, 'after-backup.txt'), 'utf8')).toBe('operator edit\n');
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).not.toBe('');
  });

  it('refuses a concurrent conflicting edit without losing it', () => {
    const { root, first, second } = makeRepository();
    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, {
      assertLease: () => {},
      beforeTreeUpdate: () => fs.writeFileSync(path.join(root, 'value.txt'), 'concurrent operator edit\n'),
    })).toThrow();
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(fs.readFileSync(path.join(root, 'value.txt'), 'utf8')).toBe('concurrent operator edit\n');
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).not.toBe('');
  });

  it('does not follow HEAD onto another branch between the final check and tree update', () => {
    const { root, first, second } = makeRepository();
    fs.writeFileSync(path.join(root, 'other.txt'), 'other\n');
    git(root, ['add', 'other.txt']);
    git(root, ['commit', '-m', 'other branch tip']);
    const otherTip = git(root, ['rev-parse', 'HEAD']);
    git(root, ['branch', 'other', otherTip]);
    git(root, ['reset', '--hard', second]);

    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, {
      assertLease: () => {},
      beforeTreeUpdate: () => {
        git(root, ['switch', 'other']);
      },
    })).toThrow();

    expect(git(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(git(root, ['rev-parse', 'main'])).toBe(second);
    expect(git(root, ['rev-parse', 'other'])).toBe(otherTip);
    expect(git(root, ['branch', '--list', 'backup/pre-promotion-*'])).not.toBe('');
  });

  it('does not let a concurrent process delete the recovery ref before the tree update', () => {
    const { root, first, second } = makeRepository();
    let backup = '';
    expect(() => performLockedPromotion({
      projectRoot: root,
      requestedRevision: first,
      expectedBranch: 'main',
      expectedHead: second,
      expectedRevision: first,
    }, {
      assertLease: () => {},
      afterBackupCreated: () => {
        backup = git(root, ['branch', '--format=%(refname:short)', '--list', 'backup/pre-promotion-*']);
      },
      beforeTreeUpdate: () => {
        git(root, ['branch', '-D', backup]);
      },
    })).toThrow();

    expect(git(root, ['rev-parse', 'HEAD'])).toBe(second);
    expect(git(root, ['rev-parse', backup])).toBe(second);
  });
});
