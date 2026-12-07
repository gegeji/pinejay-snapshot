import type { HostShutdownCoreSteps, HostShutdownStepResults } from './shutdown-sequence.js';
import { canCloseHostStores } from './store-close.js';

export type CleanupStepResult<T> = { ok: true; value: T } | { ok: false };

export interface CoreStopLog {
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
  error(message: string, detail?: Record<string, unknown>): void;
}

export interface CoreStopBounds {
  readonly inboundDrainMs: number;
  readonly channelIngressMs: number;
  readonly backgroundMs: number;
  readonly finalDeliveryAdmissionMs: number;
  readonly deliverySettleMs: number;
  readonly hostListenersMs: number;
  readonly channelTeardownMs: number;
}

const CORE_STOP_BOUNDS: CoreStopBounds = Object.freeze({
  inboundDrainMs: 5_000,
  channelIngressMs: 10_000,
  backgroundMs: 15_000,
  finalDeliveryAdmissionMs: 15_000,
  deliverySettleMs: 30_000,
  hostListenersMs: 35_000,
  channelTeardownMs: 15_000,
});

export interface CoreDeliveryStop {
  stopScheduling(): void;
  waitForCurrent(): Promise<void>;
  finalDrain(options: { deadlineAt: number }): Promise<{ sessionsVisited: number; deadlineReached: boolean }>;
}

export interface CoreContainerStopResult {
  remainingSessionIds: readonly string[];
  pendingWakeCount: number;
  exitedCount: number;
  observedActiveTurnCount: number;
  elapsedMs: number;
}

export interface CoreStopDeps {
  readonly log: CoreStopLog;
  readonly reason: () => string;
  closeAdmission(): void;
  beginBackgroundStop(): Promise<readonly unknown[]>;
  stopInboundAdmission(): void;
  stopChannelIngress(): unknown;
  drainInFlight(timeoutMs: number): Promise<{ drained: boolean; remaining: number }>;
  startupReplay(): Promise<void> | undefined;
  clearStartupReplay(): void;
  stopContainers(reason: string): Promise<CoreContainerStopResult>;
  delivery(): CoreDeliveryStop | undefined;
  releaseDelivery(): void;
  teardownChannels(): unknown;
  closeListeners(): Promise<readonly { readonly error: unknown }[]>;
  closePreparedResources(): Promise<readonly unknown[]>;
  closeDb(): void;
}

async function runCleanupStep<T>(
  log: CoreStopLog,
  name: string,
  work: () => T | Promise<T>,
): Promise<CleanupStepResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (err) {
    log.error('Shutdown step failed; continuing with remaining cleanup', { name, err });
    return { ok: false };
  }
}

async function settleCleanupStep<T>(
  log: CoreStopLog,
  name: string,
  work: Promise<T>,
  timeoutMs: number,
): Promise<CleanupStepResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = work.then<CleanupStepResult<T>, CleanupStepResult<T>>(
    (value) => ({ ok: true, value }),
    (err) => {
      log.error('Shutdown step failed; continuing with remaining cleanup', { name, err });
      return { ok: false };
    },
  );
  const timeout = new Promise<CleanupStepResult<T>>((resolve) => {
    timer = setTimeout(() => {
      log.error('Shutdown step exceeded its total wait; process exit will release remaining resources', {
        name,
        timeoutMs,
      });
      resolve({ ok: false });
    }, timeoutMs);
  });
  const result = await Promise.race([settled, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

function runBoundedCleanupStep<T>(
  log: CoreStopLog,
  name: string,
  work: () => T | Promise<T>,
  timeoutMs: number,
): Promise<CleanupStepResult<T>> {
  return settleCleanupStep(log, name, Promise.resolve().then(work), timeoutMs);
}

export function createCoreStopSteps(
  deps: CoreStopDeps,
  bounds: CoreStopBounds = CORE_STOP_BOUNDS,
): HostShutdownCoreSteps {
  const { log } = deps;

  async function stopIngress(): Promise<boolean> {
    deps.stopInboundAdmission();
    const channels = await runBoundedCleanupStep(
      log,
      'channel ingress',
      () => deps.stopChannelIngress(),
      bounds.channelIngressMs,
    );
    let clean = channels.ok;
    const drain = await deps.drainInFlight(bounds.inboundDrainMs);
    if (!drain.drained) {
      log.warn('Inbound drain timed out; journaled routes replay next boot', {
        remaining: drain.remaining,
        timeoutMs: bounds.inboundDrainMs,
      });
      clean = false;
    } else {
      log.info('Inbound and action drain complete', {});
    }
    const replay = deps.startupReplay();
    const startupReplay = replay
      ? await settleCleanupStep(log, 'startup inbound replay', replay, bounds.inboundDrainMs)
      : ({ ok: true, value: undefined } as const);
    if (startupReplay.ok) deps.clearStartupReplay();
    else clean = false;
    return clean;
  }

  async function stopContainers(): Promise<boolean> {
    const reason = deps.reason();
    const stopped = await runCleanupStep(log, 'agent containers', async () => {
      const result = await deps.stopContainers(reason);
      if (result.remainingSessionIds.length > 0 || result.pendingWakeCount > 0) {
        log.warn('Container shutdown reached its shared deadline', {
          reason,
          remainingSessionIds: result.remainingSessionIds,
          pendingWakeCount: result.pendingWakeCount,
          elapsedMs: result.elapsedMs,
        });
        return false;
      }
      log.info('Container shutdown complete', {
        reason,
        stopped: result.exitedCount,
        activeTurnsObserved: result.observedActiveTurnCount,
        elapsedMs: result.elapsedMs,
      });
      return true;
    });
    return stopped.ok && stopped.value;
  }

  async function stopDelivery(): Promise<boolean> {
    const delivery = deps.delivery();
    if (!delivery) {
      deps.releaseDelivery();
      return true;
    }
    delivery.stopScheduling();
    const current = await settleCleanupStep(
      log,
      'current delivery polls',
      delivery.waitForCurrent(),
      bounds.deliverySettleMs,
    );
    let settled = current.ok;
    if (settled) {
      const finalPass = await settleCleanupStep(
        log,
        'final delivery pass',
        delivery.finalDrain({ deadlineAt: Date.now() + bounds.finalDeliveryAdmissionMs }),
        bounds.deliverySettleMs,
      );
      settled = finalPass.ok;
      if (finalPass.ok) {
        log.info('Final delivery pass complete', {
          reason: deps.reason(),
          sessionsVisited: finalPass.value.sessionsVisited,
          deadlineReached: finalPass.value.deadlineReached,
        });
      }
    }
    if (settled) deps.releaseDelivery();
    return settled;
  }

  async function closeListenersAndStores(results: HostShutdownStepResults): Promise<boolean> {
    const channels = await runBoundedCleanupStep(
      log,
      'channel teardown',
      () => deps.teardownChannels(),
      bounds.channelTeardownMs,
    );
    const host = await runBoundedCleanupStep(
      log,
      'host listeners',
      async () => {
        const failures = await deps.closeListeners();
        if (failures.length > 0) {
          throw new AggregateError(
            failures.map((failure) => failure.error),
            'One or more host listeners failed to close',
          );
        }
      },
      bounds.hostListenersMs,
    );
    const state = {
      inboundStoppedCleanly: results.ingress,
      acceptedWorkStoppedCleanly: results.acceptedWork,
      backgroundStoppedCleanly: results.background,
      containersStoppedCleanly: results.containers,
      deliveryStoppedCleanly: results.delivery,
      channelsStoppedCleanly: channels.ok,
      hostListenersStoppedCleanly: host.ok,
    };
    if (!canCloseHostStores(state)) {
      log.warn('Skipping database close because accepted work is still unresolved', state);
      return false;
    }
    const prepared = await runCleanupStep(log, 'prepared extension resources', async () => {
      const failures = await deps.closePreparedResources();
      if (failures.length) throw new Error('Prepared extension resources did not stop cleanly');
    });
    const central = await runCleanupStep(log, 'central database', () => deps.closeDb());
    return prepared.ok && central.ok;
  }

  return {
    closeAdmission: () => deps.closeAdmission(),
    beginBackgroundStop: () => void deps.beginBackgroundStop(),
    stopIngress,
    stopAcceptedWork: async () => true,
    awaitBackground: async () => {
      const background = await settleCleanupStep(
        log,
        'background workers',
        deps.beginBackgroundStop(),
        bounds.backgroundMs,
      );
      return background.ok && background.value.length === 0;
    },
    stopContainers,
    stopDelivery,
    closeListenersAndStores,
  };
}
