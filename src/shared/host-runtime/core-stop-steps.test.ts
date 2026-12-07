import { describe, expect, it } from 'vitest';

import type { HostService } from '../contracts/host-service.js';
import { HostServiceSupervisor, type RegisteredHostService } from '../../core/extension-runtime/host-services.js';
import { createCoreStopSteps, type CoreStopBounds, type CoreStopDeps } from './core-stop-steps.js';
import { HostResourceRunner } from './runner.js';
import { HostShutdownSequence } from './shutdown-sequence.js';

const BOUNDS: CoreStopBounds = {
  inboundDrainMs: 50,
  channelIngressMs: 50,
  backgroundMs: 50,
  finalDeliveryAdmissionMs: 50,
  deliverySettleMs: 50,
  hostListenersMs: 50,
  channelTeardownMs: 50,
};

const silentLog = { info() {}, warn() {}, error() {} };

interface Options {
  readonly truncatedAfterDelivery?: boolean;
  readonly drainTimesOut?: boolean;
  readonly withDelivery?: boolean;
  readonly accepted?: AcceptedWork;
}

interface AcceptedWork {
  routing: string[];
  inbound: Map<string, 'pending' | 'completed'>;
  turns: string[];
  outbound: string[];
  delivered: string[];
  containerDeadline?: boolean;
  atStoreClose?: { inbound: Record<string, string>; delivered: string[] };
}

async function startHost(options: Options = {}) {
  const events: string[] = [];
  const record = (event: string) => () => {
    events.push(event);
  };
  const background = new HostResourceRunner(() => undefined);
  const listeners = new HostResourceRunner(() => undefined);
  const prepared = new HostResourceRunner(() => undefined);

  const service = (extensionId: string, value: HostService<string>): RegisteredHostService => ({
    extensionId,
    service: value as HostService<unknown>,
  });
  const services: RegisteredHostService[] = [
    service('store', {
      name: 'db',
      phase: 'prepare',
      failure: 'fail-start',
      start: () => 'db',
      stop: record('stop prepared store'),
    }),
    service('listener', {
      name: 'http',
      phase: 'listen',
      failure: 'fail-start',
      start: () => 'http',
      seal: record('seal listener'),
      stop: record('stop listener'),
    }),
    service('video-transcription', {
      name: 'job manager',
      phase: 'background',
      failure: 'fail-start',
      drain: 'accepted-work',
      start: () => 'jobs',
      seal: record('seal video'),
      stop: record('stop video'),
    }),
    service('worker', {
      name: 'tick',
      phase: 'background',
      failure: 'fail-start',
      start: () => 'tick',
      seal: record('seal worker'),
      stop: record('stop worker'),
    }),
    service('tts', {
      name: 'model servers',
      phase: 'background',
      failure: 'degrade',
      drain: 'after-delivery',
      start: () => 'tts',
      seal: record('seal tts'),
      stop: () => {
        events.push('stop tts');
        return options.truncatedAfterDelivery ? false : undefined;
      },
    }),
    service('cli', {
      name: 'command socket',
      phase: 'ingress',
      failure: 'fail-start',
      start: () => 'cli',
      seal: record('seal cli'),
      stop: record('stop cli'),
    }),
  ];
  const supervisor = new HostServiceSupervisor(services, {
    context: { rehearsal: false },
    recordEvent: (event) => {
      if (event.detail.kind !== 'extension.started') events.push(`event ${event.detail.kind}`);
    },
    log: silentLog,
  });
  await supervisor.startPhase('prepare', prepared);
  await supervisor.startPhase('listen', listeners);
  await supervisor.startPhase('background', background);
  await supervisor.startPhase('ingress');

  let backgroundStop: Promise<readonly unknown[]> | undefined;
  let delivery: ReturnType<CoreStopDeps['delivery']> =
    options.withDelivery === false
      ? undefined
      : {
          stopScheduling: record('delivery stop scheduling'),
          waitForCurrent: async () => {
            events.push('delivery current poll joined');
          },
          finalDrain: async () => {
            events.push('final delivery pass');
            const work = options.accepted;
            if (work) work.delivered.push(...work.outbound.splice(0));
            return { sessionsVisited: 1, deadlineReached: false };
          },
        };
  const deps: CoreStopDeps = {
    log: silentLog,
    reason: () => 'test stop',
    closeAdmission: () => {
      events.push('close admission');
      background.stopAcceptingStarts();
      listeners.stopAcceptingStarts();
    },
    beginBackgroundStop: () => (backgroundStop ??= background.stopAllThenWait()),
    stopInboundAdmission: record('stop inbound admission'),
    stopChannelIngress: record('stop channel ingress'),
    drainInFlight: async () => {
      events.push('inbound drain');
      const work = options.accepted;
      if (work) {
        await Promise.resolve();
        for (const id of work.routing.splice(0)) work.inbound.set(id, 'pending');
      }
      return options.drainTimesOut ? { drained: false, remaining: 1 } : { drained: true, remaining: 0 };
    },
    startupReplay: () => undefined,
    clearStartupReplay: () => undefined,
    stopContainers: async () => {
      events.push('containers stopped');
      const work = options.accepted;
      if (work?.containerDeadline) {
        return {
          remainingSessionIds: ['s-1'],
          pendingWakeCount: 0,
          exitedCount: 0,
          observedActiveTurnCount: 1,
          elapsedMs: 0,
        };
      }
      if (work) {
        for (const id of work.turns.splice(0)) {
          work.outbound.push(`reply:${id}`);
          work.inbound.set(id, 'completed');
        }
      }
      return { remainingSessionIds: [], pendingWakeCount: 0, exitedCount: 0, observedActiveTurnCount: 0, elapsedMs: 0 };
    },
    delivery: () => delivery,
    releaseDelivery: () => {
      events.push('delivery released');
      delivery = undefined;
    },
    teardownChannels: record('channel teardown'),
    closeListeners: () => listeners.cleanup(),
    closePreparedResources: () => prepared.cleanup(),
    closeDb: () => {
      events.push('central database closed');
      const work = options.accepted;
      if (work) work.atStoreClose = { inbound: Object.fromEntries(work.inbound), delivered: [...work.delivered] };
    },
  };
  const sequence = new HostShutdownSequence(
    createCoreStopSteps(deps, BOUNDS),
    {
      seal: (moment) => supervisor.seal(moment),
      stopStaged: (step, timeoutMs) => supervisor.stopStaged(step, timeoutMs),
    },
    (step, error) => events.push(`step failed ${step}: ${String(error)}`),
  );
  return { events, sequence };
}

function before(events: readonly string[], first: string, second: string): void {
  expect(events, first).toContain(first);
  expect(events, second).toContain(second);
  expect(events.indexOf(first), `${first} before ${second}`).toBeLessThan(events.indexOf(second));
}

describe('Host stop order with core steps and extension services', () => {
  it('closes admission and seals entry, listener, background and accepted-work services in the signal turn', async () => {
    const { events, sequence } = await startHost();

    sequence.signal();

    expect(events).toEqual(['close admission', 'seal listener', 'seal video', 'seal worker', 'seal cli']);
    for (let hop = 0; hop < 5; hop += 1) await Promise.resolve();
    expect(events).toContain('stop worker');
    expect(events).not.toContain('seal tts');
  });

  it('runs S0 to S7 in order and closes the stores when every step was clean', async () => {
    const { events, sequence } = await startHost();

    await expect(sequence.run()).resolves.toBe(true);

    before(events, 'seal cli', 'stop inbound admission');
    before(events, 'stop worker', 'stop channel ingress');
    before(events, 'stop inbound admission', 'stop channel ingress');
    before(events, 'stop channel ingress', 'inbound drain');
    expect(events).toContain('stop cli');
    before(events, 'inbound drain', 'stop video');
    before(events, 'stop cli', 'stop video');
    before(events, 'stop video', 'containers stopped');
    before(events, 'containers stopped', 'seal tts');
    before(events, 'seal tts', 'delivery stop scheduling');
    before(events, 'delivery stop scheduling', 'delivery current poll joined');
    before(events, 'delivery current poll joined', 'final delivery pass');
    before(events, 'final delivery pass', 'stop tts');
    before(events, 'delivery released', 'stop tts');
    before(events, 'stop tts', 'channel teardown');
    before(events, 'channel teardown', 'stop listener');
    before(events, 'stop listener', 'stop prepared store');
    before(events, 'stop prepared store', 'central database closed');
    expect(events.filter((event) => event.startsWith('step failed'))).toEqual([]);
  });

  it('shares one shutdown between repeated requests', async () => {
    const { events, sequence } = await startHost();

    const [first, second] = await Promise.all([sequence.run(), sequence.run()]);

    expect([first, second]).toEqual([true, true]);
    expect(events.filter((event) => event === 'stop video')).toHaveLength(1);
    expect(events.filter((event) => event === 'central database closed')).toHaveLength(1);
  });

  it('leaves the stores open when an after-delivery service cuts work short', async () => {
    const { events, sequence } = await startHost({ truncatedAfterDelivery: true });

    await expect(sequence.run()).resolves.toBe(false);

    expect(events).toContain('event extension.service-stop-failed');
    expect(events).toContain('stop listener');
    expect(events).not.toContain('stop prepared store');
    expect(events).not.toContain('central database closed');
  });

  it('leaves the stores open when the inbound drain times out, and still runs every later step', async () => {
    const { events, sequence } = await startHost({ drainTimesOut: true });

    await expect(sequence.run()).resolves.toBe(false);

    for (const step of ['stop video', 'containers stopped', 'final delivery pass', 'stop tts', 'stop listener']) {
      expect(events).toContain(step);
    }
    expect(events).not.toContain('central database closed');
  });

  it('detaches delivery even when it never started', async () => {
    const { events, sequence } = await startHost({ withDelivery: false });

    await expect(sequence.run()).resolves.toBe(true);

    expect(events).toContain('delivery released');
    expect(events).not.toContain('final delivery pass');
    before(events, 'delivery released', 'stop tts');
  });

  it('drains accepted work before closing the stores: routed rows land, turns finish, their replies are delivered', async () => {
    const accepted: AcceptedWork = {
      routing: ['m-routing'],
      inbound: new Map([['m-turning', 'pending']]),
      turns: ['m-turning'],
      outbound: [],
      delivered: [],
    };
    const { events, sequence } = await startHost({ accepted });

    await expect(sequence.run()).resolves.toBe(true);

    before(events, 'inbound drain', 'containers stopped');
    before(events, 'containers stopped', 'final delivery pass');
    before(events, 'final delivery pass', 'central database closed');
    expect(accepted.atStoreClose).toEqual({
      inbound: { 'm-turning': 'completed', 'm-routing': 'pending' },
      delivered: ['reply:m-turning'],
    });
  });

  it('leaves a turn cut off at the container deadline replayable and the stores open', async () => {
    const accepted: AcceptedWork = {
      routing: [],
      inbound: new Map([['m-long', 'pending']]),
      turns: ['m-long'],
      outbound: [],
      delivered: [],
      containerDeadline: true,
    };
    const { events, sequence } = await startHost({ accepted });

    await expect(sequence.run()).resolves.toBe(false);

    expect(accepted.inbound.get('m-long')).toBe('pending');
    expect(events).toContain('final delivery pass');
    expect(events).not.toContain('central database closed');
  });
});
