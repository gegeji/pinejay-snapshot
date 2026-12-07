import { bypassReason, resultToExitCode } from './checks.js';
import { runBackup, runRestore } from './backup.js';
import { stateReport } from './state-report-command.js';
import { storageMigrate } from './storage-migrate-command.js';
import {
  archCheck,
  claimTopic,
  closeWorktree,
  deploy,
  deployCheck,
  doctor,
  gitIntegrationHook,
  gitPreCommit,
  gitPrePush,
  integrateDone,
  integrateStart,
  openWorktree,
  planDeploy,
  rollbackStage4e,
  sessionStart,
  smoke,
  status,
  sweepTopics,
  topicDone,
} from './commands.js';
import {
  assertStage4eRollbackCommandShapes,
  parseRollbackCommandJson,
  STAGE4D_ROLLBACK_COMMIT,
  type RollbackCommandVector,
} from '../host-runtime/rollback-command.js';
import { currentBranch, mergeBase as gitMergeBase, repoRoot, sourceCommits } from './git.js';
import { appendAudit } from './state.js';
import { CANONICAL_BRANCH } from './types.js';
import type { WorkflowResult } from './types.js';

function printResult(result: WorkflowResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(result.reason);
  if (result.nextAction) console.log(`Next action: ${result.nextAction}`);
}

function valueAfter(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

function allAfter(argv: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) values.push(argv[i + 1]);
  }
  return values;
}

export function parseStage4eRollbackArguments(
  argv: string[],
):
  { ok: true; codeCommand: RollbackCommandVector; buildCommand: RollbackCommandVector } | { ok: false; error: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === 'rollback-stage4e' || argument === '--json') continue;
    if (argument === '--code-command-json' || argument === '--build-command-json') {
      if (values.has(argument)) return { ok: false, error: `Duplicate ${argument}.` };
      const value = argv[index + 1];
      if (value === undefined) return { ok: false, error: `Missing value for ${argument}.` };
      values.set(argument, value);
      index += 1;
      continue;
    }
    return { ok: false, error: `Unknown Stage 4e rollback argument: ${argument}` };
  }
  const codeSource = values.get('--code-command-json');
  const buildSource = values.get('--build-command-json');
  if (!codeSource || !buildSource) {
    return {
      ok: false,
      error: 'Stage 4e rollback requires both --code-command-json and --build-command-json.',
    };
  }
  try {
    const codeCommand = parseRollbackCommandJson(codeSource, 'code command');
    const buildCommand = parseRollbackCommandJson(buildSource, 'build command');
    assertStage4eRollbackCommandShapes(codeCommand, buildCommand);
    return {
      ok: true,
      codeCommand,
      buildCommand,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function blockResult(reason: string, nextAction = 'Run pnpm workflow status or pnpm workflow doctor.'): WorkflowResult {
  return {
    ok: false,
    severity: 'block',
    reason,
    nextAction,
  };
}

const inspectionCommands = new Set([
  'arch-check',
  'status',
  'doctor',
  'deploy-check',
  'plan-deploy',
  'state-report',
  'storage-migrate',
  'git-pre-commit',
  'git-pre-push',
  'git-pre-merge-commit',
  'git-pre-rebase',
  'git-post-commit',
  'git-post-merge',
  'git-post-rewrite',
]);

function isTool(value: string): value is 'claude' | 'codex' | 'other' {
  return value === 'claude' || value === 'codex' || value === 'other';
}

function defaultBranch(cwd: string): string {
  try {
    return currentBranch(repoRoot(cwd)) || CANONICAL_BRANCH;
  } catch {
    return CANONICAL_BRANCH;
  }
}

function auditRoot(cwd: string): string {
  try {
    return repoRoot(cwd);
  } catch {
    return cwd;
  }
}

function recordBypass(cwd: string, command: string, reason: string): void {
  const root = auditRoot(cwd);
  appendAudit(root, {
    event: 'bypass',
    command,
    branch: defaultBranch(cwd),
    cwd,
    reason,
  });
}

function integrationSnapshot(
  cwd: string,
  source: string,
  target: string,
  explicitMergeBase: string | null,
): { mergeBase: string; commits: ReturnType<typeof sourceCommits> } | null {
  const mergeBase =
    explicitMergeBase ??
    (() => {
      try {
        return gitMergeBase(repoRoot(cwd), target, source);
      } catch {
        return null;
      }
    })();
  if (mergeBase === null) return null;

  try {
    return { mergeBase, commits: sourceCommits(repoRoot(cwd), mergeBase, source) };
  } catch {
    if (explicitMergeBase !== null) return { mergeBase, commits: [] };
    return null;
  }
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()): number {
  const json = argv.includes('--json');
  const command = argv.find((arg) => !arg.startsWith('--')) ?? 'status';
  const guardBypassReason = bypassReason();

  let result: WorkflowResult;
  if (guardBypassReason === '') {
    result = blockResult(
      'WORKFLOW_GUARD_REASON is required when WORKFLOW_GUARD_BYPASS=1',
      'Set WORKFLOW_GUARD_REASON to the approved recovery reason, or unset WORKFLOW_GUARD_BYPASS.',
    );
    printResult(result, json);
    return resultToExitCode(result);
  }

  try {
    if (guardBypassReason !== null && command !== 'plan-deploy') recordBypass(cwd, command, guardBypassReason);

    if (command === 'status') result = status({ cwd });
    else if (command === 'doctor') result = doctor({ cwd });
    else if (command === 'arch-check') {
      result = archCheck(
        { cwd },
        {
          against: valueAfter(argv, '--against') ?? 'HEAD',
          report: argv.includes('--report'),
        },
      );
    } else if (command === 'deploy-check') result = deployCheck({ cwd });
    else if (command === 'deploy') result = deploy({ cwd }, { force: argv.includes('--force') });
    else if (command === 'rollback-stage4e') {
      const parsed = parseStage4eRollbackArguments(argv);
      result = parsed.ok
        ? rollbackStage4e({ cwd }, { codeCommand: parsed.codeCommand, buildCommand: parsed.buildCommand })
        : blockResult(
            parsed.error,
            `Run pnpm workflow rollback-stage4e --code-command-json '["git","-c","core.hooksPath=/dev/null","switch","--detach","${STAGE4D_ROLLBACK_COMMIT}"]' --build-command-json '["build"]'.`,
          );
    } else if (command === 'plan-deploy') {
      const since = valueAfter(argv, '--since');
      result = since
        ? planDeploy({ cwd }, { since, to: valueAfter(argv, '--to') ?? 'HEAD' })
        : blockResult(
            'Missing --since ref for workflow plan-deploy.',
            'Run pnpm workflow plan-deploy --since <ref> [--to <ref>] [--json].',
          );
    } else if (command === 'smoke') result = smoke({ cwd }, valueAfter(argv, '--profile') ?? '');
    else if (command === 'git-pre-commit') result = gitPreCommit({ cwd });
    else if (command === 'git-pre-push') result = gitPrePush({ cwd });
    else if (command === 'git-pre-merge-commit') result = gitIntegrationHook({ cwd }, command);
    else if (command === 'git-pre-rebase') result = gitIntegrationHook({ cwd }, command);
    else if (command === 'git-post-commit') result = gitIntegrationHook({ cwd }, command);
    else if (command === 'git-post-merge') result = gitIntegrationHook({ cwd }, command);
    else if (command === 'git-post-rewrite') result = gitIntegrationHook({ cwd }, command);
    else if (command === 'claim') {
      const slug = valueAfter(argv, 'claim');
      if (!slug || slug.startsWith('--')) {
        result = blockResult(
          'Missing topic slug for workflow claim.',
          'Run pnpm workflow claim <topic-slug> --plan <path>.',
        );
      } else {
        result = claimTopic(
          { cwd },
          {
            slug,
            plan: valueAfter(argv, '--plan'),
            branch: valueAfter(argv, '--branch') ?? defaultBranch(cwd),
            scope: allAfter(argv, '--scope'),
          },
        );
      }
    } else if (command === 'session-start') {
      const tool = valueAfter(argv, '--tool') ?? 'other';
      if (!isTool(tool)) {
        result = blockResult('Unknown workflow session tool.', 'Use --tool claude, --tool codex, or --tool other.');
      } else {
        result = sessionStart(
          { cwd },
          {
            tool,
            intent: valueAfter(argv, '--intent') ?? 'implementation session',
            topic: valueAfter(argv, '--topic'),
            branch: valueAfter(argv, '--branch') ?? defaultBranch(cwd),
          },
        );
      }
    } else if (command === 'integrate-start') {
      const source = valueAfter(argv, 'integrate-start');
      if (!source || source.startsWith('--')) {
        result = blockResult('Missing source branch for workflow integrate-start.');
      } else {
        const target = valueAfter(argv, '--target') ?? 'main';
        const snapshot = integrationSnapshot(cwd, source, target, valueAfter(argv, '--merge-base'));
        result =
          snapshot === null
            ? blockResult(
                'Could not inspect source branch for workflow integrate-start.',
                'Fetch the source branch or pass --merge-base during explicit recovery.',
              )
            : integrateStart({ cwd }, { source, target, mergeBase: snapshot.mergeBase, commits: snapshot.commits });
      }
    } else if (command === 'integrate-done') {
      const source = valueAfter(argv, 'integrate-done');
      result =
        !source || source.startsWith('--')
          ? blockResult(
              'Missing source branch for workflow integrate-done.',
              'Run pnpm workflow integrate-done <source> [--target <target>].',
            )
          : integrateDone({ cwd }, { source, target: valueAfter(argv, '--target') ?? null });
    } else if (command === 'open-worktree') {
      const slug = valueAfter(argv, 'open-worktree');
      result =
        !slug || slug.startsWith('--')
          ? blockResult('Missing topic slug for workflow open-worktree.')
          : openWorktree({ cwd }, slug);
    } else if (command === 'close-worktree') {
      const slug = valueAfter(argv, 'close-worktree');
      result =
        !slug || slug.startsWith('--')
          ? blockResult('Missing topic slug for workflow close-worktree.')
          : closeWorktree({ cwd }, slug);
    } else if (command === 'topic-done') {
      const slug = valueAfter(argv, 'topic-done');
      result =
        !slug || slug.startsWith('--')
          ? blockResult(
              'Missing topic slug for workflow topic-done.',
              'Run pnpm workflow topic-done <topic-slug> [--note "..."].',
            )
          : topicDone({ cwd }, { slug, note: valueAfter(argv, '--note') });
    } else if (command === 'sweep') {
      result = sweepTopics({ cwd }, { auto: argv.includes('--auto') });
    } else if (command === 'storage-migrate') {
      result = storageMigrate({ cwd }, { copy: argv.includes('--copy'), hash: argv.includes('--hash') });
    } else if (command === 'state-report') {
      result = stateReport({ cwd }, { all: argv.includes('--all') });
    } else if (command === 'backup') {
      result = runBackup({ cwd }, { outDir: valueAfter(argv, '--out') ?? undefined });
    } else if (command === 'restore') {
      const archive = valueAfter(argv, 'restore');
      if (!archive || archive.startsWith('--')) {
        result = blockResult(
          'Missing archive path for workflow restore.',
          'Run pnpm workflow restore <archive-path> [--yes] [--include chronicle|feed] [--out <dir>].',
        );
      } else {
        result = runRestore({ cwd }, archive, {
          yes: argv.includes('--yes'),
          outDir: valueAfter(argv, '--out') ?? undefined,
          includeDatabases: allAfter(argv, '--include').flatMap((value) => value.split(',').filter(Boolean)),
        });
      }
    } else {
      result = blockResult(`Unknown workflow command: ${command}`);
    }
  } catch (err) {
    result = {
      ok: false,
      severity: 'block',
      reason: 'Workflow command failed before producing a result',
      nextAction: 'Run pnpm workflow doctor from a valid NanoClaw git checkout.',
      details: {
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }

  if (guardBypassReason && result.severity !== 'pass') {
    result = inspectionCommands.has(command)
      ? {
          ok: true,
          severity: 'pass',
          reason: `guard bypass (approved): ${result.reason}`,
          details: {
            bypassReason: guardBypassReason,
            bypassed: { severity: result.severity, reason: result.reason, nextAction: result.nextAction },
          },
        }
      : {
          ...result,
          reason: `${result.reason} (guard bypass recorded, not applied: ${command} did not run)`,
          details: {
            ...(result.details ?? {}),
            bypassReason: guardBypassReason,
            bypassApplied: false,
          },
        };
  }

  printResult(result, json);
  return resultToExitCode(result);
}
