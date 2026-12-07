import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';

import { STAGE4D_ROLLBACK_COMMIT, type RollbackCommandVector } from '../host-runtime/rollback-command.js';
import type { SupervisorLifecyclePreflight } from '../../host-lifecycle/supervisor-preflight.js';
import {
  activeTopicSlugs,
  buildStatusText,
  claimTopic,
  closeWorktree,
  collectCoordinationWarnings,
  completePersistentDeployAfterPreflight,
  deploy,
  deployCheck,
  diagnosticSupervisorResult,
  doctor,
  gitPrePush,
  preCommitTopics,
  integrateDone,
  integrateStart,
  isTopicReadyToClose,
  persistentDeployCommands,
  persistentDeployFailureResult,
  runPersistentDeploy,
  recordDeploymentBuildRevision,
  DEPLOYMENT_BUILD_REVISION_FILE,
  rollbackStage4e,
  runtimeRestartCommands,
  sessionStart,
  smoke,
  status,
  topicDone,
  gitIntegrationHook,
} from './commands.js';
import {
  loadIntegrationsState,
  loadSessionsState,
  loadTopicsState,
  saveSessionsState,
  saveTopicsState,
} from './state.js';

import { createMergedFeatureBranch, createWorkflowTestRepo } from './test-helpers.js';
import { openWorkStore } from '../../extensions/development/store.js';
import type { IntegrationRecord, TopicRecord } from './types.js';
import { CANONICAL_BRANCH } from './types.js';
import { CANONICAL_CHECKOUT } from './__fixtures__/paths.js';

const canonicalOverride = vi.hoisted(() => ({ root: null as string | null }));
vi.mock('./canonical.js', async () => {
  const { CANONICAL_CHECKOUT } = await import('./__fixtures__/paths.js');
  return { resolveCanonicalCheckout: () => canonicalOverride.root ?? CANONICAL_CHECKOUT };
});

function withCanonicalTestRepo<T>(body: (root: string) => T): T {
  const root = fs.realpathSync(createWorkflowTestRepo('nanoclaw-canonical-'));
  canonicalOverride.root = root;
  try {
    return body(root);
  } finally {
    canonicalOverride.root = null;
  }
}

const STAGE4E_ROLLBACK_CODE_COMMAND: RollbackCommandVector = [
  'git',
  '-c',
  'core.hooksPath=/dev/null',
  'switch',
  '--detach',
  STAGE4D_ROLLBACK_COMMIT,
];
const STAGE4E_ROLLBACK_BUILD_COMMAND: RollbackCommandVector = ['build'];

describe('gitIntegrationHook', () => {
  function repoWithNoOpenIntegration(): string {
    const root = createWorkflowTestRepo('nanoclaw-workflow-hook-', { withCoordination: true });
    fs.writeFileSync(path.join(root, 'coordination', 'integrations.json'), JSON.stringify({ integrations: [] }));
    return root;
  }

  it('warns on a pre-* hook when no integration record is open', () => {
    const root = repoWithNoOpenIntegration();
    const result = gitIntegrationHook({ cwd: root }, 'git-pre-merge-commit');
    expect(result.severity).toBe('warning');
    expect(result.reason).toMatch(/no open integration record/);
  });

  it('warns on git-pre-rebase too', () => {
    const root = repoWithNoOpenIntegration();
    expect(gitIntegrationHook({ cwd: root }, 'git-pre-rebase').severity).toBe('warning');
  });

  it('passes post-* hooks — only the pre-* ones gate', () => {
    const root = repoWithNoOpenIntegration();
    for (const name of ['git-post-commit', 'git-post-merge', 'git-post-rewrite']) {
      expect(gitIntegrationHook({ cwd: root }, name).severity).toBe('pass');
    }
  });
});

describe('workflow commands', () => {
  it('renders status with topics and integrations', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-status-'));
    const topics: TopicRecord[] = [
      {
        slug: 'reliability-message-fidelity',
        status: 'integrating',
        branch: 'feature/reliability-message-fidelity',
        worktree: '.worktrees/reliability-message-fidelity',
        plan: 'Fix reliability and message fidelity.',
        scope: ['src/**'],
        startedAt: '2026-05-03T00:00:00+08:00',
        closePlan: 'Integrate and remove worktree.',
      },
    ];
    const integrations: IntegrationRecord[] = [
      {
        source: 'feature/reliability-message-fidelity',
        target: 'main',
        startedAt: '2026-05-05T00:00:00+08:00',
        mergeBase: '8a1a7ad',
        status: 'open',
        commits: [],
      },
    ];

    const text = buildStatusText(
      root,
      topics,
      integrations,
      [],
      [
        {
          path: '/Users/example/Downloads/NanoClaw/.worktrees/reliability-message-fidelity',
          head: '158cd41',
          branch: 'feature/reliability-message-fidelity',
        },
      ],
      {
        ok: false,
        severity: 'warning',
        reason: 'launchd plist is missing ProgramArguments',
      },
      ['session topic is not registered: api-routing'],
    );
    expect(text).toContain('reliability-message-fidelity');
    expect(text).toContain('feature/reliability-message-fidelity -> main');
    expect(text).toContain('.worktrees/reliability-message-fidelity');
    expect(text).toContain('launchd [warning] launchd plist is missing ProgramArguments');
    expect(text).toContain('Warnings:');
    expect(text).toContain('session topic is not registered: api-routing');
  });

  it('uses only non-closed topic slugs for runtime checks', () => {
    const slugs = activeTopicSlugs([
      {
        slug: 'closed-topic',
        status: 'closed',
        branch: 'feature/closed-topic',
        worktree: null,
        plan: null,
        scope: [],
        startedAt: '2026-05-01T00:00:00Z',
        closePlan: null,
      },
      {
        slug: 'active-topic',
        status: 'active',
        branch: 'feature/active-topic',
        worktree: '.worktrees/active-topic',
        plan: null,
        scope: [],
        startedAt: '2026-05-02T00:00:00Z',
        closePlan: 'Merge then remove worktree.',
      },
    ]);

    expect(slugs).toEqual(['active-topic']);
  });

  it('claims a topic in topics.json', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-claim-'));
    fs.mkdirSync(path.join(root, 'coordination'));

    const result = claimTopic(
      { cwd: root },
      {
        slug: 'workflow-coordination',
        plan: 'Guard workflow coordination.',
        branch: 'main',
        scope: ['src/shared/workflow/**'],
      },
    );

    expect(result.severity).toBe('pass');
    expect(loadTopicsState(root).topics[0]).toMatchObject({
      slug: 'workflow-coordination',
      status: 'claimed',
      branch: 'main',
    });
  });

  it('records a local session lease', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-session-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'workflow-coordination',
          status: 'claimed',
          branch: 'feature/workflow-coordination',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-02T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = sessionStart(
      { cwd: root },
      {
        tool: 'codex',
        intent: 'test session start',
        topic: 'workflow-coordination',
        branch: 'feature/workflow-coordination',
      },
    );

    expect(result.severity).toBe('pass');
    expect(loadSessionsState(root).sessions[0]).toMatchObject({
      tool: 'codex',
      intent: 'test session start',
      topic: 'workflow-coordination',
      branch: 'feature/workflow-coordination',
    });
  });

  it('warns on session start when the requested topic is not registered', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-session-unregistered-'));
    fs.mkdirSync(path.join(root, 'coordination'));

    const result = sessionStart(
      { cwd: root },
      {
        tool: 'codex',
        intent: 'test session start',
        topic: 'missing-topic',
        branch: 'main',
      },
    );

    expect(result.severity).toBe('warning');
    expect(result.reason).toContain('Warnings:');
    expect(result.details).toMatchObject({
      warnings: ['session topic is not registered: missing-topic'],
    });
    expect(loadSessionsState(root).sessions[0]).toMatchObject({
      topic: 'missing-topic',
    });
  });

  it('prunes stale leases on session start instead of warning about them forever', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-session-stale-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'workflow-coordination',
          status: 'claimed',
          branch: 'feature/workflow-coordination',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-02T00:00:00Z',
          closePlan: null,
        },
      ],
    });
    saveSessionsState(root, {
      sessions: [
        {
          id: 'codex-old',
          tool: 'codex',
          cwd: root,
          branch: 'feature/workflow-coordination',
          topic: 'workflow-coordination',
          intent: 'old session',
          heartbeatAt: '2026-05-01T00:00:00Z',
        },
      ],
    });

    const result = sessionStart(
      { cwd: root },
      {
        tool: 'codex',
        intent: 'new session',
        topic: 'workflow-coordination',
        branch: 'feature/workflow-coordination',
      },
    );

    expect(result.severity).toBe('pass');
    const remaining = loadSessionsState(root).sessions;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).not.toBe('codex-old');
    expect(remaining[0].intent).toBe('new session');
  });

  it('prunes a lease just past the TTL even though nothing marks the session dead', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-session-ttl-boundary-', { withCoordination: true });
    saveSessionsState(root, {
      sessions: [
        {
          id: 'codex-long-running',
          tool: 'codex',
          cwd: root,
          branch: 'main',
          topic: null,
          intent: 'long running session',
          heartbeatAt: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
        },
      ],
    });

    status({ cwd: root });

    expect(loadSessionsState(root).sessions).toHaveLength(0);
  });

  it('returns warning status when runtime status is warning', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-status-runtime-warning-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));

    const result = status({ cwd: root });

    expect(result.severity).toBe('warning');
    expect(result.details?.runtime).toMatchObject({
      severity: 'warning',
    });
  });

  it('warns when a registered worktree topic has no activity for more than three days', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-stale-worktree-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'old-worktree',
          status: 'active',
          branch: 'feature/old-worktree',
          worktree: '.worktrees/old-worktree',
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Merge and remove worktree.',
        },
      ],
    });

    const result = sessionStart(
      { cwd: root },
      {
        tool: 'codex',
        intent: 'new session',
        topic: 'old-worktree',
        branch: 'feature/old-worktree',
      },
    );

    expect(result.severity).toBe('warning');
    expect(result.details).toMatchObject({
      warnings: ['worktree topic has had no commits or file changes for more than three days: old-worktree'],
    });
  });

  it('does not warn for an old worktree with recent file activity', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-active-worktree-'));
    const worktree = path.join(root, '.worktrees', 'old-worktree');
    fs.mkdirSync(path.join(root, 'coordination'), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-b', 'feature/old-worktree'], { cwd: worktree, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'workflow@example.test'], { cwd: worktree, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Workflow Test'], { cwd: worktree, stdio: 'ignore' });
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'tracked\n');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: worktree, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: worktree, stdio: 'ignore' });
    fs.writeFileSync(path.join(worktree, 'recent.txt'), 'recent activity\n');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'old-worktree',
          status: 'active',
          branch: 'feature/old-worktree',
          worktree: '.worktrees/old-worktree',
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Merge and remove worktree.',
        },
      ],
    });

    const warnings = collectCoordinationWarnings(root, {
      sessionTopic: 'old-worktree',
      sessions: { sessions: [] },
    });

    expect(warnings).not.toContain(
      'worktree topic has had no commits or file changes for more than three days: old-worktree',
    );
  });

  it('doctor surfaces a 0-byte central DB as a warning', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-doctor-central-db-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'v2.db'), '');

    const result = doctor({ cwd: root });

    expect(result.severity).toBe('warning');
    expect(result.details?.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('central DB is a 0-byte file')]),
    );
  });

  it('status and doctor warn when an existing session lease points at an unregistered topic', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-session-topic-warning-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    saveSessionsState(root, {
      sessions: [
        {
          id: 'codex-missing',
          tool: 'codex',
          cwd: root,
          branch: 'main',
          topic: 'missing-topic',
          intent: 'missing topic session',
          heartbeatAt: new Date().toISOString(),
        },
      ],
    });

    const warnings = collectCoordinationWarnings(root);
    const doctorResult = doctor({ cwd: root });

    expect(warnings).toContain('session topic is not registered: missing-topic');
    expect(doctorResult.details?.warnings).toEqual(
      expect.arrayContaining(['session topic is not registered: missing-topic']),
    );
  });

  it('records pending source commits for an integration', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-integrate-'));
    fs.mkdirSync(path.join(root, 'coordination'));

    const result = integrateStart(
      { cwd: root },
      {
        source: 'feature/reliability-message-fidelity',
        target: 'main',
        mergeBase: '8a1a7ad',
        commits: [{ sha: 'e27f350', subject: 'feat(v2): gate Chronicle recording through harness policy' }],
      },
    );

    expect(result.severity).toBe('pass');
    expect(loadIntegrationsState(root).integrations[0]).toMatchObject({
      source: 'feature/reliability-message-fidelity',
      target: 'main',
      mergeBase: '8a1a7ad',
      status: 'open',
      commits: [
        {
          sourceSha: 'e27f350',
          patchStatus: 'pending',
        },
      ],
    });
  });

  it('does not deploy when deploy-check rejects the context', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-deploy-warning-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });

    const result = deploy({ cwd: root });

    expect(result).toMatchObject({
      severity: 'block',
      reason: 'workflow deploy must run from the canonical checkout',
    });
  });

  it('refuses to report an unimplemented foreground smoke as a satisfied gate', () => {
    expect(smoke({ cwd: process.cwd() }, 'workflow-coordination')).toMatchObject({
      severity: 'block',
      reason: 'foreground smoke mode is not implemented: no runtime was started for profile workflow-coordination',
    });
    expect(smoke({ cwd: process.cwd() }, '')).toMatchObject({
      severity: 'block',
      reason: 'smoke profile is required',
    });
  });

  it('restarts the runtime through stop.sh and start.sh, never a raw launchctl call', () => {
    expect(runtimeRestartCommands()).toEqual([
      { command: 'bash', args: ['stop.sh'] },
      { command: 'bash', args: ['start.sh'] },
    ]);
    expect(runtimeRestartCommands().some((step) => step.command === 'launchctl')).toBe(false);
  });

  it('stops with the outgoing dist before build, then starts through the readiness script', () => {
    expect(persistentDeployCommands()).toEqual([
      { phase: 'stop', command: 'bash', args: ['stop.sh'] },
      { phase: 'build', command: 'build', args: [] },
      { phase: 'start', command: 'bash', args: ['start.sh'] },
    ]);
    expect(persistentDeployCommands().some((step) => step.command === 'launchctl')).toBe(false);
  });

  it('uses the same stop-build-start sequence when launchd autostart is disabled', () => {
    const phases: string[] = [];
    const markerPreflight = {
      ok: true,
      severity: 'pass' as const,
      reason: 'launchd autostart disabled by marker',
    };
    const result = completePersistentDeployAfterPreflight(
      '/canonical/nanoclaw',
      markerPreflight,
      () => markerPreflight,
      (step, root) => {
        expect(root).toBe('/canonical/nanoclaw');
        phases.push(step.phase);
      },
      (step, root) => {
        expect(root).toBe('/canonical/nanoclaw');
        phases.push(step.phase);
      },
    );

    expect(result).toMatchObject({ severity: 'pass', reason: 'persistent deploy completed' });
    expect(phases).toEqual(['stop', 'build', 'start']);
  });

  it('authorizes a fresh detached install through the central supervisor preflight', () => {
    const root = fs.realpathSync(createWorkflowTestRepo('deploy-clean-'));
    const calls: Array<{ root: string; nodePath: string }> = [];
    const result = deployCheck(
      { cwd: root },
      {
        canonicalCheckout: root,
        platform: 'darwin',
        nodePath: '/test/node',
        inspectSupervisorLifecycleImpl: (root, nodePath) => {
          calls.push({ root, nodePath });
          return {
            installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
            startDecision: 'none',
            managerPid: null,
            autostartDisabledMarker: null,
          };
        },
      },
    );

    expect(result).toMatchObject({
      severity: 'pass',
      reason: 'supervisor lifecycle preflight passed',
      details: { startDecision: 'none', autostartDisabledMarker: null },
    });
    expect(calls).toEqual([{ root, nodePath: '/test/node' }]);
  });

  const preflightWith = (startDecision: SupervisorLifecyclePreflight['startDecision']) => () => ({
    installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
    startDecision,
    managerPid: null,
    autostartDisabledMarker: null,
  });

  it('blocks Linux production deploy when no systemd unit supervises the checkout', () => {
    const root = fs.realpathSync(createWorkflowTestRepo('deploy-clean-'));
    const result = deployCheck(
      { cwd: root },
      {
        platform: 'linux',
        canonicalCheckout: root,
        inspectSupervisorLifecycleImpl: preflightWith('none'),
      },
    );

    expect(result).toMatchObject({
      severity: 'block',
      reason: 'Linux production deploy requires a systemd unit supervising this checkout',
    });
  });

  it('authorizes Linux deploy from the declared checkout under a systemd unit', () => {
    const root = fs.realpathSync(createWorkflowTestRepo('deploy-clean-'));
    for (const decision of ['systemd-user', 'systemd-system'] as const) {
      const result = deployCheck(
        { cwd: root },
        {
          platform: 'linux',
          canonicalCheckout: root,
          inspectSupervisorLifecycleImpl: preflightWith(decision),
        },
      );
      expect(result).toMatchObject({ severity: 'pass', details: { startDecision: decision } });
    }
  });

  it('blocks deploy on a host that has not declared a canonical checkout', () => {
    const root = fs.realpathSync(createWorkflowTestRepo('deploy-clean-'));
    const result = deployCheck(
      { cwd: root },
      { platform: 'linux', canonicalCheckout: null, inspectSupervisorLifecycleImpl: preflightWith('systemd-user') },
    );

    expect(result).toMatchObject({ severity: 'block', reason: 'this host has not declared a canonical checkout' });
  });

  it('reports the systemd supervisor decision in Linux diagnostics instead of reading a plist', () => {
    expect(
      diagnosticSupervisorResult(CANONICAL_CHECKOUT, {
        platform: 'linux',
        inspectSupervisorLifecycleImpl: preflightWith('systemd-system'),
      }),
    ).toMatchObject({ severity: 'pass', reason: 'systemd unit points at this checkout' });
    expect(
      diagnosticSupervisorResult(CANONICAL_CHECKOUT, {
        platform: 'linux',
        inspectSupervisorLifecycleImpl: preflightWith('none'),
      }),
    ).toMatchObject({ severity: 'warning', reason: 'no systemd unit supervises this checkout' });
    expect(
      diagnosticSupervisorResult(CANONICAL_CHECKOUT, {
        platform: 'linux',
        inspectSupervisorLifecycleImpl: () => {
          throw new Error('unit belongs to another checkout');
        },
      }),
    ).toMatchObject({ severity: 'warning', details: { error: 'unit belongs to another checkout' } });
  });

  it('blocks deploy when the central supervisor preflight is inconclusive', () => {
    const root = fs.realpathSync(createWorkflowTestRepo('deploy-clean-'));
    const result = deployCheck(
      { cwd: root },
      {
        canonicalCheckout: root,
        inspectSupervisorLifecycleImpl: () => {
          throw new Error('marker directory unreadable');
        },
      },
    );

    expect(result).toMatchObject({
      severity: 'block',
      reason: 'supervisor lifecycle preflight failed',
      details: { error: 'marker directory unreadable' },
    });
  });

  it('routes only the build through the private maintenance worker', () => {
    const order: string[] = [];
    const result = runPersistentDeploy(
      '/canonical/nanoclaw',
      (step) => order.push(`lifecycle:${step.phase}`),
      (step) => order.push(`private-maintenance:${step.phase}`),
    );

    expect(result).toEqual({ ok: true });
    expect(order).toEqual(['lifecycle:stop', 'private-maintenance:build', 'lifecycle:start']);
  });

  it('records the exact build revision beside dist', () => {
    const root = createWorkflowTestRepo('nanoclaw-deploy-revision-', { withCoordination: true });
    fs.mkdirSync(path.join(root, 'dist'));

    recordDeploymentBuildRevision(root);

    expect(JSON.parse(fs.readFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), 'utf8'))).toEqual({
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    });
  });

  it('does not overwrite the previous build revision when build fails', () => {
    const root = createWorkflowTestRepo('nanoclaw-deploy-revision-failure-', { withCoordination: true });
    fs.mkdirSync(path.join(root, 'dist'));
    const revisionPath = path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE);
    fs.writeFileSync(revisionPath, '{"commit":"previous"}\n');

    const result = runPersistentDeploy(
      root,
      () => undefined,
      () => {
        throw new Error('build failed');
      },
    );

    expect(result).toEqual({ ok: false, phase: 'build', error: 'build failed' });
    expect(fs.readFileSync(revisionPath, 'utf8')).toBe('{"commit":"previous"}\n');
  });

  describe('persistent deploy measured against the running build', () => {
    function repoBuiltThenChanged(prefix: string, changedPath: string): string {
      const root = createWorkflowTestRepo(prefix);
      const built = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      fs.mkdirSync(path.join(root, 'dist'));
      fs.writeFileSync(
        path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE),
        `${JSON.stringify({ commit: built })}\n`,
      );
      fs.mkdirSync(path.dirname(path.join(root, changedPath)), { recursive: true });
      fs.writeFileSync(path.join(root, changedPath), 'changed\n');
      execFileSync('git', ['add', changedPath], { cwd: root, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `change ${changedPath}`], { cwd: root, stdio: 'ignore' });
      return root;
    }

    function deployPhases(root: string, options: { force?: boolean } = {}) {
      const phases: string[] = [];
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const result = runPersistentDeploy(
          root,
          (step) => phases.push(step.phase),
          (step) => phases.push(step.phase),
          options,
        );
        return { result, phases };
      } finally {
        stderr.mockRestore();
      }
    }

    it('leaves the Host running for a docs-only change', () => {
      const root = repoBuiltThenChanged('nanoclaw-deploy-skip-docs-', 'docs/design/notes.md');
      const revisionPath = path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE);
      const revisionBefore = fs.readFileSync(revisionPath, 'utf8');

      const { result, phases } = deployPhases(root);

      expect(phases).toEqual([]);
      expect(result).toMatchObject({ ok: true, skipped: { decision: 'not-required' } });
      expect(fs.readFileSync(revisionPath, 'utf8')).toBe(revisionBefore);
    });

    it('stops, builds and starts when the change reaches the Host', () => {
      const root = repoBuiltThenChanged('nanoclaw-deploy-skip-src-', 'src/index.ts');
      expect(deployPhases(root)).toEqual({ result: { ok: true }, phases: ['stop', 'build', 'start'] });
    });

    it('stops, builds and starts for an unclassified path', () => {
      const root = repoBuiltThenChanged('nanoclaw-deploy-skip-unclassified-', 'misc/unknown.txt');
      expect(deployPhases(root).phases).toEqual(['stop', 'build', 'start']);
    });

    it('stops, builds and starts when forced', () => {
      const root = repoBuiltThenChanged('nanoclaw-deploy-skip-force-', 'docs/design/notes.md');
      expect(deployPhases(root, { force: true }).phases).toEqual(['stop', 'build', 'start']);
    });

    it('redeploys the running build in full so a failed start can be retried', () => {
      const root = repoBuiltThenChanged('nanoclaw-deploy-skip-same-', 'docs/design/notes.md');
      recordDeploymentBuildRevision(root);
      expect(deployPhases(root).phases).toEqual(['stop', 'build', 'start']);
    });

    it('deploys in full when the recorded build revision is not a known commit', () => {
      const root = repoBuiltThenChanged('nanoclaw-deploy-skip-unknown-', 'docs/design/notes.md');
      fs.writeFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), `{"commit":"${'0'.repeat(40)}"}\n`);
      expect(deployPhases(root).phases).toEqual(['stop', 'build', 'start']);
    });
  });

  it('runs Stage 4e rollback only through the dedicated transaction and leaves start out of the contract', () => {
    withCanonicalTestRepo((root) => {
      const calls: unknown[][] = [];
      const result = rollbackStage4e(
        { cwd: root },
        {
          codeCommand: STAGE4E_ROLLBACK_CODE_COMMAND,
          buildCommand: STAGE4E_ROLLBACK_BUILD_COMMAND,
        },
        (...args) => calls.push(args),
      );

      expect(result).toMatchObject({
        severity: 'pass',
        reason: 'Stage 4e rollback code and build commands completed; NanoClaw remains stopped',
      });
      expect(calls).toEqual([[root, STAGE4E_ROLLBACK_CODE_COMMAND, STAGE4E_ROLLBACK_BUILD_COMMAND]]);
      expect(JSON.stringify(calls)).not.toContain('start.sh');
    });
  });

  it('does not enter the rollback worker outside the canonical checkout', () => {
    const root = createWorkflowTestRepo('nanoclaw-rollback-noncanonical-');
    let executed = false;
    const result = rollbackStage4e({ cwd: root }, { codeCommand: ['code'], buildCommand: ['build'] }, () => {
      executed = true;
    });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('canonical checkout');
    expect(executed).toBe(false);
  });

  it('reports transaction failure without claiming a build or start succeeded', () => {
    withCanonicalTestRepo((root) => {
      const result = rollbackStage4e(
        { cwd: root },
        {
          codeCommand: STAGE4E_ROLLBACK_CODE_COMMAND,
          buildCommand: STAGE4E_ROLLBACK_BUILD_COMMAND,
        },
        () => {
          throw new Error('sample 2 found a container');
        },
      );

      expect(result).toMatchObject({
        severity: 'block',
        reason: 'Stage 4e rollback transaction failed; runtime state is not inferred',
        details: { error: 'sample 2 found a container' },
      });
    });
  });

  it('does not start when the private maintenance build worker fails', () => {
    const phases: string[] = [];
    const result = runPersistentDeploy(
      '/canonical/nanoclaw',
      (step) => phases.push(step.phase),
      (step) => {
        phases.push(step.phase);
        throw new Error('private build failed');
      },
    );

    expect(result).toEqual({ ok: false, phase: 'build', error: 'private build failed' });
    expect(phases).toEqual(['stop', 'build']);
  });

  it.each([
    { failed: 'stop' as const, expected: ['stop'] },
    { failed: 'build' as const, expected: ['stop', 'build'] },
    { failed: 'start' as const, expected: ['stop', 'build', 'start'] },
  ])('does not run a later deployment phase after $failed fails', ({ failed, expected }) => {
    const phases: string[] = [];
    const result = runPersistentDeploy(
      '/canonical/nanoclaw',
      (step) => {
        phases.push(step.phase);
        if (step.phase === failed) throw new Error(`${failed} failed`);
      },
      (step) => {
        phases.push(step.phase);
        if (step.phase === failed) throw new Error(`${failed} failed`);
      },
    );

    expect(phases).toEqual(expected);
    expect(result).toEqual({ ok: false, phase: failed, error: `${failed} failed` });
  });

  it.each([
    {
      phase: 'stop' as const,
      reason: 'deploy stopped before build because bash stop.sh failed',
    },
    {
      phase: 'build' as const,
      reason: 'deploy stopped the runtime but the build failed; bash start.sh was not run',
    },
    {
      phase: 'start' as const,
      reason: 'deploy built dist but bash start.sh did not reach readiness',
    },
  ])('reports the concrete $phase deployment failure', ({ phase, reason }) => {
    expect(persistentDeployFailureResult({ ok: false, phase, error: 'test failure' })).toMatchObject({
      severity: 'block',
      reason,
      details: { phase, error: 'test failure' },
    });
  });
});

describe('integrateDone', () => {
  function headSha(root: string): string {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  }

  it('closes an integration once every recorded commit has landed in the target', () => {
    const root = createWorkflowTestRepo('nanoclaw-integrate-done-', { withCoordination: true });
    const landed = headSha(root);
    integrateStart(
      { cwd: root },
      { source: 'feature/done', target: 'main', mergeBase: landed, commits: [{ sha: landed, subject: 'landed work' }] },
    );

    const result = integrateDone({ cwd: root }, { source: 'feature/done', target: null });

    expect(result.severity).toBe('pass');
    expect(loadIntegrationsState(root).integrations[0].status).toBe('closed');
  });

  it('closes by SHA even when the source branch was deleted post-merge', () => {
    const root = createWorkflowTestRepo('nanoclaw-integrate-deleted-branch-', { withCoordination: true });
    const landed = headSha(root);
    integrateStart(
      { cwd: root },
      { source: 'feature/gone', target: 'main', mergeBase: landed, commits: [{ sha: landed, subject: 'landed' }] },
    );

    expect(integrateDone({ cwd: root }, { source: 'feature/gone', target: null }).severity).toBe('pass');
  });

  it('blocks when a recorded commit is not an ancestor of the target', () => {
    const root = createWorkflowTestRepo('nanoclaw-integrate-unmerged-', { withCoordination: true });
    execFileSync('git', ['checkout', '-b', 'feature/wip'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'wip.txt'), 'wip\n');
    execFileSync('git', ['add', 'wip.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'wip'], { cwd: root, stdio: 'ignore' });
    const unmerged = headSha(root);
    execFileSync('git', ['checkout', 'main'], { cwd: root, stdio: 'ignore' });
    integrateStart(
      { cwd: root },
      { source: 'feature/wip', target: 'main', mergeBase: 'HEAD', commits: [{ sha: unmerged, subject: 'wip' }] },
    );

    const result = integrateDone({ cwd: root }, { source: 'feature/wip', target: null });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('not fully merged');
    expect(loadIntegrationsState(root).integrations[0].status).toBe('open');
  });

  it('blocks when there is no open integration for the source', () => {
    const root = createWorkflowTestRepo('nanoclaw-integrate-none-', { withCoordination: true });
    const result = integrateDone({ cwd: root }, { source: 'feature/absent', target: null });
    expect(result.severity).toBe('block');
    expect(result.reason).toContain('No open integration');
  });

  it('requires --target to disambiguate a source open against two targets', () => {
    const root = createWorkflowTestRepo('nanoclaw-integrate-ambig-', { withCoordination: true });
    const landed = headSha(root);
    integrateStart({ cwd: root }, { source: 'feature/multi', target: 'main', mergeBase: landed, commits: [] });
    integrateStart({ cwd: root }, { source: 'feature/multi', target: 'release', mergeBase: landed, commits: [] });

    const ambiguous = integrateDone({ cwd: root }, { source: 'feature/multi', target: null });
    expect(ambiguous.severity).toBe('block');
    expect(ambiguous.reason).toContain('Multiple open integrations');

    expect(integrateDone({ cwd: root }, { source: 'feature/multi', target: 'main' }).severity).toBe('pass');
    expect(loadIntegrationsState(root).integrations.find((item) => item.target === 'release')?.status).toBe('open');
  });
});

describe('isTopicReadyToClose', () => {
  it('returns false for a closed topic', () => {
    const root = createWorkflowTestRepo('ready-closed-');
    const topic: TopicRecord = {
      slug: 't',
      status: 'closed',
      branch: CANONICAL_BRANCH,
      worktree: null,
      plan: null,
      scope: [],
      startedAt: '2026-05-01T00:00:00Z',
      closePlan: 'done',
    };
    expect(isTopicReadyToClose(root, topic)).toBe(false);
  });

  it('returns false when branch is not merged into main', () => {
    const root = createWorkflowTestRepo('ready-unmerged-');
    execFileSync('git', ['checkout', '-b', 'feature/unmerged'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'work.txt'), 'work\n');
    execFileSync('git', ['add', 'work.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feature'], { cwd: root, stdio: 'ignore' });
    const topic: TopicRecord = {
      slug: 't',
      status: 'active',
      branch: 'feature/unmerged',
      worktree: null,
      plan: null,
      scope: [],
      startedAt: '2026-05-01T00:00:00Z',
      closePlan: null,
    };
    expect(isTopicReadyToClose(root, topic)).toBe(false);
  });

  it('returns false when worktree directory still exists on disk', () => {
    const root = createWorkflowTestRepo('ready-worktree-present-');
    fs.mkdirSync(path.join(root, '.worktrees', 'live'), { recursive: true });
    const topic: TopicRecord = {
      slug: 'live',
      status: 'active',
      branch: CANONICAL_BRANCH,
      worktree: '.worktrees/live',
      plan: null,
      scope: [],
      startedAt: '2026-05-01T00:00:00Z',
      closePlan: null,
    };
    expect(isTopicReadyToClose(root, topic)).toBe(false);
  });

  it('returns false for an open trunk topic with no worktree (in-flight)', () => {
    const root = createWorkflowTestRepo('ready-trunk-');
    const topic: TopicRecord = {
      slug: 't',
      status: 'active',
      branch: CANONICAL_BRANCH,
      worktree: null,
      plan: null,
      scope: [],
      startedAt: '2026-05-01T00:00:00Z',
      closePlan: null,
    };
    expect(isTopicReadyToClose(root, topic)).toBe(false);
  });

  it('returns false for a freshly created feature branch whose tip is still main', () => {
    const root = createWorkflowTestRepo('ready-zero-commit-');
    execFileSync('git', ['branch', 'feature/fresh'], { cwd: root, stdio: 'ignore' });
    const topic: TopicRecord = {
      slug: 'fresh',
      status: 'claimed',
      branch: 'feature/fresh',
      worktree: null,
      plan: null,
      scope: [],
      startedAt: '2026-07-01T00:00:00Z',
      closePlan: null,
    };
    expect(isTopicReadyToClose(root, topic)).toBe(false);
  });

  it('returns true for a merged feature branch with no worktree', () => {
    const root = createWorkflowTestRepo('ready-merged-feature-');
    createMergedFeatureBranch(root, 'feature/merged');
    const topic: TopicRecord = {
      slug: 't',
      status: 'active',
      branch: 'feature/merged',
      worktree: null,
      plan: null,
      scope: [],
      startedAt: '2026-05-01T00:00:00Z',
      closePlan: null,
    };
    expect(isTopicReadyToClose(root, topic)).toBe(true);
  });

  it('returns true when a merged feature branch worktree path was deleted', () => {
    const root = createWorkflowTestRepo('ready-worktree-deleted-');
    createMergedFeatureBranch(root, 'feature/ghost');
    const topic: TopicRecord = {
      slug: 'ghost',
      status: 'active',
      branch: 'feature/ghost',
      worktree: '.worktrees/ghost',
      plan: null,
      scope: [],
      startedAt: '2026-05-01T00:00:00Z',
      closePlan: null,
    };
    expect(isTopicReadyToClose(root, topic)).toBe(true);
  });
});

describe('topicDone', () => {
  it('closes an open topic and fills closePlan from --note', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-fresh-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 't',
          status: 'active',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = topicDone({ cwd: root }, { slug: 't', note: 'manual close' });

    expect(result.severity).toBe('pass');
    expect(loadTopicsState(root).topics[0]).toMatchObject({
      status: 'closed',
      closePlan: 'manual close',
    });
  });

  it('uses default closePlan text when --note is omitted', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-default-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 't',
          status: 'active',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    topicDone({ cwd: root }, { slug: 't', note: null });

    expect(loadTopicsState(root).topics[0]).toMatchObject({
      status: 'closed',
      closePlan: 'explicit topic-done',
    });
  });

  it('treats empty --note string as no note (falls back to default closePlan)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-empty-note-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 't',
          status: 'active',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    topicDone({ cwd: root }, { slug: 't', note: '' });

    expect(loadTopicsState(root).topics[0].closePlan).toBe('explicit topic-done');
  });

  it('appends --note in parens when closePlan is already set', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-append-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 't',
          status: 'active',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Will close when sub-12 merges',
        },
      ],
    });

    topicDone({ cwd: root }, { slug: 't', note: 'PR-1 merged 2026-05-19' });

    expect(loadTopicsState(root).topics[0].closePlan).toBe('Will close when sub-12 merges (PR-1 merged 2026-05-19)');
  });

  it('leaves closePlan untouched when --note is omitted and closePlan is already set', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-keep-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 't',
          status: 'active',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Will close when X happens',
        },
      ],
    });

    topicDone({ cwd: root }, { slug: 't', note: null });

    expect(loadTopicsState(root).topics[0].closePlan).toBe('Will close when X happens');
    expect(loadTopicsState(root).topics[0].status).toBe('closed');
  });

  it('blocks when slug does not exist', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-missing-'));
    fs.mkdirSync(path.join(root, 'coordination'));

    const result = topicDone({ cwd: root }, { slug: 'nope', note: null });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('No open topic registered');
  });

  it('blocks when topic is already closed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-already-closed-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 't',
          status: 'closed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'already done',
        },
      ],
    });

    const result = topicDone({ cwd: root }, { slug: 't', note: null });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('already closed');
  });

  it('closes the still-open second row when an earlier row with the same slug is closed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-reclaimed-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'handbook-reading-controls',
          status: 'closed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-08-16T08:17:24.746Z',
          closePlan: 'explicit topic-done',
        },
        {
          slug: 'handbook-reading-controls',
          status: 'claimed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-08-16T08:33:51.065Z',
          closePlan: null,
        },
      ],
    });

    const result = topicDone({ cwd: root }, { slug: 'handbook-reading-controls', note: 'follow-up landed' });

    expect(result.severity).toBe('pass');
    const topics = loadTopicsState(root).topics;
    expect(topics[1]).toMatchObject({
      status: 'closed',
      closePlan: 'follow-up landed',
      startedAt: '2026-08-16T08:33:51.065Z',
    });
    expect(topics[0]).toMatchObject({ status: 'closed', closePlan: 'explicit topic-done' });
  });

  it('blocks with "already closed" when every row carrying the slug is closed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topicdone-all-closed-dupes-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'tts-boundary-chunking',
          status: 'closed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-06-11T14:27:29.672Z',
          closePlan: 'first run',
        },
        {
          slug: 'tts-boundary-chunking',
          status: 'closed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-06-11T14:55:32.121Z',
          closePlan: 'second run',
        },
      ],
    });

    const result = topicDone({ cwd: root }, { slug: 'tts-boundary-chunking', note: null });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('already closed');
  });
});

describe('duplicate topic slugs', () => {
  it('refuses a second claim while an earlier row with the same slug is open', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-open-duplicate-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    claimTopic({ cwd: root }, { slug: 'dupe', plan: null, branch: 'feature/dupe', scope: [] });

    const result = claimTopic({ cwd: root }, { slug: 'dupe', plan: null, branch: 'feature/dupe-2', scope: [] });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('already active');
    expect(result.nextAction).toContain('feature/dupe');
    expect(loadTopicsState(root).topics).toHaveLength(1);
  });

  it('appends a second row when re-claiming a slug whose rows are all closed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-reclaim-after-close-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    claimTopic({ cwd: root }, { slug: 'dupe', plan: null, branch: 'feature/dupe', scope: [] });
    topicDone({ cwd: root }, { slug: 'dupe', note: 'first run' });

    const result = claimTopic({ cwd: root }, { slug: 'dupe', plan: null, branch: 'feature/dupe-2', scope: [] });

    expect(result.severity).toBe('pass');
    const topics = loadTopicsState(root).topics;
    expect(topics).toHaveLength(2);
    expect(topics[0]).toMatchObject({ status: 'closed', closePlan: 'first run', branch: 'feature/dupe' });
    expect(topics[1]).toMatchObject({ status: 'claimed', branch: 'feature/dupe-2' });
  });

  it('closeWorktree resolves to the newest open row rather than the first', () => {
    const root = createWorkflowTestRepo('close-worktree-duplicate-', { withCoordination: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'dupe',
          status: 'active',
          branch: 'feature/dupe',
          worktree: '.worktrees/dupe',
          plan: null,
          scope: [],
          startedAt: '2026-08-01T00:00:00Z',
          closePlan: null,
        },
        {
          slug: 'dupe',
          status: 'claimed',
          branch: 'feature/dupe-2',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-08-02T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = closeWorktree({ cwd: root }, 'dupe');

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('No open worktree registered');
    expect(loadTopicsState(root).topics[0]).toMatchObject({ status: 'active', worktree: '.worktrees/dupe' });
  });
});

import { sweepTopics } from './commands.js';

describe('sweepTopics', () => {
  it('reports ready-to-close topics without mutating state when auto=false', () => {
    const root = createWorkflowTestRepo('sweep-report-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/ready');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'ready',
          status: 'active',
          branch: 'feature/ready',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = sweepTopics({ cwd: root }, { auto: false });

    expect(result.severity).toBe('pass');
    expect(result.details?.ready).toEqual(expect.arrayContaining([expect.objectContaining({ slug: 'ready' })]));
    expect(loadTopicsState(root).topics[0].status).toBe('active');
  });

  it('transitions ready topics to closed when auto=true', () => {
    const root = createWorkflowTestRepo('sweep-auto-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/ready');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'ready',
          status: 'active',
          branch: 'feature/ready',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = sweepTopics({ cwd: root }, { auto: true });

    expect(result.severity).toBe('pass');
    const updated = loadTopicsState(root).topics[0];
    expect(updated.status).toBe('closed');
    expect(updated.closePlan).toContain('auto:');
    expect(updated.closePlan).toContain('worktree absent');
  });

  it('preserves existing closePlan and only flips status when auto=true', () => {
    const root = createWorkflowTestRepo('sweep-keep-plan-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/ready-with-plan');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'ready-with-plan',
          status: 'active',
          branch: 'feature/ready-with-plan',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Original plan text',
        },
      ],
    });

    sweepTopics({ cwd: root }, { auto: true });

    const updated = loadTopicsState(root).topics[0];
    expect(updated.status).toBe('closed');
    expect(updated.closePlan).toBe('Original plan text');
  });

  it('reports an empty list when no topics are ready', () => {
    const root = createWorkflowTestRepo('sweep-empty-', { withCoordination: true });
    saveTopicsState(root, { topics: [] });

    const result = sweepTopics({ cwd: root }, { auto: false });

    expect(result.severity).toBe('pass');
    expect(result.details?.ready).toEqual([]);
  });
});

describe('collectCoordinationWarnings ready-to-close', () => {
  it('warns when a merged feature topic has no worktree and is ready to close', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-warning-'));
    execFileSync('git', ['init', '-b', CANONICAL_BRANCH], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'workflow@example.test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Workflow Test'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root, stdio: 'ignore' });
    createMergedFeatureBranch(root, 'feature/done');
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'merged-done',
          status: 'active',
          branch: 'feature/done',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const warnings = collectCoordinationWarnings(root);

    expect(warnings).toContain('topic ready to close: merged-done');
  });

  it('does not warn for an open trunk topic with no worktree (in-flight)', () => {
    const root = createWorkflowTestRepo('ready-warning-trunk-', { withCoordination: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'trunk-inflight',
          status: 'active',
          branch: CANONICAL_BRANCH,
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const warnings = collectCoordinationWarnings(root);

    expect(warnings).not.toContain('topic ready to close: trunk-inflight');
  });

  it('does not warn for a topic whose worktree directory still exists', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-warning-active-'));
    execFileSync('git', ['init', '-b', CANONICAL_BRANCH], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'workflow@example.test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Workflow Test'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    fs.mkdirSync(path.join(root, '.worktrees', 'live'), { recursive: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'live',
          status: 'active',
          branch: CANONICAL_BRANCH,
          worktree: '.worktrees/live',
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Merge then close.',
        },
      ],
    });

    const warnings = collectCoordinationWarnings(root);

    expect(warnings).not.toContain('topic ready to close: live');
  });
});

describe('deployment source identity', () => {
  it.each(['unstaged', 'staged', 'untracked'])('rejects %s source before inspecting the supervisor', (kind) => {
    const root = fs.realpathSync(createWorkflowTestRepo('deploy-dirty-'));
    fs.writeFileSync(path.join(root, kind === 'untracked' ? 'new.txt' : 'base.txt'), 'changed\n');
    if (kind === 'staged') execFileSync('git', ['add', 'base.txt'], { cwd: root });
    let inspected = false;
    const result = deployCheck(
      { cwd: root },
      {
        canonicalCheckout: root,
        inspectSupervisorLifecycleImpl: () => {
          inspected = true;
          throw new Error('must not inspect');
        },
      },
    );
    expect(result).toMatchObject({
      severity: 'block',
      reason: 'deployment checkout has uncommitted or untracked files',
    });
    expect(inspected).toBe(false);
  });
});

describe('unified work-item commit ownership', () => {
  it('projects only a running implementation in this checkout and branch', () => {
    const root = createWorkflowTestRepo('commit-item-');
    const store = openWorkStore(root, { accessToken: null });
    try {
      const add = (suffix: string, worktree: string, branch: string) => {
        const item = store.create({
          title: suffix,
          kind: 'bug',
          module: 'workflow',
          purpose: 'ownership',
          impact: 'commit checks',
          description: 'test ownership',
          acceptance: ['owned'],
        });
        const pending = store.design(
          item.id,
          { size: 'small', scope: ['src/**'], plan: 'Fix ownership', topic: suffix },
          'requested',
        );
        store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
        const session = `codex-1789500000000-${suffix}`;
        store.recordSession({ id: session, tool: 'codex', cwd: worktree, branch });
        store.claim({ itemId: item.id, role: 'implementation', agent: suffix, session, topic: suffix, worktree });
      };
      add('local', root, CANONICAL_BRANCH);
      add('other', createWorkflowTestRepo('commit-other-'), CANONICAL_BRANCH);
      add('branch', root, 'feature/elsewhere');
      expect(preCommitTopics(root)).toEqual([
        expect.objectContaining({ slug: 'local', status: 'claimed', scope: ['src/**'], plan: 'Fix ownership' }),
      ]);
      expect(loadTopicsState(root).topics).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe('gitPrePush new semantics', () => {
  it('warns without blocking when an open topic is ready to close', () => {
    const root = createWorkflowTestRepo('prepush-ready-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/ready');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'ready',
          status: 'active',
          branch: 'feature/ready',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Will close after PR merge',
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
    expect((result.details?.warnings as string[]).join('\n')).toContain('open topic ready for closure review');
    expect((result.details?.warnings as string[]).join('\n')).toContain('ready');
    expect(loadTopicsState(root).topics[0].status).toBe('active');
  });

  it('reports all ready-to-close topics as warnings', () => {
    const root = createWorkflowTestRepo('prepush-multi-ready-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/ready-one');
    createMergedFeatureBranch(root, 'feature/ready-two');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'ready-one',
          status: 'active',
          branch: 'feature/ready-one',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'a',
        },
        {
          slug: 'ready-two',
          status: 'active',
          branch: 'feature/ready-two',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'b',
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
    expect((result.details?.warnings as string[]).join('\n')).toContain('ready-one');
    expect((result.details?.warnings as string[]).join('\n')).toContain('ready-two');
  });

  it('allows saving an unmerged topic without a close plan', () => {
    const root = createWorkflowTestRepo('prepush-planless-', { withCoordination: true });
    execFileSync('git', ['checkout', '-b', 'feature/unmerged'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'work.txt'), 'work\n');
    execFileSync('git', ['add', 'work.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feature'], { cwd: root, stdio: 'ignore' });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'planless',
          status: 'active',
          branch: 'feature/unmerged',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
    expect((result.details?.warnings as string[]).join('\n')).toContain('no close plan');
    expect((result.details?.warnings as string[]).join('\n')).toContain('planless');
  });

  it('passes when an open unmerged topic has a closePlan with an acceptance reminder', () => {
    const root = createWorkflowTestRepo('prepush-plan-set-', { withCoordination: true });
    execFileSync('git', ['checkout', '-b', 'feature/unmerged'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'work.txt'), 'work\n');
    execFileSync('git', ['add', 'work.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feature'], { cwd: root, stdio: 'ignore' });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'in-progress',
          status: 'active',
          branch: 'feature/unmerged',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Will close when PR-2 lands',
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
    expect(result.details?.warnings).toHaveLength(1);
  });

  it('passes when there are no open topics', () => {
    const root = createWorkflowTestRepo('prepush-empty-', { withCoordination: true });
    const result = gitPrePush({ cwd: root });
    expect(result.severity).toBe('pass');
  });

  it('passes when an open topic has a worktree directory present, even if branch is merged', () => {
    const root = createWorkflowTestRepo('prepush-active-worktree-', { withCoordination: true });
    fs.mkdirSync(path.join(root, '.worktrees', 'live'), { recursive: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'live',
          status: 'active',
          branch: CANONICAL_BRANCH,
          worktree: '.worktrees/live',
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Active worktree; close after final cleanup.',
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
  });

  it('warns without blocking when an open topic has a worktree present, branch merged, but no closePlan (planless matrix row)', () => {
    const root = createWorkflowTestRepo('prepush-active-worktree-planless-', { withCoordination: true });
    fs.mkdirSync(path.join(root, '.worktrees', 'live'), { recursive: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'live-planless',
          status: 'active',
          branch: CANONICAL_BRANCH,
          worktree: '.worktrees/live',
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
    expect((result.details?.warnings as string[]).join('\n')).toContain('no close plan');
    expect((result.details?.warnings as string[]).join('\n')).toContain('live-planless');
  });

  it('allows a trunk topic without a close plan and warns', () => {
    const root = createWorkflowTestRepo('prepush-trunk-planless-', { withCoordination: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'trunk-planless',
          status: 'active',
          branch: CANONICAL_BRANCH,
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
    expect((result.details?.warnings as string[]).join('\n')).toContain('no close plan');
    expect((result.details?.warnings as string[]).join('\n')).toContain('trunk-planless');
  });

  it('passes an open trunk topic that has a closePlan with an acceptance reminder', () => {
    const root = createWorkflowTestRepo('prepush-trunk-inflight-', { withCoordination: true });
    saveTopicsState(root, {
      topics: [
        {
          slug: 'trunk-inflight',
          status: 'active',
          branch: CANONICAL_BRANCH,
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: 'Will topic-done at end of session',
        },
      ],
    });

    const result = gitPrePush({ cwd: root });

    expect(result.severity).toBe('pass');
  });
});
