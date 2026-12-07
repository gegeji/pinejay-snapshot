import { execFile, fork } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import { createDeploymentPlan, type DeploymentPlan } from './deployment-plan.js';
import { MainIndex } from './development/main-index.js';
import { changedPathsBetween, isAncestor, parseChangedPaths, runGit } from './git.js';

const execFileAsync = promisify(execFile);

export const DEPLOYMENT_BUILD_REVISION_FILE = 'build-revision.json';

export function recordDeploymentBuildRevision(root: string): void {
  const commit = runGit(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), `${JSON.stringify({ commit })}\n`, 'utf8');
}

export function skippableDeployPlan(root: string): DeploymentPlan | null {
  let sinceSha: string;
  let toSha: string;
  let changes: ReturnType<typeof changedPathsBetween>;
  try {
    const recorded: unknown = JSON.parse(
      fs.readFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), 'utf8'),
    );
    const commit = (recorded as { commit?: unknown } | null)?.commit;
    if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return null;
    sinceSha = runGit(root, ['rev-parse', '--verify', `${commit}^{commit}`]);
    toSha = runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (sinceSha === toSha) return null;
    changes = changedPathsBetween(root, sinceSha, toSha);
  } catch {
    return null;
  }
  const plan = createDeploymentPlan({ since: sinceSha, to: 'HEAD', sinceSha, toSha, changes });
  return plan.decision === 'not-required' ? plan : null;
}

export function runningBuildContains(root: string, revision: string): boolean {
  const recorded = JSON.parse(fs.readFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), 'utf8')) as {
    commit?: unknown;
  };
  if (typeof recorded.commit !== 'string') throw new Error('The build record names no commit');
  if (isAncestor(root, revision, recorded.commit)) return true;
  return isAncestor(root, revision, 'HEAD') && skippableDeployPlan(root) !== null;
}

export interface BuildLanding {
  commit: string;
  match: 'tree' | 'patch';
  reviewedTree: string;
  integratedTree: string;
}

let landings: { key: string; answers: Map<string, BuildLanding | null> } | null = null;

export function runningBuildLanding(root: string, revision: string): BuildLanding | null {
  const recorded = JSON.parse(fs.readFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), 'utf8')) as {
    commit?: unknown;
  };
  if (typeof recorded.commit !== 'string') throw new Error('The build record names no commit');
  let head = '';
  try {
    head = runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
  } catch {}
  const key = `${root} ${recorded.commit} ${head}`;
  if (landings?.key !== key) landings = { key, answers: new Map() };
  const known = landings.answers.get(revision);
  if (known !== undefined) return known;
  const refs = [
    recorded.commit,
    ...(head && head !== recorded.commit && skippableDeployPlan(root) !== null ? [head] : []),
  ];
  const answer = findLanding(root, revision, refs);
  landings.answers.set(revision, answer);
  return answer;
}

function findLanding(root: string, revision: string, refs: string[]): BuildLanding | null {
  try {
    const since = runGit(root, ['show', '-s', '--format=%cI', `${revision}^{commit}`]);
    for (const ref of refs) {
      const landing = new MainIndex(root, ref, since).landing(revision);
      if (landing && (landing.match === 'tree' || landing.match === 'patch')) {
        return {
          commit: landing.commit,
          match: landing.match,
          reviewedTree: runGit(root, ['rev-parse', `${revision}^{tree}`]),
          integratedTree: runGit(root, ['rev-parse', `${landing.commit}^{tree}`]),
        };
      }
    }
  } catch {}
  return null;
}

export interface BuildScan {
  root: string;
  commit: string;
  head: string;
  revisions: string[];
}

export type RevisionMatch = true | BuildLanding | null;

export function scanBuildRevisions({ root, commit, head, revisions }: BuildScan): [string, RevisionMatch][] {
  const refs = [commit];
  if (head && head !== commit) {
    const changes = changedPathsBetween(root, commit, head);
    if (
      createDeploymentPlan({ since: commit, to: head, sinceSha: commit, toSha: head, changes }).decision ===
      'not-required'
    )
      refs.push(head);
  }
  return revisions.flatMap((revision): [string, RevisionMatch][] => {
    try {
      runGit(root, ['rev-parse', '--verify', `${revision}^{commit}`]);
    } catch {
      return [];
    }
    return [[revision, refs.some((ref) => isAncestor(root, revision, ref)) || findLanding(root, revision, refs)]];
  });
}

function scanOutsideHost(input: BuildScan): Promise<[string, RevisionMatch][]> {
  const fromSource = import.meta.url.endsWith('.ts');
  const entry = new URL(fromSource ? './running-build-worker.ts' : './running-build-worker.js', import.meta.url);
  return new Promise((resolve, reject) => {
    const child = fork(entry, [], {
      execArgv: fromSource ? ['--import', 'tsx'] : [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child.once('error', reject);
    child.once('message', (matches) => resolve(matches as [string, RevisionMatch][]));
    child.once('exit', (code, signal) =>
      reject(new Error(`Running build scan exited without a result (${signal ?? code})`)),
    );
    child.send(input, (error) => {
      if (error) reject(error);
    });
  });
}

let scanCache: { key: string; matches: Map<string, RevisionMatch> } | null = null;

export async function runningBuildMatches(
  root: string,
  revisions: readonly string[],
): Promise<Map<string, RevisionMatch>> {
  if (!revisions.length) return new Map();
  const commit = await recordedCommit(root);
  const head = await gitAsync(root, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => '');
  const key = `${root} ${commit} ${head}`;
  if (scanCache?.key !== key) scanCache = { key, matches: new Map() };
  const cache = scanCache.matches;
  const unique = [...new Set(revisions)];
  const missing = unique.filter((revision) => !cache.has(revision));
  const answers = new Map<string, RevisionMatch>();
  if (missing.length) {
    for (const [revision, match] of await scanOutsideHost({ root, commit, head, revisions: missing })) {
      answers.set(revision, match);
      if (/^[0-9a-f]{40}$/.test(revision)) cache.set(revision, match);
    }
  }
  return new Map(unique.map((revision) => [revision, answers.get(revision) ?? cache.get(revision) ?? null]));
}

async function gitAsync(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function isAncestorAsync(root: string, ref: string, into: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['merge-base', '--is-ancestor', ref, into], { cwd: root });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
    return false;
  }
}

async function recordedCommit(root: string): Promise<string> {
  const recorded = JSON.parse(
    await fs.promises.readFile(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), 'utf8'),
  ) as { commit?: unknown } | null;
  if (typeof recorded?.commit !== 'string') throw new Error('The build record names no commit');
  return recorded.commit;
}

export async function runningBuildKey(root: string): Promise<string | null> {
  let commit: string;
  try {
    commit = await recordedCommit(root);
  } catch {
    return null;
  }
  const head = await gitAsync(root, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => '');
  return `${commit} ${head}`;
}

let skippable: { key: string; answer: Promise<boolean> } | null = null;

async function skippableAsync(root: string, commit: string): Promise<boolean> {
  const head = await gitAsync(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const key = `${root} ${commit} ${head}`;
  if (skippable?.key !== key) {
    const answer = (async () => {
      const sinceSha = await gitAsync(root, ['rev-parse', '--verify', `${commit}^{commit}`]);
      if (sinceSha === head) return false;
      const output = await gitAsync(root, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-status',
        '-z',
        '--find-renames',
        sinceSha,
        head,
        '--',
      ]);
      const plan = createDeploymentPlan({
        since: sinceSha,
        to: 'HEAD',
        sinceSha,
        toSha: head,
        changes: parseChangedPaths(output),
      });
      return plan.decision === 'not-required';
    })().catch(() => false);
    skippable = { key, answer };
  }
  return skippable.answer;
}

export async function runningBuildContainsAsync(root: string, revision: string): Promise<boolean> {
  const commit = await recordedCommit(root);
  if (await isAncestorAsync(root, revision, commit)) return true;
  if (!(await isAncestorAsync(root, revision, 'HEAD'))) return false;
  return skippableAsync(root, commit);
}
