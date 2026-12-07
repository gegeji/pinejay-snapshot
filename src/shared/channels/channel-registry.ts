import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';
import type { ChannelInboundEvent, ChannelInboundPolicy } from '../contracts/host-hooks.js';
import { log } from '../log.js';

const SETUP_RETRY_DELAYS_MS = [2000, 5000, 10000];

function isNetworkError(err: unknown): err is Error {
  return err instanceof Error && err.name === 'NetworkError';
}

const registry = new Map<string, ChannelRegistration>();
const activeAdapters = new Map<string, ChannelAdapter>();
const startingAdapters = new Map<string, ChannelAdapter>();
const initializationRuns = new Set<Promise<ChannelAdapterInitResult>>();
const ingressStopPromises = new Map<ChannelAdapter, Promise<void>>();
let acceptingAdapterStarts = true;
let adapterStartupAbort = new AbortController();

class ChannelAdapterStartupStoppedError extends Error {
  constructor() {
    super('Channel adapter startup stopped because host shutdown has begun');
    this.name = 'ChannelAdapterStartupStoppedError';
  }
}

export interface ChannelAdapterInitResult {
  started: string[];
  skipped: string[];
  failed: Array<{ channel: string; error: unknown }>;
}

export function resetChannelRegistryForTest(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Channel registry lifecycle reset is test-only');
  }
  if (initializationRuns.size > 0 || activeAdapters.size > 0 || startingAdapters.size > 0) {
    throw new Error('Cannot reset channel registry while adapters are starting or active; tear them down first');
  }

  registry.clear();
  ingressStopPromises.clear();
  acceptingAdapterStarts = true;
  adapterStartupAbort = new AbortController();
}

export function registerChannelAdapter(name: string, registration: ChannelRegistration): void {
  registry.set(name, registration);
}

let inboundPolicies: readonly ChannelInboundPolicy[] = [];

export function installExtensionChannels(registrations: {
  readonly channelAdapters: readonly { readonly name: string; readonly registration: ChannelRegistration }[];
  readonly channelInboundPolicies: readonly { readonly policy: ChannelInboundPolicy }[];
}): void {
  for (const { name, registration } of registrations.channelAdapters) {
    if (registry.has(name)) throw new Error(`Channel adapter ${name} is already registered`);
    registry.set(name, registration);
  }
  inboundPolicies = Object.freeze(registrations.channelInboundPolicies.map((entry) => entry.policy));
}

export function claimingInboundPolicy(event: ChannelInboundEvent): ChannelInboundPolicy | undefined {
  return inboundPolicies.find(
    (policy) =>
      (policy.channelTypes === undefined || policy.channelTypes.includes(event.channelType)) && policy.claims(event),
  );
}

export function getChannelAdapter(channelType: string): ChannelAdapter | undefined {
  return activeAdapters.get(channelType);
}

export function isChannelRegistered(channelType: string): boolean {
  return registry.has(channelType);
}

export function getActiveAdapters(): ChannelAdapter[] {
  return [...activeAdapters.values()];
}

export function getRegisteredChannelNames(): string[] {
  return [...registry.keys()];
}

export function getChannelContainerConfig(name: string): ChannelRegistration['containerConfig'] {
  return registry.get(name)?.containerConfig;
}

export function getChannelCapabilities(name: string): ChannelRegistration['capabilities'] {
  return registry.get(name)?.capabilities;
}

export function initChannelAdapters(
  setupFn: (adapter: ChannelAdapter) => ChannelSetup,
  channelNames?: readonly string[],
): Promise<ChannelAdapterInitResult> {
  if (!acceptingAdapterStarts) return Promise.reject(new ChannelAdapterStartupStoppedError());

  const run = initializeChannelAdapters(setupFn, channelNames);
  initializationRuns.add(run);
  void run.then(
    () => initializationRuns.delete(run),
    () => initializationRuns.delete(run),
  );
  return run;
}

async function initializeChannelAdapters(
  setupFn: (adapter: ChannelAdapter) => ChannelSetup,
  channelNames?: readonly string[],
): Promise<ChannelAdapterInitResult> {
  const result: ChannelAdapterInitResult = { started: [], skipped: [], failed: [] };
  const selectedNames = channelNames ? new Set(channelNames) : undefined;
  if (selectedNames) {
    for (const name of selectedNames) {
      if (!registry.has(name))
        result.failed.push({ channel: name, error: new Error(`Channel adapter is not registered: ${name}`) });
    }
  }
  for (const [name, registration] of registry) {
    if (selectedNames && !selectedNames.has(name)) continue;
    assertAdapterStartsOpen();
    let adapter: ChannelAdapter | null = null;
    let adapterNeedsCleanup = false;
    let cleanupIncomplete = false;
    try {
      adapter = await registration.factory();
      if (!adapter) {
        log.warn('Channel credentials missing, skipping', { channel: name });
        result.skipped.push(name);
        continue;
      }
      startingAdapters.set(name, adapter);
      adapterNeedsCleanup = true;
      assertAdapterStartsOpen();

      const setup = setupFn(adapter);
      let attempt = 0;
      while (true) {
        try {
          assertAdapterStartsOpen();
          await adapter.setup(setup);
          assertAdapterStartsOpen();
          break;
        } catch (err) {
          const cleanupFailures = await cleanupPartiallyStartedAdapter(name, adapter);
          adapterNeedsCleanup = false;
          if (cleanupFailures.length > 0) {
            cleanupIncomplete = true;
            throw combineStartupAndCleanupFailures(name, err, cleanupFailures);
          }
          if (err instanceof ChannelAdapterStartupStoppedError || !acceptingAdapterStarts) {
            throw new ChannelAdapterStartupStoppedError();
          }
          if (isNetworkError(err) && attempt < SETUP_RETRY_DELAYS_MS.length) {
            const delay = SETUP_RETRY_DELAYS_MS[attempt]!;
            log.warn('Channel adapter setup failed with network error, retrying', {
              channel: name,
              attempt: attempt + 1,
              delayMs: delay,
              err: err.message,
            });
            await waitForSetupRetry(delay);
            attempt += 1;
            adapterNeedsCleanup = true;
            continue;
          }
          throw err;
        }
      }
      activeAdapters.set(adapter.channelType, adapter);
      startingAdapters.delete(name);
      adapterNeedsCleanup = false;
      result.started.push(name);
      log.info('Channel adapter started', { channel: name, type: adapter.channelType });
    } catch (caught) {
      let err: unknown = caught;
      if (adapter && adapterNeedsCleanup) {
        const cleanupFailures = await cleanupPartiallyStartedAdapter(name, adapter);
        if (cleanupFailures.length > 0) {
          cleanupIncomplete = true;
          err = combineStartupAndCleanupFailures(name, err, cleanupFailures);
        }
      }
      if (!cleanupIncomplete) startingAdapters.delete(name);
      if (cleanupIncomplete || err instanceof ChannelAdapterStartupStoppedError || !acceptingAdapterStarts) throw err;
      result.failed.push({ channel: name, error: err });
      log.error('Failed to start channel adapter', { channel: name, err });
    }
  }
  return result;
}

function assertAdapterStartsOpen(): void {
  if (!acceptingAdapterStarts) throw new ChannelAdapterStartupStoppedError();
}

async function waitForSetupRetry(delayMs: number): Promise<void> {
  assertAdapterStartsOpen();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      adapterStartupAbort.signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ChannelAdapterStartupStoppedError());
    };
    adapterStartupAbort.signal.addEventListener('abort', onAbort, { once: true });
  });
  assertAdapterStartsOpen();
}

function beginStoppingAdapterIngress(name: string, adapter: ChannelAdapter): Promise<void> {
  const existing = ingressStopPromises.get(adapter);
  if (existing) return existing;

  let invoked: void | Promise<void>;
  try {
    invoked = adapter.stopAccepting?.();
  } catch (err) {
    invoked = Promise.reject(err);
  }
  const stopping = Promise.resolve(invoked).then(
    () => {
      log.info('Channel adapter stopped accepting inbound work', { channel: name });
    },
    (err) => {
      log.error('Failed to stop channel adapter ingress', { channel: name, err });
      throw err;
    },
  );
  ingressStopPromises.set(adapter, stopping);
  return stopping;
}

export function stopAcceptingChannelAdapterStarts(): void {
  if (acceptingAdapterStarts) {
    acceptingAdapterStarts = false;
    adapterStartupAbort.abort();
  }
  for (const [name, adapter] of activeAdapters) beginStoppingAdapterIngress(name, adapter);
  for (const [name, adapter] of startingAdapters) beginStoppingAdapterIngress(name, adapter);
}

function combineStartupAndCleanupFailures(name: string, startupFailure: unknown, cleanupFailures: unknown[]): Error {
  return new AggregateError(
    [startupFailure, ...cleanupFailures],
    `Channel adapter ${name} failed during startup and partial cleanup`,
  );
}

async function cleanupPartiallyStartedAdapter(name: string, adapter: ChannelAdapter): Promise<unknown[]> {
  const failures: unknown[] = [];
  try {
    await adapter.stopAccepting?.();
  } catch (err) {
    log.error('Failed to stop partially started channel adapter ingress', { channel: name, err });
    failures.push(err);
  }
  try {
    await adapter.teardown();
  } catch (err) {
    log.error('Failed to tear down partially started channel adapter', { channel: name, err });
    failures.push(err);
  }
  return failures;
}

export async function stopAcceptingChannelAdapters(): Promise<void> {
  stopAcceptingChannelAdapterStarts();
  const startupRuns = [...initializationRuns];
  const stops = [
    ...[...activeAdapters].map(([name, adapter]) => beginStoppingAdapterIngress(name, adapter)),
    ...[...startingAdapters].map(([name, adapter]) => beginStoppingAdapterIngress(name, adapter)),
  ];
  const [settledStops, settledStarts] = await Promise.all([Promise.allSettled(stops), Promise.allSettled(startupRuns)]);
  const failures = [
    ...settledStops.filter((item): item is PromiseRejectedResult => item.status === 'rejected'),
    ...settledStarts.filter(
      (item): item is PromiseRejectedResult =>
        item.status === 'rejected' && !(item.reason instanceof ChannelAdapterStartupStoppedError),
    ),
  ];
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((item) => item.reason),
      'One or more channel adapters failed while stopping inbound work',
    );
  }
}

export async function teardownChannelAdapters(): Promise<void> {
  const failures: unknown[] = [];
  try {
    await stopAcceptingChannelAdapters();
  } catch (err) {
    failures.push(err);
  }
  const adaptersToTeardown = new Map(activeAdapters);
  for (const [name, adapter] of startingAdapters) adaptersToTeardown.set(name, adapter);
  for (const [name, adapter] of adaptersToTeardown) {
    try {
      await adapter.teardown();
      log.info('Channel adapter stopped', { channel: name });
    } catch (err) {
      log.error('Failed to stop channel adapter', { channel: name, err });
      failures.push(err);
    }
  }
  activeAdapters.clear();
  startingAdapters.clear();
  if (failures.length > 0) {
    throw new AggregateError(failures, 'One or more channel adapters failed while stopping or tearing down');
  }
}
