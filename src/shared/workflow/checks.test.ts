import { describe, expect, it } from 'vitest';

import {
  bypassReason,
  checkCanonicalDeployContext,
  checkLaunchdRuntime as checkDeclaredLaunchdRuntime,
  checkPreCommitTopic,
  resultToExitCode,
} from './checks.js';
import { CANONICAL_BRANCH } from './types.js';
import { CANONICAL_CHECKOUT, CANONICAL_DIST } from './__fixtures__/paths.js';

const checkLaunchdRuntime: typeof checkDeclaredLaunchdRuntime = (plist, options) =>
  checkDeclaredLaunchdRuntime(plist, { canonicalCheckout: CANONICAL_CHECKOUT, ...options });

describe('workflow checks', () => {
  it('requires a declared checkout and accepts a different installation root', () => {
    const plist = {
      workingDirectory: '/srv/assistant',
      programArguments: ['/usr/bin/node', '/srv/assistant/dist/index.js'],
    };
    expect(checkDeclaredLaunchdRuntime(plist).severity).toBe('block');
    expect(checkDeclaredLaunchdRuntime(plist, { canonicalCheckout: '/srv/assistant' }).severity).toBe('pass');
  });
  it('maps result severity to exit codes', () => {
    expect(resultToExitCode({ ok: true, severity: 'pass', reason: 'ok' })).toBe(0);
    expect(resultToExitCode({ ok: false, severity: 'warning', reason: 'warn' })).toBe(1);
    expect(resultToExitCode({ ok: false, severity: 'block', reason: 'block' })).toBe(2);
  });

  it('blocks deploy from a non-canonical checkout', () => {
    const result = checkCanonicalDeployContext(
      '/Users/example/Downloads/NanoClaw/.worktrees/topic',
      CANONICAL_BRANCH,
      CANONICAL_CHECKOUT,
    );

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'workflow deploy must run from the canonical checkout',
    });
  });

  it('blocks deploy from a non-canonical branch', () => {
    const result = checkCanonicalDeployContext(CANONICAL_CHECKOUT, 'feature/topic', CANONICAL_CHECKOUT);

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'workflow deploy must run from the canonical branch',
    });
  });

  it('blocks non-canonical ProgramArguments', () => {
    const result = checkLaunchdRuntime({
      workingDirectory: '/Users/example/Library/Application Support/NanoClaw/runtime-canonical',
      programArguments: ['/usr/bin/node', '/tmp/worktree/dist/index.js'],
    });

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'launchd ProgramArguments does not point at the canonical checkout',
    });
  });

  it('warns when launchd ProgramArguments are missing', () => {
    const result = checkLaunchdRuntime({
      workingDirectory: null,
      programArguments: [],
    });

    expect(result).toMatchObject({
      ok: false,
      severity: 'warning',
      reason: 'launchd plist is missing ProgramArguments',
    });
  });

  it('passes when launchd autostart is explicitly disabled', () => {
    const result = checkLaunchdRuntime(
      {
        workingDirectory: null,
        programArguments: [],
      },
      { autostartDisabled: true },
    );

    expect(result).toMatchObject({
      ok: true,
      severity: 'pass',
      reason: 'launchd autostart disabled by marker',
    });
  });

  it('blocks stale feature-derived WorkingDirectory when ProgramArguments are canonical', () => {
    const result = checkLaunchdRuntime({
      workingDirectory: '/Users/example/Library/Application Support/NanoClaw/runtime-reliability-message-fidelity',
      programArguments: ['/usr/bin/node', CANONICAL_DIST],
    });

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'launchd WorkingDirectory appears feature-derived',
    });
  });

  it('exempts an approved runtime directory name', () => {
    const result = checkLaunchdRuntime({
      workingDirectory: '/Users/example/Library/Application Support/NanoClaw/runtime-canonical',
      programArguments: ['/usr/bin/node', CANONICAL_DIST],
    });

    expect(result).toMatchObject({
      ok: true,
      severity: 'pass',
      reason: 'launchd plist points at canonical runtime',
    });
  });

  it('blocks an approved runtime directory name that sits inside a worktree', () => {
    const result = checkLaunchdRuntime({
      workingDirectory: '/Users/example/Downloads/NanoClaw/.worktrees/some-topic/runtime-canonical',
      programArguments: ['/usr/bin/node', CANONICAL_DIST],
    });

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'launchd WorkingDirectory appears feature-derived',
    });
  });

  it('blocks an approved runtime directory name carrying a registered topic slug', () => {
    const result = checkLaunchdRuntime(
      {
        workingDirectory: '/Users/example/Library/Application Support/NanoClaw/some-topic/runtime-canonical',
        programArguments: ['/usr/bin/node', CANONICAL_DIST],
      },
      { knownTopicSlugs: ['some-topic'] },
    );

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'launchd WorkingDirectory appears feature-derived',
      details: { matchedTopicSlug: 'some-topic' },
    });
  });

  it('blocks a branch-derived runtime directory that was once hardcoded as exempt', () => {
    const result = checkLaunchdRuntime({
      workingDirectory: '/Users/example/Library/Application Support/NanoClaw/runtime-migrate-v2-integration',
      programArguments: ['/usr/bin/node', CANONICAL_DIST],
    });

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'launchd WorkingDirectory appears feature-derived',
    });
  });

  it('warns for feature-derived WorkingDirectory in diagnostic mode', () => {
    const result = checkLaunchdRuntime(
      {
        workingDirectory: '/Users/example/Library/Application Support/NanoClaw/runtime-reliability-message-fidelity',
        programArguments: ['/usr/bin/node', CANONICAL_DIST],
      },
      { enforcement: 'diagnostic' },
    );

    expect(result).toMatchObject({
      ok: false,
      severity: 'warning',
      reason: 'launchd WorkingDirectory appears feature-derived',
    });
  });

  it('blocks when WorkingDirectory contains a registered topic slug', () => {
    const result = checkLaunchdRuntime(
      {
        workingDirectory: '/Users/example/Library/Application Support/NanoClaw/reliability-message-fidelity-data',
        programArguments: ['/usr/bin/node', CANONICAL_DIST],
      },
      { knownTopicSlugs: ['reliability-message-fidelity'] },
    );

    expect(result).toMatchObject({
      ok: false,
      severity: 'block',
      reason: 'launchd WorkingDirectory appears feature-derived',
      details: {
        matchedTopicSlug: 'reliability-message-fidelity',
      },
    });
  });

  it('does not match topic slugs in the middle of unrelated path words', () => {
    const result = checkLaunchdRuntime(
      {
        workingDirectory: '/Users/example/Library/Application Support/NanoClaw/application-state',
        programArguments: ['/usr/bin/node', CANONICAL_DIST],
      },
      { knownTopicSlugs: ['app'] },
    );

    expect(result).toMatchObject({
      ok: true,
      severity: 'pass',
    });
  });

  it('requires a non-empty bypass reason when bypass is requested', () => {
    expect(bypassReason({ WORKFLOW_GUARD_BYPASS: '1', WORKFLOW_GUARD_REASON: 'recovery approved' })).toBe(
      'recovery approved',
    );
    expect(bypassReason({ WORKFLOW_GUARD_BYPASS: '1', WORKFLOW_GUARD_REASON: '   ' })).toBe('');
    expect(bypassReason({ WORKFLOW_GUARD_BYPASS: undefined, WORKFLOW_GUARD_REASON: 'ignored' })).toBe(null);
  });

  it('blocks feature branch commits without a topic', () => {
    expect(
      checkPreCommitTopic({
        branch: 'feature/reliability-message-fidelity',
        topics: [],
        changedFiles: ['src/core/router.ts'],
      }),
    ).toMatchObject({
      severity: 'block',
      reason: 'feature branch has no registered active topic',
    });
  });

  it('allows trunk commits without a topic', () => {
    expect(
      checkPreCommitTopic({
        branch: 'main',
        topics: [],
        changedFiles: ['src/core/router.ts'],
      }).severity,
    ).toBe('pass');
  });
});
