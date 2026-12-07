/**
 * `registerSweepJob` and the runner for fleet maintenance tasks.
 *
 * Merge rule: broadcast. Every job runs each sweep tick, in registration
 * order, guarded so a job still running from an earlier tick is not started
 * again. Names are unique per extension.
 *
 * Errors: a failing job is recorded and rethrown to the sweep, which logs it
 * with the job's failure label and goes on with the other jobs.
 */
import type { SweepMaintenanceTask } from '../../../shared/contracts/sweep-maintenance.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { rethrow, unique } from '../extension-scope.js';

export function sweepJobsApi(scope: ExtensionScope): ApiPart<'registerSweepJob'> {
  return {
    registerSweepJob: (job) => {
      unique(
        'sweep job',
        scope.store.sweepJobs.map((entry) => `${entry.extensionId}/${entry.job.name}`),
        `${scope.id}/${job.name}`,
      );
      scope.store.sweepJobs.push({
        extensionId: scope.id,
        job: {
          name: job.name,
          failureLabel: job.failureLabel,
          run: (ctx) =>
            scope.sync(
              `sweep-job/${job.name}`,
              { causationId: `sweep-job/${job.name}` },
              false,
              () => job.run(ctx),
              rethrow,
            ),
        },
      });
    },
  };
}

export interface SweepMaintenanceRunnerDeps {
  defer: (label: string, work: () => Promise<void>) => void;
  withWatchdog: (body: () => Promise<void>, timeoutMs: number, label: string) => Promise<void>;
}

const inFlight = new Set<string>();

export function _testOnly_resetSweepMaintenance(): void {
  inFlight.clear();
}

export function isSweepMaintenanceRunning(qualifiedId: string): boolean {
  return inFlight.has(qualifiedId);
}

export function runSweepMaintenance(
  tasks: readonly SweepMaintenanceTask[],
  now: Date,
  deps: SweepMaintenanceRunnerDeps,
): string[] {
  const started: string[] = [];
  for (const task of tasks) {
    const qualified = `${task.componentId}/${task.id}`;
    if (inFlight.has(qualified)) continue;
    inFlight.add(qualified);
    started.push(qualified);

    deps.defer(task.failureLabel ?? `${qualified} maintenance tick failed`, async () => {
      try {
        const body = async (): Promise<void> => {
          await task.run({ now });
        };
        if (task.watchdogMs === undefined) await body();
        else await deps.withWatchdog(body, task.watchdogMs, qualified);
      } finally {
        inFlight.delete(qualified);
      }
    });
  }
  return started;
}
