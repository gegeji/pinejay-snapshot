import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  recordDeploymentBuildRevision,
  runningBuildContains,
  runningBuildContainsAsync,
  runningBuildKey,
  runningBuildLanding,
  runningBuildMatches,
} from './running-build.js';

let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
function commit(file: string): string {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), file + Date.now() + Math.random());
  git('add', file);
  git('commit', '-qm', file);
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'running-build-'));
  git('init', '-q');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.test');
  fs.mkdirSync(path.join(root, 'dist'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('holds commits up to the recorded build and not later code', () => {
  const built = commit('src/a.ts');
  recordDeploymentBuildRevision(root);
  const later = commit('src/b.ts');
  expect(runningBuildContains(root, built)).toBe(true);
  expect(runningBuildContains(root, later)).toBe(false);
});

it('counts commits after the build when the deploy could skip the restart', () => {
  commit('src/a.ts');
  recordDeploymentBuildRevision(root);
  expect(runningBuildContains(root, commit('docs/a.md'))).toBe(true);
});

it('treats a commit the checkout does not have as not running', () => {
  commit('src/a.ts');
  recordDeploymentBuildRevision(root);
  expect(runningBuildContains(root, 'b'.repeat(40))).toBe(false);
});

it('refuses to answer without a build record', () => {
  const head = commit('src/a.ts');
  expect(() => runningBuildContains(root, head)).toThrow();
});

it('answers the same without blocking, and names the build by its record and HEAD', async () => {
  const built = commit('src/a.ts');
  expect(await runningBuildKey(root)).toBeNull();
  await expect(runningBuildContainsAsync(root, built)).rejects.toThrow();
  recordDeploymentBuildRevision(root);
  const key = await runningBuildKey(root);
  expect(key).toBe(`${built} ${built}`);
  const docs = commit('docs/a.md');
  expect(await runningBuildContainsAsync(root, built)).toBe(true);
  expect(await runningBuildContainsAsync(root, docs)).toBe(runningBuildContains(root, docs));
  expect(await runningBuildKey(root)).not.toBe(key);
  const later = commit('src/b.ts');
  expect(await runningBuildContainsAsync(root, later)).toBe(false);
  expect(await runningBuildContainsAsync(root, 'b'.repeat(40))).toBe(false);
});

it('finds a squash of a reviewed commit in the running build, and not one that landed after it', async () => {
  commit('src/a.ts');
  const main = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  const reviewed = commit('src/feature.ts');
  git('checkout', '-q', '-b', 'later-feature', main);
  const later = commit('src/later.ts');
  git('checkout', '-q', main);
  commit('src/main-moves.ts');
  git('merge', '-q', '--squash', 'feature');
  git('commit', '-qm', 'squash feature');
  const squash = git('rev-parse', 'HEAD');
  recordDeploymentBuildRevision(root);
  git('merge', '-q', '--squash', 'later-feature');
  git('commit', '-qm', 'squash later feature');

  expect(runningBuildContains(root, reviewed)).toBe(false);
  expect(runningBuildLanding(root, reviewed)).toEqual({
    commit: squash,
    match: 'patch',
    reviewedTree: git('rev-parse', `${reviewed}^{tree}`),
    integratedTree: git('rev-parse', `${squash}^{tree}`),
  });
  expect(await runningBuildMatches(root, [reviewed, later])).toEqual(
    new Map([
      [reviewed, runningBuildLanding(root, reviewed)],
      [later, null],
    ]),
  );
  expect(runningBuildLanding(root, later)).toBeNull();
  expect(runningBuildLanding(root, 'b'.repeat(40))).toBeNull();
  fs.rmSync(path.join(root, 'dist', 'build-revision.json'));
  expect(() => runningBuildLanding(root, reviewed)).toThrow();
});

it('checks HEAD once on a warm scan and rechecks inspected revisions when it moves', async () => {
  const built = commit('src/built.ts');
  recordDeploymentBuildRevision(root);
  const pending = commit('src/pending.ts');
  const trace = path.join(root, 'git-trace');
  vi.stubEnv('GIT_TRACE2_EVENT', trace);
  try {
    expect(await runningBuildMatches(root, [built, pending])).toEqual(
      new Map([
        [built, true],
        [pending, null],
      ]),
    );
    fs.writeFileSync(trace, '');
    expect(await runningBuildMatches(root, [built, pending, built])).toEqual(
      new Map([
        [built, true],
        [pending, null],
      ]),
    );
    const calls = fs
      .readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.event === 'start');
    expect(calls.map((entry) => entry.argv.slice(1))).toEqual([['rev-parse', '--verify', 'HEAD^{commit}']]);
    recordDeploymentBuildRevision(root);
    expect((await runningBuildMatches(root, [pending])).get(pending)).toBe(true);
    git('checkout', '--detach', '-q', built);
    recordDeploymentBuildRevision(root);
    const docs = commit('docs/notes.md');
    expect((await runningBuildMatches(root, [docs, pending])).get(docs)).toBe(true);
    recordDeploymentBuildRevision(root);
    expect((await runningBuildMatches(root, [pending])).get(pending)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
