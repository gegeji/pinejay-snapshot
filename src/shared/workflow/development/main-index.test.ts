import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MainIndex } from './main-index.js';

let repo: string;
const SCAN_ALL = '2000-01-01';
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  })
    .toString()
    .trim();
const write = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
};

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'main-index-'));
  git('init', '-q', '-b', 'main');
  write('a.txt', 'one\n');
  commit('base');
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe('MainIndex', () => {
  it('finds an ancestor, a commit with the same tree and a squash, and nothing else', () => {
    git('checkout', '-q', '-b', 'merged');
    write('b.txt', 'merged\n');
    const merged = commit('merged work');
    git('checkout', '-q', 'main');
    write('c.txt', 'main moved\n');
    commit('main moves');
    git('merge', '-q', '--no-ff', '-m', 'merge merged', 'merged');

    git('checkout', '-q', '-b', 'squashed');
    write('d.txt', 'squash me\n');
    const squashed = commit('work to squash');
    git('checkout', '-q', 'main');
    write('f.txt', 'main moves again\n');
    commit('main moves again');
    git('merge', '-q', '--squash', 'squashed');
    commit('squash of squashed');

    git('checkout', '-q', '-b', 'unmerged', 'main~2');
    write('e.txt', 'never merged\n');
    const unmerged = commit('never merged');
    git('checkout', '-q', 'main');

    const sameTree = git('commit-tree', git('rev-parse', 'main^{tree}'), '-p', 'main~3', '-m', 'same content');
    const unrelated = git('commit-tree', git('rev-parse', 'main^{tree}'), '-m', 'unrelated history');

    const index = new MainIndex(repo, 'main', SCAN_ALL);
    expect(index.match(merged)).toBe('ancestor');
    expect(index.match(sameTree)).toBe('tree');
    expect(index.match(squashed)).toBe('patch');
    expect(index.match(unmerged)).toBe(null);
    expect(index.match(unrelated)).toBe(null);
    expect(index.match('f'.repeat(40))).toBe(null);
  });
  it('does not count an unmerged revert as merged because older main had the same content', () => {
    write('x.txt', 'x\n');
    commit('main adds x');
    git('checkout', '-q', '-b', 'revert');
    git('revert', '--no-edit', 'HEAD');
    const reverted = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    write('y.txt', 'y\n');
    commit('main moves on');
    expect(git('rev-parse', `${reverted}^{tree}`)).toBe(git('rev-parse', 'main~2^{tree}'));
    expect(new MainIndex(repo, 'main', SCAN_ALL).match(reverted)).toBe(null);
  });
  it('does not count a squash that landed before the fork point', () => {
    git('checkout', '-q', '-b', 'early');
    write('g.txt', 'g\n');
    const early = commit('early work');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--squash', 'early');
    commit('squash early');
    write('g.txt', '');
    fs.rmSync(path.join(repo, 'g.txt'));
    commit('remove g');
    git('checkout', '-q', '-b', 'again');
    write('g.txt', 'g\n');
    const again = commit('same change again, not merged');
    git('checkout', '-q', 'main');
    write('h.txt', 'h\n');
    commit('main moves on');
    const index = new MainIndex(repo, 'main', SCAN_ALL);
    expect(index.match(early)).not.toBe(null);
    expect(index.match(again)).toBe(null);
  });
  it('finds a branch rebased onto a main that had moved on, commit by commit', () => {
    git('checkout', '-q', '-b', 'rebased');
    write('r1.txt', 'one\n');
    commit('first of two');
    write('r2.txt', 'two\n');
    const reviewed = commit('second of two');
    git('checkout', '-q', 'main');
    write('m.txt', 'main moved\n');
    commit('main moves');
    git('checkout', '-q', '-b', 'landing', 'rebased');
    git('rebase', '-q', 'main');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--ff-only', 'landing');
    write('n.txt', 'main moves on\n');
    commit('main moves on');
    expect(new MainIndex(repo, 'main', SCAN_ALL).match(reviewed)).toBe('patch');
  });
  it('does not count a rebased branch when only some of its commits landed', () => {
    git('checkout', '-q', '-b', 'half');
    write('h1.txt', 'one\n');
    const first = commit('first');
    write('h2.txt', 'two\n');
    const reviewed = commit('second');
    git('checkout', '-q', 'main');
    write('m.txt', 'main moved\n');
    commit('main moves');
    git('cherry-pick', first);
    expect(new MainIndex(repo, 'main', SCAN_ALL).match(reviewed)).toBe(null);
  });
  it('finds a squashed branch that merged main in before it was squashed into main', () => {
    git('checkout', '-q', '-b', 'squash-then-merge');
    write('s.txt', 'draft\n');
    commit('draft');
    write('s.txt', 'final\n');
    commit('final');
    git('reset', '-q', '--soft', 'main');
    commit('squashed on the branch');
    git('checkout', '-q', 'main');
    write('m.txt', 'main moved\n');
    commit('main moves');
    git('checkout', '-q', 'squash-then-merge');
    git('merge', '-q', '--no-ff', '-m', 'merge main in', 'main');
    const reviewed = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    write('n.txt', 'main moves again\n');
    commit('main moves again');
    git('merge', '-q', '--squash', 'squash-then-merge');
    commit('squash into main');
    expect(new MainIndex(repo, 'main', SCAN_ALL).match(reviewed)).toBe('patch');
  });
  it('finds a branch that merged main in after its squash had landed there', () => {
    git('checkout', '-q', '-b', 'landed-then-merged');
    write('l.txt', 'change\n');
    commit('change');
    git('checkout', '-q', 'main');
    write('m.txt', 'main moved\n');
    commit('main moves');
    git('merge', '-q', '--squash', 'landed-then-merged');
    commit('squash into main');
    write('n.txt', 'main moves again\n');
    commit('main moves again');
    git('checkout', '-q', 'landed-then-merged');
    git('merge', '-q', '--no-ff', '-m', 'merge main in', 'main');
    const reviewed = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    write('o.txt', 'main moves on\n');
    commit('main moves on');
    expect(new MainIndex(repo, 'main', SCAN_ALL).match(reviewed)).toBe('tree');
  });
  it('reads a change main took and then reverted as reverted, and as merged once it is brought back', () => {
    git('checkout', '-q', '-b', 'squashed');
    write('q.txt', 'squash me\n');
    const squashed = commit('work to squash');
    git('checkout', '-q', '-b', 'merged', 'main');
    write('w.txt', 'merge me\n');
    const merged = commit('work to merge');
    git('checkout', '-q', 'main');
    write('m.txt', 'main moved\n');
    commit('main moves');
    git('merge', '-q', '--squash', 'squashed');
    const squash = commit('squash');
    git('merge', '-q', '--no-ff', '-m', 'merge merged', 'merged');
    const merge = git('rev-parse', 'HEAD');
    git('revert', '--no-edit', squash);
    git('revert', '--no-edit', '-m', '1', merge);
    write('z.txt', 'main moves on\n');
    commit('main moves on');
    let index = new MainIndex(repo, 'main', SCAN_ALL);
    expect(index.match(squashed)).toBe('reverted');
    expect(index.match(merged)).toBe('reverted');

    git('revert', '--no-edit', 'HEAD~1');
    index = new MainIndex(repo, 'main', SCAN_ALL);
    expect(index.match(merged)).toBe('ancestor');
    expect(index.match(squashed)).toBe('reverted');
  });
  it('reads the commits after the fork point in one range, however many there are', () => {
    git('checkout', '-q', '-b', 'side');
    write('side.txt', 'side\n');
    const side = commit('side work');
    git('checkout', '-q', 'main');
    const count = 60_000;
    const lines: string[] = [`reset refs/heads/main`, `from ${git('rev-parse', 'main')}`];
    for (let n = 0; n < count; n += 1)
      lines.push(
        `commit refs/heads/main`,
        `committer t <t@example.invalid> ${1_000_000_000 + n} +0000`,
        `data 1`,
        `m`,
        `M 644 inline many.txt`,
        `data ${String(n).length + 1}`,
        `${n}`,
      );
    execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `${lines.join('\n')}\n` });
    expect(git('rev-list', '--count', 'main')).toBe(String(count + 1));
    expect(new MainIndex(repo, 'main', '2030-01-01').match(side)).toBe(null);
  }, 120_000);
  it('counts whitespace changes as different code', () => {
    git('checkout', '-q', '-b', 'spaces');
    write('a.txt', 'one \n');
    const spaced = commit('trailing space');
    git('checkout', '-q', 'main');
    write('a.txt', 'one\t\n');
    commit('tab instead');
    expect(new MainIndex(repo, 'main', SCAN_ALL).match(spaced)).toBe(null);
  });
});
