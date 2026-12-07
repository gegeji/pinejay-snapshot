import { getDb } from '../db/connection.js';
import { recordRuntimeEvent } from '../db/runtime-events.js';
import { runAggregatorTick } from './tick.js';
import { allRules } from './rules/index.js';
import { log } from '../log.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../runtime/non-overlapping-periodic-task.js';

let periodicTask: NonOverlappingPeriodicTask | null = null;
const alreadyStopped = Promise.resolve();

export interface StartAggregatorOptions {
  tickIntervalMs?: number;
  _testHooks?: {
    onTick?: () => void;
  };
}

export function startAggregator(opts: StartAggregatorOptions = {}): void {
  if (periodicTask && !periodicTask.isStopped()) {
    log.info('Aggregator already running, skipping double-start');
    return;
  }
  const interval = opts.tickIntervalMs ?? 60_000;

  const tickOnce = async (): Promise<void> => {
    try {
      await runAggregatorTick({
        db: getDb(),
        rules: allRules,
        now: new Date(),
        emit: async (c) => {
          recordRuntimeEvent({
            severity: c.severity,
            summary: c.summary,
            agentGroupId: c.agentGroupId,
            sessionId: c.sessionId,
            taskId: c.taskId,
            causationId: c.causationId,
            detail: c.detail,
          });
        },
      });
    } catch (err) {
      log.error('Aggregator tick failed', { err });
    } finally {
      opts._testHooks?.onTick?.();
    }
  };

  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: interval,
    runImmediately: true,
    tick: tickOnce,
  });
  periodicTask.start();
  log.info('Aggregator started', { intervalMs: interval });
}

export function stopAggregator(): Promise<void> {
  if (!periodicTask) return alreadyStopped;
  const wasRunning = periodicTask.isRunning();
  const stopped = periodicTask.stop();
  if (wasRunning) {
    log.info('Aggregator stopped');
  }
  return stopped;
}
