import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DeploymentTargetAmbiguousError,
  DeploymentTargetNotFoundError,
  queryDeployments,
  recordHostBuildStarted,
} from './deployments.js';
import { InvalidQueryError } from './http-errors.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { resetSnapshotCacheForTests } from './snapshot-cache.js';
import { closeDb } from '../../shared/db/connection.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { getRuntimeEvents, pruneRuntimeEvents } from '../../shared/db/runtime-events.js';
import { createAgentCredentialVerifier, issueAgentCredential } from '../../shared/runtime-board/agent-credentials.js';
import { recordDeploymentBuildRevision } from '../../shared/workflow/running-build.js';

let root: string;
let clock: number;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];

function commit(file: string): string {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), file + Math.random());
  git('add', file);
  git(...identity, 'commit', '-qm', `change ${file}`);
  return git('rev-parse', 'HEAD');
}

function mergePr(pr: number, file: string): [string, string] {
  const main = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('checkout', '-q', '-b', `pr-${pr}`);
  const head = commit(file);
  git('checkout', '-q', main);
  git(...identity, 'merge', '-q', '--no-ff', '-m', `Merge pull request #${pr} from someone/pr-${pr}`, `pr-${pr}`);
  return [git('rev-parse', 'HEAD'), head];
}

function deployAndStart(pid: number): void {
  recordDeploymentBuildRevision(root);
  start(pid);
}

function start(pid: number): void {
  clock += 60 * 60 * 1000;
  vi.setSystemTime(clock);
  recordHostBuildStarted(root, pid);
}

const query = (search = '') => queryDeployments(root, new URLSearchParams(search), clock);

beforeEach(() => {
  initMigratedTestDb();
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = Date.parse('2026-01-01T00:00:00.000Z');
  vi.setSystemTime(clock);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'deployments-'));
  git('init', '-q');
  fs.mkdirSync(path.join(root, 'dist'));
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('host.build-started', () => {
  it('records the build commit, the start before it, and why a commit is missing', () => {
    const built = commit('src/a.ts');
    deployAndStart(101);
    fs.rmSync(path.join(root, 'dist', 'build-revision.json'));
    start(102);

    const details = getRuntimeEvents({ kinds: ['host.build-started'] }).map((row) => ({
      severity: row.severity,
      ...JSON.parse(row.detail_json),
    }));
    expect(details).toEqual([
      {
        severity: 'info',
        kind: 'host.build-started',
        commit: null,
        commitError: 'no build record',
        previousCommit: built,
        previousStartedAt: '2026-01-01T01:00:00.000Z',
        pid: 102,
      },
      {
        severity: 'info',
        kind: 'host.build-started',
        commit: built,
        commitError: null,
        previousCommit: null,
        previousStartedAt: null,
        pid: 101,
      },
    ]);
  });
});

describe('the start list', () => {
  it('lists starts newest first, cut at the limit, and never claims the history is complete', async () => {
    commit('src/a.ts');
    deployAndStart(1);
    commit('src/b.ts');
    deployAndStart(2);
    commit('src/c.ts');
    deployAndStart(3);

    const all = await query();
    expect(all.builds.map((b) => b.pid)).toEqual([3, 2, 1]);
    expect(all.running.commit).toBe(git('rev-parse', 'HEAD'));
    expect(all.historyComplete).toBe(false);
    expect(all.retentionDays).toBe(30);

    const cut = await query('limit=2');
    expect(cut.builds.map((b) => b.pid)).toEqual([3, 2]);
    expect(cut.hasMore).toBe(true);

    pruneRuntimeEvents(new Date(Date.parse(all.builds[1]!.startedAt)));
    expect((await query()).historyComplete).toBe(false);
  });

  it('names the running build as unreadable when its record is missing', async () => {
    commit('src/a.ts');
    start(1);
    const result = await query();
    expect(result.running.commit).toBeNull();
    expect(result.running.commitError).toBe('no build record');
    expect(result.builds[0]!.commit).toBeNull();
  });
});

describe('asking about a PR or a commit', () => {
  it('resolves a PR to its merge commit and finds the first start that carries it', async () => {
    commit('src/a.ts');
    deployAndStart(1);
    const [merge] = mergePr(12, 'src/twelve.ts');
    deployAndStart(2);
    start(3);

    const { target } = await query('pr=12');
    expect(target).toMatchObject({
      pr: 12,
      commit: merge,
      subject: 'Merge pull request #12 from someone/pr-12',
      foundOn: 'HEAD',
      inRunningBuild: true,
      match: 'build',
      landingCommit: merge,
      firstBuildStartComplete: true,
    });
    expect(target!.firstBuildStart!.pid).toBe(2);
  });

  it('does not take PR #1 for PR #12, and reports a PR it cannot find as not found', async () => {
    commit('src/a.ts');
    mergePr(12, 'src/twelve.ts');
    deployAndStart(1);
    expect(() => query('pr=1')).toThrow(DeploymentTargetNotFoundError);
    expect(() => query('pr=120')).toThrow(DeploymentTargetNotFoundError);
  });

  it('refuses a PR with two merge commits instead of picking one', async () => {
    commit('src/a.ts');
    mergePr(5, 'src/five.ts');
    git('branch', '-q', '-D', 'pr-5');
    mergePr(5, 'src/five-again.ts');
    expect(() => query('pr=5')).toThrow(DeploymentTargetAmbiguousError);
  });

  it('reports a PR merged after the running build as not running', async () => {
    commit('src/a.ts');
    deployAndStart(1);
    const [merge] = mergePr(7, 'src/seven.ts');
    const { target } = await query('pr=7');
    expect(target).toMatchObject({ commit: merge, inRunningBuild: false, match: null, firstBuildStart: null });
  });

  it('resolves a short revision to the full commit', async () => {
    const built = commit('src/a.ts');
    deployAndStart(1);
    const { target } = await query(`revision=${built.slice(0, 10).toUpperCase()}`);
    expect(target).toMatchObject({ revision: built.slice(0, 10), commit: built, inRunningBuild: true });
    expect(() => query(`revision=${'b'.repeat(40)}`)).toThrow(DeploymentTargetNotFoundError);
  });

  it('marks the first recorded start incomplete when the install ran before starts were recorded', async () => {
    const earlier = commit('src/a.ts');
    deployAndStart(1);

    const { target } = await query(`revision=${earlier}`);
    expect(target!.firstBuildStart!.pid).toBe(1);
    expect(target!.firstBuildStartComplete).toBe(false);
  });

  it('marks the first start incomplete when the starts before it were deleted', async () => {
    const old = commit('src/a.ts');
    deployAndStart(1);
    commit('src/b.ts');
    deployAndStart(2);
    pruneRuntimeEvents(new Date(clock));

    const { target } = await query(`revision=${old}`);
    expect(target!.firstBuildStart!.pid).toBe(2);
    expect(target!.firstBuildStartComplete).toBe(false);
  });

  it('settles the first start by its recorded previous build when older starts are gone', async () => {
    commit('src/a.ts');
    deployAndStart(1);
    const next = commit('src/b.ts');
    deployAndStart(2);
    pruneRuntimeEvents(new Date(clock));

    const { target } = await query(`revision=${next}`);
    expect(target!.firstBuildStart!.pid).toBe(2);
    expect(target!.firstBuildStartComplete).toBe(true);
  });

  it('says a change that came without a restart is running but has no start', async () => {
    commit('src/a.ts');
    deployAndStart(1);
    const docs = commit('docs/a.md');
    const { target } = await query(`revision=${docs}`);
    expect(target).toMatchObject({
      inRunningBuild: true,
      match: 'skipped-restart',
      firstBuildStart: null,
      firstBuildStartComplete: false,
    });
  });

  it('cannot say whether a commit runs without a build record', async () => {
    const head = commit('src/a.ts');
    start(1);
    const { target } = await query(`revision=${head}`);
    expect(target).toMatchObject({ commit: head, inRunningBuild: null, match: null, firstBuildStart: null });
  });

  it.each(['pr=abc', 'pr=0', 'pr=-1', 'pr=1;ls', 'revision=xyz', 'revision=--all', 'revision=abc', 'limit=0'])(
    'refuses %s',
    async (search) => {
      commit('src/a.ts');
      expect(() => query(search)).toThrow(InvalidQueryError);
    },
  );

  it('refuses pr and revision together', async () => {
    const head = commit('src/a.ts');
    expect(() => query(`pr=1&revision=${head}`)).toThrow(InvalidQueryError);
  });
});

describe('GET /api/runtime-board/deployments', () => {
  let server: RuntimeBoardServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
    resetSnapshotCacheForTests();
  });

  function get(port: number, pathname: string, secret: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: pathname,
          headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${secret}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('answers a read-only agent credential and is listed in the API index', async () => {
    vi.useRealTimers();
    commit('src/a.ts');
    const [merge] = mergePr(3, 'src/three.ts');
    recordDeploymentBuildRevision(root);
    recordHostBuildStarted(root, process.pid);
    const credentials = path.join(root, 'agent-credentials.json');
    const { secret } = issueAgentCredential(credentials, { name: 'reader', scope: 'read', createdBy: 'test' });
    const webDistDir = path.join(root, 'web');
    fs.mkdirSync(webDistDir);
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
    server = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
      loopbackToken: 'loopback',
      deploymentsRoot: root,
      agentCredentials: { enabled: true, verify: createAgentCredentialVerifier(credentials), recordAudit: () => {} },
    });
    const port = Number(new URL(server.url).port);

    const found = await get(port, '/api/runtime-board/deployments?pr=3', secret);
    expect(found.status).toBe(200);
    const body = JSON.parse(found.body);
    expect(body.target).toMatchObject({ commit: merge, inRunningBuild: true, match: 'build' });
    expect(body.running.buildStart.pid).toBe(process.pid);
    expect(body.target.firstBuildStart.eventId).toBe(body.running.buildStart.eventId);

    expect((await get(port, '/api/runtime-board/deployments?pr=4', secret)).status).toBe(404);
    expect((await get(port, '/api/runtime-board/deployments?pr=x', secret)).status).toBe(400);

    const index = JSON.parse((await get(port, '/api/runtime-board/api-index', secret)).body);
    const entry = index.endpoints.find((e: { path: string }) => e.path === '/api/runtime-board/deployments');
    expect(entry).toMatchObject({ method: 'GET', access: 'read', auth: { agentCredential: true } });
  });
});
