import type { LaunchdPlist } from './plist.js';
import path from 'node:path';
import { CANONICAL_BRANCH, type TopicRecord, type WorkflowResult } from './types.js';

export function pass(reason: string, details?: Record<string, unknown>): WorkflowResult {
  return { ok: true, severity: 'pass', reason, details };
}

export function warn(reason: string, nextAction?: string, details?: Record<string, unknown>): WorkflowResult {
  return { ok: false, severity: 'warning', reason, nextAction, details };
}

export function block(reason: string, nextAction?: string, details?: Record<string, unknown>): WorkflowResult {
  return { ok: false, severity: 'block', reason, nextAction, details };
}

export function resultToExitCode(result: WorkflowResult): number {
  if (result.severity === 'block') return 2;
  if (result.severity === 'warning') return 1;
  return 0;
}

export function bypassReason(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string | null {
  if (env.WORKFLOW_GUARD_BYPASS !== '1') return null;
  const reason = env.WORKFLOW_GUARD_REASON?.trim();
  return reason && reason.length > 0 ? reason : '';
}

export function checkCanonicalDeployContext(root: string, branch: string, canonical: string | null): WorkflowResult {
  if (canonical === null) {
    return block(
      'this host has not declared a canonical checkout',
      'Declare codeRoot in the installation storage-roots.json through setup before deploy.',
      { actual: root, platform: process.platform },
    );
  }
  if (root !== canonical) {
    return block('workflow deploy must run from the canonical checkout', `Run deploy from ${canonical}.`, {
      expected: canonical,
      actual: root,
    });
  }

  if (branch !== CANONICAL_BRANCH) {
    return block('workflow deploy must run from the canonical branch', `Switch to ${CANONICAL_BRANCH} before deploy.`, {
      expected: CANONICAL_BRANCH,
      actual: branch,
    });
  }

  return pass('deploy context is canonical', { root, branch });
}

export interface LaunchdRuntimeCheckOptions {
  canonicalCheckout?: string | null;
  enforcement?: 'deploy' | 'diagnostic';
  knownTopicSlugs?: string[];
  autostartDisabled?: boolean;
}

const APPROVED_RUNTIME_DIRECTORY_NAMES = new Set(['runtime-canonical']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function finalPathSegment(value: string): string {
  const segments = value.split('/').filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? '';
}

function pathContainsTopicSlug(path: string, slug: string): boolean {
  if (!slug) return false;
  const boundary = '[^a-z0-9]';
  return new RegExp(`(^|${boundary})${escapeRegExp(slug.toLowerCase())}(${boundary}|$)`).test(path.toLowerCase());
}

export function checkLaunchdRuntime(plist: LaunchdPlist, options: LaunchdRuntimeCheckOptions = {}): WorkflowResult {
  if (options.autostartDisabled) {
    return pass('launchd autostart disabled by marker', {
      workingDirectory: plist.workingDirectory,
      programArguments: plist.programArguments,
    });
  }

  const enforcement = options.enforcement ?? 'deploy';
  const target = plist.programArguments[1] ?? null;
  if (target === null) {
    return warn('launchd plist is missing ProgramArguments', 'Install the launchd plist or run NanoClaw manually.', {
      workingDirectory: plist.workingDirectory,
      programArguments: plist.programArguments,
    });
  }

  if (!options.canonicalCheckout) {
    return block('this host has not declared a canonical checkout', 'Declare codeRoot through setup before deploy.');
  }
  const canonicalDist = path.join(options.canonicalCheckout, 'dist', 'index.js');
  if (target !== canonicalDist) {
    return block(
      'launchd ProgramArguments does not point at the canonical checkout',
      'Fix com.nanoclaw.plist before deploy.',
      {
        expected: canonicalDist,
        actual: target,
      },
    );
  }

  const workingDirectory = plist.workingDirectory ?? '';
  const matchedTopicSlug = options.knownTopicSlugs
    ?.filter((slug) => slug.length > 0)
    .find((slug) => pathContainsTopicSlug(workingDirectory, slug));
  const worktreeDerived = workingDirectory.includes('.worktrees') || workingDirectory.includes('feature-');
  if (worktreeDerived || /runtime-[a-z0-9-]+/.test(workingDirectory) || matchedTopicSlug) {
    const approvedRuntimeDirectory =
      APPROVED_RUNTIME_DIRECTORY_NAMES.has(finalPathSegment(workingDirectory)) && !worktreeDerived && !matchedTopicSlug;
    if (!approvedRuntimeDirectory) {
      const details = {
        workingDirectory,
        matchedTopicSlug,
      };
      if (enforcement === 'diagnostic') {
        return warn(
          'launchd WorkingDirectory appears feature-derived',
          'Rewrite the launchd WorkingDirectory before deploy.',
          details,
        );
      }
      return block(
        'launchd WorkingDirectory appears feature-derived',
        'Rewrite the launchd WorkingDirectory to a canonical runtime directory before deploy.',
        details,
      );
    }
  }

  return pass('launchd plist points at canonical runtime', {
    programArguments: plist.programArguments,
    workingDirectory: plist.workingDirectory,
  });
}

const highRiskPrefixes = ['src/', 'container/', 'setup/', 'scripts/', '.claude/', 'docs/design/'];
const highRiskExact = new Set(['CLAUDE.md', 'AGENTS.md', 'package.json', 'pnpm-lock.yaml']);

export function isHighRiskFile(file: string): boolean {
  return highRiskExact.has(file) || highRiskPrefixes.some((prefix) => file.startsWith(prefix));
}

export function checkPreCommitTopic(args: {
  branch: string;
  topics: TopicRecord[];
  changedFiles: string[];
}): WorkflowResult {
  if (args.branch === CANONICAL_BRANCH) return pass('trunk commit allowed');
  const topic = args.topics.find((item) => item.branch === args.branch && item.status !== 'closed');
  if (!topic && args.changedFiles.some(isHighRiskFile)) {
    return block(
      'feature branch has no registered active topic',
      'Run pnpm workflow claim or switch to the registered worktree.',
    );
  }
  return pass('pre-commit topic check passed');
}
