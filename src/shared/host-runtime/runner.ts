export type StopHostResource = () => void | Promise<void>;

export interface HostResourceStopFailure {
  name: string;
  error: unknown;
}

export interface HostResourceRunnerOptions {
  stopTimeoutMs?: number;
}

export interface HostResourceStartOptions {
  stopTimeoutMs?: number;
}

interface StartedHostResource {
  name: string;
  stop: StopHostResource;
  stopTimeoutMs: number;
}

type HostResourceStopOutcome = { ok: true } | { ok: false; error: unknown };

export class HostResourceRunner {
  private readonly started: StartedHostResource[] = [];
  private readonly pendingStarts = new Set<Promise<unknown>>();
  private acceptingStarts = true;
  private cleanupPromise: Promise<readonly HostResourceStopFailure[]> | undefined;
  private readonly stopTimeoutMs: number;

  constructor(
    private readonly reportStopFailure: (failure: HostResourceStopFailure) => void | Promise<void>,
    options: HostResourceRunnerOptions = {},
  ) {
    this.stopTimeoutMs = options.stopTimeoutMs ?? 10_000;
    if (!Number.isFinite(this.stopTimeoutMs) || this.stopTimeoutMs <= 0) {
      throw new Error('Host resource stop timeout must be a positive finite number');
    }
  }

  async start<T>(
    name: string,
    start: () => T | Promise<T>,
    stop: (handle: T) => void | Promise<void>,
    options: HostResourceStartOptions = {},
  ): Promise<T> {
    if (!this.acceptingStarts) {
      throw new Error(`Cannot start host resource ${name} after shutdown was requested`);
    }
    const stopTimeoutMs = options.stopTimeoutMs ?? this.stopTimeoutMs;
    if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs <= 0) {
      throw new Error(`Host resource ${name} stop timeout must be a positive finite number`);
    }

    const pending = (async () => {
      const handle = await start();
      this.started.push({ name, stop: () => stop(handle), stopTimeoutMs });
      if (!this.acceptingStarts) {
        throw new Error(`Host resource ${name} finished starting after shutdown was requested`);
      }
      return handle;
    })();
    this.pendingStarts.add(pending);
    try {
      return await pending;
    } finally {
      this.pendingStarts.delete(pending);
    }
  }

  stopAcceptingStarts(): void {
    this.acceptingStarts = false;
  }

  cleanup(): Promise<readonly HostResourceStopFailure[]> {
    if (!this.cleanupPromise) {
      this.stopAcceptingStarts();
      this.cleanupPromise = this.stopStartedResources();
    }
    return this.cleanupPromise;
  }

  stopAllThenWait(): Promise<readonly HostResourceStopFailure[]> {
    if (!this.cleanupPromise) {
      this.stopAcceptingStarts();
      this.cleanupPromise = this.stopAllStartedResourcesThenWait();
    }
    return this.cleanupPromise;
  }

  private async stopStartedResources(): Promise<readonly HostResourceStopFailure[]> {
    await Promise.allSettled([...this.pendingStarts]);
    const failures: HostResourceStopFailure[] = [];
    for (const resource of this.started.splice(0).reverse()) {
      const outcome = await this.beginStopWithTimeout(resource);
      if (!outcome.ok) this.recordStopFailure(failures, resource, outcome.error);
    }
    return failures;
  }

  private async stopAllStartedResourcesThenWait(): Promise<readonly HostResourceStopFailure[]> {
    const stops: Array<{ resource: StartedHostResource; outcome: Promise<HostResourceStopOutcome> }> = [];
    const beginRecordedStops = () => {
      for (const resource of this.started.splice(0).reverse()) {
        stops.push({ resource, outcome: this.beginStopWithTimeout(resource) });
      }
    };
    beginRecordedStops();

    if (this.pendingStarts.size > 0) {
      await Promise.allSettled([...this.pendingStarts]);
      beginRecordedStops();
    }

    const failures: HostResourceStopFailure[] = [];
    for (const stop of stops) {
      const outcome = await stop.outcome;
      if (!outcome.ok) this.recordStopFailure(failures, stop.resource, outcome.error);
    }
    return failures;
  }

  private beginStopWithTimeout(resource: StartedHostResource): Promise<HostResourceStopOutcome> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stopping: Promise<void>;
    try {
      stopping = Promise.resolve(resource.stop());
    } catch (error) {
      return Promise.resolve({ ok: false, error });
    }

    return Promise.race<HostResourceStopOutcome>([
      stopping.then<HostResourceStopOutcome, HostResourceStopOutcome>(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      ),
      new Promise<HostResourceStopOutcome>((resolve) => {
        timeout = setTimeout(() => {
          resolve({ ok: false, error: new Error(`Timed out after ${resource.stopTimeoutMs} ms`) });
        }, resource.stopTimeoutMs);
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
  }

  private recordStopFailure(failures: HostResourceStopFailure[], resource: StartedHostResource, error: unknown): void {
    const failure = { name: resource.name, error };
    failures.push(failure);
    try {
      const reporting = this.reportStopFailure(failure);
      void Promise.resolve(reporting).catch(() => {});
    } catch {}
  }
}
