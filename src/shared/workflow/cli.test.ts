import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STAGE4D_ROLLBACK_COMMIT } from '../host-runtime/rollback-command.js';
import { main, parseStage4eRollbackArguments } from './cli.js';
import { loadIntegrationsState, loadSessionsState, loadTopicsState, saveTopicsState } from './state.js';
import { createMergedFeatureBranch, createWorkflowTestRepo } from './test-helpers.js';

vi.mock('./canonical.js', async () => {
  const { CANONICAL_CHECKOUT } = await import('./__fixtures__/paths.js');
  return { resolveCanonicalCheckout: () => CANONICAL_CHECKOUT };
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.WORKFLOW_GUARD_BYPASS;
  delete process.env.WORKFLOW_GUARD_REASON;
});

describe('workflow cli', () => {
  it('strictly parses both explicit Stage 4e rollback argv arrays', () => {
    const codeCommand = ['git', '-c', 'core.hooksPath=/dev/null', 'switch', '--detach', STAGE4D_ROLLBACK_COMMIT];
    expect(
      parseStage4eRollbackArguments([
        'rollback-stage4e',
        '--code-command-json',
        JSON.stringify(codeCommand),
        '--build-command-json',
        '["build"]',
        '--json',
      ]),
    ).toEqual({
      ok: true,
      codeCommand,
      buildCommand: ['build'],
    });
  });

  it.each([
    ['missing build', ['rollback-stage4e', '--code-command-json', '["code"]']],
    ['malformed JSON', ['rollback-stage4e', '--code-command-json', '[', '--build-command-json', '["build"]']],
    [
      'unknown flag',
      ['rollback-stage4e', '--code-command-json', '["code"]', '--build-command-json', '["build"]', '--start-after'],
    ],
  ])('rejects %s without entering the rollback action', (_case, argv) => {
    expect(parseStage4eRollbackArguments(argv)).toMatchObject({ ok: false });
  });

  it('returns a block result for an incomplete rollback command without touching runtime', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['rollback-stage4e', '--code-command-json', '["code"]', '--json'], process.cwd());

    expect(exitCode).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      severity: 'block',
      reason: expect.stringContaining('requires both'),
    });
  });

  it('dispatches a read-only deployment plan for an explicit Git range', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-cli-plan-');
    const since = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export {};\n');
    execFileSync('git', ['add', 'src/index.ts'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'host change'], { cwd: root, stdio: 'ignore' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['plan-deploy', '--since', since, '--json'], root);

    expect(exitCode).toBe(0);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      severity: 'pass',
      details: {
        plan: {
          schemaVersion: 1,
          source: { since, to: 'HEAD' },
          changes: [{ status: 'A', path: 'src/index.ts' }],
          deploymentRequired: true,
        },
      },
    });
  });

  it('blocks plan-deploy without --since', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['plan-deploy', '--json'], process.cwd());

    expect(exitCode).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      reason: 'Missing --since ref for workflow plan-deploy.',
    });
  });

  it('blocks plan-deploy when a ref cannot be resolved', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-cli-plan-bad-ref-');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['plan-deploy', '--since', 'missing-ref', '--json'], root);

    expect(exitCode).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      reason: 'Workflow command failed before producing a result',
    });
  });

  it('does not write a bypass audit for the read-only plan command', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-cli-plan-readonly-', { withCoordination: true });
    process.env.WORKFLOW_GUARD_BYPASS = '1';
    process.env.WORKFLOW_GUARD_REASON = 'should remain read-only';
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['plan-deploy', '--since', 'HEAD', '--json'], root);

    expect(exitCode).toBe(0);
    expect(fs.existsSync(path.join(root, 'coordination', 'audit.jsonl'))).toBe(false);
  });

  it('returns warning exit status and an indeterminate decision for unknown paths', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-cli-plan-warning-');
    const since = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(root, 'unknown.runtime'), 'value\n');
    execFileSync('git', ['add', 'unknown.runtime'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'unknown change'], { cwd: root, stdio: 'ignore' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['plan-deploy', '--since', since, '--json'], root);

    expect(exitCode).toBe(1);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      severity: 'warning',
      details: { plan: { complete: false, decision: 'indeterminate' } },
    });
  });

  it('prints JSON and returns block exit code for unknown commands', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['definitely-not-a-command', '--json'], process.cwd());

    expect(exitCode).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'Unknown workflow command: definitely-not-a-command',
    });
  });

  it('returns JSON block results instead of throwing uncaught command errors', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-error-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const exitCode = main(['status', '--json'], root);

    expect(exitCode).toBe(2);
    expect(error).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'Workflow command failed before producing a result',
    });
  });

  it('dispatches claim commands', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-claim-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(
      [
        'claim',
        'workflow-coordination',
        '--plan',
        'workflow-coordination-guard.md',
        '--branch',
        'main',
        '--scope',
        'src/shared/workflow/**',
      ],
      root,
    );

    expect(exitCode).toBe(0);
    expect(loadTopicsState(root).topics[0]).toMatchObject({
      slug: 'workflow-coordination',
      branch: 'main',
      scope: ['src/shared/workflow/**'],
    });
  });

  it('records the current branch on claim when --branch is omitted (worktree-safe)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-claim-branch-'));
    execFileSync('git', ['init', '-b', 'feature/claim-topic'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['claim', 'claim-topic'], root);

    expect(exitCode).toBe(0);
    expect(loadTopicsState(root).topics.find((topic) => topic.slug === 'claim-topic')).toMatchObject({
      branch: 'feature/claim-topic',
    });
  });

  it('blocks claim when the topic slug is missing or looks like a flag', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-claim-missing-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['claim', '--json'], root);

    expect(exitCode).toBe(2);
    expect(loadTopicsState(root).topics).toEqual([]);
  });

  it('dispatches session-start commands', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-session-'));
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
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(
      [
        'session-start',
        '--tool',
        'codex',
        '--intent',
        'manual verification',
        '--topic',
        'workflow-coordination',
        '--branch',
        'feature/workflow-coordination',
      ],
      root,
    );

    expect(exitCode).toBe(0);
    expect(loadSessionsState(root).sessions[0]).toMatchObject({
      tool: 'codex',
      intent: 'manual verification',
      topic: 'workflow-coordination',
      branch: 'feature/workflow-coordination',
    });
  });

  it('blocks session-start with an unknown tool value', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-tool-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['session-start', '--tool', 'bogus'], root);

    expect(exitCode).toBe(2);
    expect(loadSessionsState(root).sessions).toEqual([]);
  });

  it('detects current branch for session-start when branch is omitted', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-branch-'));
    execFileSync('git', ['init', '-b', 'feature/session-topic'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'session-topic',
          status: 'claimed',
          branch: 'feature/session-topic',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-02T00:00:00Z',
          closePlan: null,
        },
      ],
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(
      ['session-start', '--tool', 'codex', '--intent', 'branch detection', '--topic', 'session-topic'],
      root,
    );

    expect(exitCode).toBe(0);
    expect(loadSessionsState(root).sessions[0]).toMatchObject({
      branch: 'feature/session-topic',
    });
  });

  it('dispatches integrate-start commands', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-integrate-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(
      ['integrate-start', 'feature/reliability-message-fidelity', '--target', 'main', '--merge-base', '8a1a7ad'],
      root,
    );

    expect(exitCode).toBe(0);
    expect(loadIntegrationsState(root).integrations[0]).toMatchObject({
      source: 'feature/reliability-message-fidelity',
      target: 'main',
      mergeBase: '8a1a7ad',
      status: 'open',
    });
  });

  it('computes merge base and pending source commits for integrate-start in a git repo', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-integrate-git-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'workflow@example.test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Workflow Test'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root, stdio: 'ignore' });
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', '-b', 'feature/reliability-message-fidelity'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'feature.txt'), 'feature\n');
    execFileSync('git', ['add', 'feature.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(v2): source work'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'main'], { cwd: root, stdio: 'ignore' });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['integrate-start', 'feature/reliability-message-fidelity'], root);

    expect(exitCode).toBe(0);
    expect(loadIntegrationsState(root).integrations[0]).toMatchObject({
      source: 'feature/reliability-message-fidelity',
      target: 'main',
      mergeBase: base,
      commits: [
        {
          subject: 'feat(v2): source work',
          patchStatus: 'pending',
        },
      ],
    });
  });

  it('dispatches smoke commands and does not report an unimplemented gate as passed', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['smoke', '--profile', 'workflow-coordination', '--json'], process.cwd());

    expect(exitCode).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      severity: 'block',
      reason: 'foreground smoke mode is not implemented: no runtime was started for profile workflow-coordination',
    });
  });

  it('blocks bypass requests without a reason', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-bypass-missing-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    process.env.WORKFLOW_GUARD_BYPASS = '1';
    process.env.WORKFLOW_GUARD_REASON = '   ';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['status', '--json'], root);

    expect(exitCode).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      severity: 'block',
      reason: 'WORKFLOW_GUARD_REASON is required when WORKFLOW_GUARD_BYPASS=1',
    });
    expect(fs.existsSync(path.join(root, 'coordination', 'audit.jsonl'))).toBe(false);
  });

  it('downgrades a blocked command to pass and records the bypass audit entry', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-bypass-audit-'));
    execFileSync('git', ['init', '-b', 'feature/topic'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    process.env.WORKFLOW_GUARD_BYPASS = '1';
    process.env.WORKFLOW_GUARD_REASON = 'approved recovery test';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['deploy-check', '--json'], root);

    expect(exitCode).toBe(0);
    const result = JSON.parse(log.mock.calls[0][0] as string);
    expect(result.severity).toBe('pass');
    expect(result.reason).toContain('guard bypass (approved)');
    expect(result.details.bypassReason).toBe('approved recovery test');
    expect(result.details.bypassed.severity).toBe('block');
    const lines = fs
      .readFileSync(path.join(root, 'coordination', 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(JSON.parse(lines[0])).toMatchObject({
      event: 'bypass',
      command: 'deploy-check',
      branch: 'feature/topic',
      cwd: root,
      reason: 'approved recovery test',
    });
  });

  it('does not turn a refused action command into a success under a bypass', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-bypass-action-'));
    execFileSync('git', ['init', '-b', 'feature/topic'], { cwd: root, stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'coordination'));
    process.env.WORKFLOW_GUARD_BYPASS = '1';
    process.env.WORKFLOW_GUARD_REASON = 'approved recovery test';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['deploy', '--json'], root);

    expect(exitCode).toBe(2);
    const result = JSON.parse(log.mock.calls[0][0] as string);
    expect(result.severity).toBe('block');
    expect(result.reason).toContain('workflow deploy must run from the canonical checkout');
    expect(result.reason).toContain('guard bypass recorded, not applied');
    expect(result.details.bypassApplied).toBe(false);
    expect(result.details.bypassReason).toBe('approved recovery test');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'coordination', 'audit.jsonl'), 'utf8').trim())).toMatchObject({
      event: 'bypass',
      command: 'deploy',
    });
  });

  it('dispatches topic-done commands', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-topic-done-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    saveTopicsState(root, {
      topics: [
        {
          slug: 'workflow-topic-lifecycle',
          status: 'claimed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-19T00:00:00Z',
          closePlan: null,
        },
      ],
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['topic-done', 'workflow-topic-lifecycle', '--note', 'merged via PR-X'], root);

    expect(exitCode).toBe(0);
    expect(loadTopicsState(root).topics[0]).toMatchObject({
      status: 'closed',
      closePlan: 'merged via PR-X',
    });
  });

  it('blocks topic-done when the slug is missing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-topic-done-missing-'));
    fs.mkdirSync(path.join(root, 'coordination'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['topic-done', '--json'], root);

    expect(exitCode).toBe(2);
  });

  it('dispatches sweep commands without --auto by default', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-cli-sweep-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/sweep-me');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'sweep-me',
          status: 'active',
          branch: 'feature/sweep-me',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['sweep'], root);

    expect(exitCode).toBe(0);
    expect(loadTopicsState(root).topics[0].status).toBe('active');
  });

  it('dispatches sweep --auto and transitions ready topics', () => {
    const root = createWorkflowTestRepo('nanoclaw-workflow-cli-sweep-auto-', { withCoordination: true });
    createMergedFeatureBranch(root, 'feature/sweep-me');
    saveTopicsState(root, {
      topics: [
        {
          slug: 'sweep-me',
          status: 'active',
          branch: 'feature/sweep-me',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-01T00:00:00Z',
          closePlan: null,
        },
      ],
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['sweep', '--auto'], root);

    expect(exitCode).toBe(0);
    expect(loadTopicsState(root).topics[0].status).toBe('closed');
  });

  it('dispatches backup commands', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-backup-'));
    const dbPath = path.join(root, 'data', 'v2.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE agent_groups (id TEXT PRIMARY KEY);');
    db.close();
    vi.spyOn(os, 'homedir').mockReturnValue(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-home-')));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['backup', '--json'], root);

    expect(exitCode).toBe(0);
    const result = JSON.parse(log.mock.calls[0][0] as string);
    expect(result.severity).toBe('pass');
    expect(fs.existsSync(result.details.archivePath)).toBe(true);
  });

  it('blocks restore when the archive path is missing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-restore-missing-'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const exitCode = main(['restore', '--json'], root);

    expect(exitCode).toBe(2);
  });

  it('dispatches restore as a dry run by default, and only applies with --yes', () => {
    vi.spyOn(os, 'homedir').mockReturnValue(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-home2-')));

    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-restore-source-'));
    const dbPath = path.join(sourceRoot, 'data', 'v2.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE agent_groups (id TEXT PRIMARY KEY);');
    db.close();
    const backupLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    main(['backup', '--json'], sourceRoot);
    const backupOut = JSON.parse(backupLog.mock.calls[0][0] as string);
    const archivePath = backupOut.details.archivePath as string;
    backupLog.mockRestore();

    const targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-cli-restore-target-'));
    const dryRunLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const dryRunExit = main(['restore', archivePath, '--json'], targetRoot);
    expect(dryRunExit).toBe(0);
    const dryRunOut = JSON.parse(dryRunLog.mock.calls[0][0] as string);
    expect(dryRunOut.details.dryRun).toBe(true);
    expect(fs.existsSync(path.join(targetRoot, 'data', 'v2.db'))).toBe(false);
    dryRunLog.mockRestore();

    const applyLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const applyExit = main(['restore', archivePath, '--yes', '--json'], targetRoot);
    expect(applyExit).toBe(0);
    const applyOut = JSON.parse(applyLog.mock.calls[0][0] as string);
    expect(applyOut.severity).toBe('pass');
    expect(fs.existsSync(path.join(targetRoot, 'data', 'v2.db'))).toBe(true);
  });
});
