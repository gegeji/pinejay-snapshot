import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';
import {
  HOST_SERVICE_PHASES,
  type HostService,
  type HostServiceContext,
  type HostServicePhase,
  type HostServiceProbe,
} from '../../shared/contracts/host-service.js';

export interface RegisteredHostService {
  readonly extensionId: string;
  readonly service: HostService<unknown>;
}

export interface HostServiceStopList {
  start<T>(
    name: string,
    start: () => T | Promise<T>,
    stop: (handle: T) => void | Promise<void>,
    options?: { stopTimeoutMs?: number },
  ): Promise<T>;
}

export interface HostServiceSupervisorOptions {
  readonly context: HostServiceContext;
  readonly recordEvent: (event: HostExtensionEvent) => unknown;
  readonly log: {
    info(message: string, detail?: Record<string, unknown>): void;
    warn(message: string, detail?: Record<string, unknown>): void;
    error(message: string, detail?: Record<string, unknown>): void;
  };
  readonly coreServices?: readonly RegisteredHostService[];
  readonly coreProbes?: () => readonly HostServiceProbe[];
}

export interface HostServicePhaseResult {
  readonly started: readonly string[];
  readonly degraded: readonly string[];
  readonly skipped: readonly string[];
}

export type HostServiceSealMoment = 'signal' | 'delivery';

export type HostServiceStagedStop = 'ingress' | 'accepted-work' | 'after-delivery';

type ServiceStatus = 'started' | 'degraded' | 'disabled' | 'skipped';

interface StartedService {
  readonly entry: RegisteredHostService;
  readonly handle: unknown;
  readonly stop: () => Promise<void>;
}

function qualifiedName(entry: RegisteredHostService): string {
  return `${entry.extensionId}/${entry.service.name}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function sealMomentOf(service: HostService<unknown>): HostServiceSealMoment | null {
  if (service.drain === 'after-delivery') return 'delivery';
  return service.phase === 'prepare' ? null : 'signal';
}

function stagedStopOf(service: HostService<unknown>): HostServiceStagedStop | null {
  if (service.drain) return service.drain;
  return service.phase === 'ingress' ? 'ingress' : null;
}

export function onceStop<T, R>(stop: (handle: T) => R | Promise<R>): (handle: T) => Promise<R> {
  let stopping: Promise<R> | undefined;
  return (handle: T) => {
    stopping ??= Promise.resolve().then(() => stop(handle));
    return stopping;
  };
}

export function boundedStop<T, R>(
  stop: (handle: T) => Promise<R>,
  timeoutMs: number,
  onTimeout: () => void,
): (handle: T) => Promise<R> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Host service stop timeout must be a positive finite number');
  }
  return (handle: T) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      stop(handle),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new Error(`Timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };
}

class TruncatedServiceStopError extends Error {
  constructor(name: string) {
    super(`Host service ${name} stopped but cut accepted work short`);
    this.name = 'TruncatedServiceStopError';
  }
}

function validateHostServices(services: readonly RegisteredHostService[]): void {
  const position = new Map<string, { index: number; phase: number }>();
  for (const [index, entry] of services.entries()) {
    const name = qualifiedName(entry);
    if (position.has(name)) throw new Error(`Duplicate Host service: ${name}`);
    const phase = HOST_SERVICE_PHASES.indexOf(entry.service.phase);
    if (phase < 0) throw new Error(`Host service ${name} has unknown phase ${String(entry.service.phase)}`);
    if (entry.service.drain && entry.service.phase !== 'listen' && entry.service.phase !== 'background') {
      throw new Error(`Host service ${name} may declare drain only in the listen or background phase`);
    }
    position.set(name, { index, phase });
  }
  for (const [index, entry] of services.entries()) {
    const name = qualifiedName(entry);
    const phase = HOST_SERVICE_PHASES.indexOf(entry.service.phase);
    for (const required of entry.service.requires ?? []) {
      const target = position.get(required);
      if (!target) throw new Error(`Host service ${name} requires missing service ${required}`);
      const earlier = target.phase < phase || (target.phase === phase && target.index < index);
      if (!earlier) {
        throw new Error(`Host service ${name} requires ${required}, which does not start before it`);
      }
    }
  }
}

export class HostServiceSupervisor {
  private readonly probes: HostServiceProbe[] = [];
  private readonly status = new Map<string, ServiceStatus>();
  private readonly started: StartedService[] = [];
  private readonly staged = new Map<StartedService, HostServiceStagedStop>();
  private readonly sealedMoments = new Set<HostServiceSealMoment>();
  private readonly sealedServices = new Set<StartedService>();
  private readonly context: HostServiceContext;

  private readonly services: readonly RegisteredHostService[];

  constructor(
    extensionServices: readonly RegisteredHostService[],
    private readonly options: HostServiceSupervisorOptions,
  ) {
    this.services = [...(options.coreServices ?? []), ...extensionServices];
    validateHostServices(this.services);
    this.context = Object.freeze({ ...options.context, probeTargets: () => this.probeTargets() });
  }

  probeTargets(): readonly HostServiceProbe[] {
    return [...(this.options.coreProbes?.() ?? []), ...this.probes];
  }

  async startPhase(phase: HostServicePhase, stopList?: HostServiceStopList): Promise<HostServicePhaseResult> {
    if ((phase === 'listen' || phase === 'background') && !stopList) {
      throw new Error(`Host service phase ${phase} needs a stop list`);
    }
    const started: string[] = [];
    const degraded: string[] = [];
    const skipped: string[] = [];
    for (const entry of this.services) {
      if (entry.service.phase !== phase) continue;
      const name = qualifiedName(entry);
      const unmet = (entry.service.requires ?? []).filter((required) => this.status.get(required) !== 'started');
      if (unmet.length > 0) {
        this.status.set(name, 'skipped');
        this.options.recordEvent({
          severity: 'warn',
          summary: `Host service ${name} skipped because a required service is not running`,
          detail: {
            kind: 'extension.service-skipped',
            componentId: entry.extensionId,
            service: entry.service.name,
            phase,
            unmet,
          },
        });
        skipped.push(name);
        continue;
      }
      if (entry.service.enabled && !entry.service.enabled(this.context)) {
        this.status.set(name, 'disabled');
        skipped.push(name);
        continue;
      }
      try {
        const handle = await this.startOne(entry, stopList);
        const probe = entry.service.probe?.(handle);
        if (probe) this.probes.push(probe);
        this.status.set(name, 'started');
        started.push(name);
        this.options.recordEvent({
          severity: 'info',
          summary: `Host service ${name} started`,
          detail: {
            kind: 'extension.started',
            componentId: entry.extensionId,
            service: entry.service.name,
            phase,
          },
        });
      } catch (error) {
        this.status.set(name, 'degraded');
        const failStart = entry.service.failure === 'fail-start';
        this.options.recordEvent({
          severity: failStart ? 'error' : 'warn',
          summary: failStart
            ? `Host service ${name} failed to start; Host startup stops`
            : `Host service ${name} failed to start; Host continues without it`,
          detail: {
            kind: 'extension.service-start-failed',
            componentId: entry.extensionId,
            service: entry.service.name,
            phase,
            failurePolicy: entry.service.failure,
            error: errorText(error),
          },
        });
        if (failStart) throw error;
        this.options.log.warn('Host service failed to start; continuing in degraded mode', {
          service: name,
          err: error,
        });
        degraded.push(name);
      }
    }
    return Object.freeze({
      started: Object.freeze(started),
      degraded: Object.freeze(degraded),
      skipped: Object.freeze(skipped),
    });
  }

  seal(moment: HostServiceSealMoment): void {
    this.sealedMoments.add(moment);
    for (const started of this.started) {
      if (sealMomentOf(started.entry.service) === moment) this.sealOne(started);
    }
  }

  async stopStaged(step: HostServiceStagedStop, defaultTimeoutMs: number): Promise<boolean> {
    const taken = [...this.staged].filter(([, stage]) => stage === step).map(([started]) => started);
    for (const started of taken) this.staged.delete(started);
    const ordered = step === 'after-delivery' ? taken.reverse() : taken;
    const stopOne = async (started: StartedService): Promise<boolean> => {
      const timeoutMs = started.entry.service.stopTimeoutMs ?? defaultTimeoutMs;
      let timedOut = false;
      try {
        await boundedStop(started.stop, timeoutMs, () => {
          timedOut = true;
          this.recordStopTimeout(started.entry, timeoutMs);
        })(undefined);
        return true;
      } catch (error) {
        if (!timedOut && !(error instanceof TruncatedServiceStopError)) {
          this.options.recordEvent({
            severity: 'error',
            summary: `Host service ${qualifiedName(started.entry)} failed to stop`,
            detail: {
              kind: 'extension.service-stop-failed',
              componentId: started.entry.extensionId,
              service: started.entry.service.name,
              phase: started.entry.service.phase,
              reason: 'error',
              error: errorText(error),
            },
          });
        }
        return false;
      }
    };
    if (step === 'ingress') return (await Promise.all(ordered.map(stopOne))).every(Boolean);
    let clean = true;
    for (const started of ordered) if (!(await stopOne(started))) clean = false;
    return clean;
  }

  private sealOne(started: StartedService): void {
    if (this.sealedServices.has(started)) return;
    this.sealedServices.add(started);
    try {
      started.entry.service.seal?.(started.handle);
    } catch (error) {
      this.options.recordEvent({
        severity: 'warn',
        summary: `Host service ${qualifiedName(started.entry)} failed to seal; shutdown continues`,
        detail: {
          kind: 'extension.service-stop-failed',
          componentId: started.entry.extensionId,
          service: started.entry.service.name,
          phase: started.entry.service.phase,
          reason: 'seal',
          error: errorText(error),
        },
      });
    }
  }

  private recordStopTimeout(entry: RegisteredHostService, timeoutMs: number): void {
    this.options.recordEvent({
      severity: 'warn',
      summary: `Host service ${qualifiedName(entry)} did not stop within ${timeoutMs} ms`,
      detail: {
        kind: 'extension.service-stop-timeout',
        componentId: entry.extensionId,
        service: entry.service.name,
        phase: entry.service.phase,
        reason: 'timeout',
        timeoutMs,
      },
    });
  }

  private makeStop(entry: RegisteredHostService, handle: unknown): () => Promise<void> {
    const { service } = entry;
    const stopOnce = onceStop(async (_: void) => {
      if ((await service.stop?.(handle)) === false) {
        this.options.recordEvent({
          severity: 'warn',
          summary: `Host service ${qualifiedName(entry)} stopped but cut accepted work short`,
          detail: {
            kind: 'extension.service-stop-failed',
            componentId: entry.extensionId,
            service: service.name,
            phase: service.phase,
            reason: 'truncated',
            error: 'stopped but cut accepted work short',
          },
        });
        throw new TruncatedServiceStopError(qualifiedName(entry));
      }
    });
    return () => stopOnce();
  }

  private register(entry: RegisteredHostService, handle: unknown): StartedService {
    const started: StartedService = { entry, handle, stop: this.makeStop(entry, handle) };
    this.started.push(started);
    const moment = sealMomentOf(entry.service);
    if (moment && this.sealedMoments.has(moment)) this.sealOne(started);
    return started;
  }

  private async startOne(entry: RegisteredHostService, stopList: HostServiceStopList | undefined): Promise<unknown> {
    const { service } = entry;
    if (this.sealedMoments.has('signal')) {
      throw new Error(`Cannot start Host service ${qualifiedName(entry)} after shutdown was requested`);
    }
    const start = () => service.start(this.context);
    const staged = stagedStopOf(service);
    if (staged) {
      const handle = await Promise.resolve().then(start);
      const started = this.register(entry, handle);
      this.staged.set(started, staged);
      return handle;
    }
    if (!stopList) return Promise.resolve().then(start);
    let registered: StartedService | undefined;
    let stop = (handle: unknown) => (registered ?? this.register(entry, handle)).stop();
    if (service.stopTimeoutMs !== undefined) {
      const timeoutMs = service.stopTimeoutMs;
      stop = boundedStop(stop, timeoutMs, () => this.recordStopTimeout(entry, timeoutMs));
    }
    return stopList.start(
      service.name,
      async () => {
        const handle = await start();
        registered = this.register(entry, handle);
        return handle;
      },
      stop,
      service.stopTimeoutMs !== undefined ? { stopTimeoutMs: service.stopTimeoutMs } : undefined,
    );
  }
}
