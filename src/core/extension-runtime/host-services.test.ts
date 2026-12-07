import { describe, expect, it, vi } from 'vitest';

import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';
import type { HostService } from '../../shared/contracts/host-service.js';
import { HostResourceRunner } from '../../shared/host-runtime/runner.js';
import { boundedStop, HostServiceSupervisor, onceStop, type RegisteredHostService } from './host-services.js';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function supervisor(services: RegisteredHostService[], rehearsal = false) {
  const events: HostExtensionEvent[] = [];
  const startedEvents: HostExtensionEvent[] = [];
  const instance = new HostServiceSupervisor(services, {
    context: { rehearsal },
    recordEvent: (event) => (event.detail.kind === 'extension.started' ? startedEvents : events).push(event),
    log,
  });
  return { instance, events, startedEvents };
}

function service<T>(extensionId: string, value: HostService<T>): RegisteredHostService {
  return { extensionId, service: value as HostService<unknown> };
}

describe('HostServiceSupervisor', () => {
  it('starts one phase in registration order and records stops only for started services', async () => {
    const order: string[] = [];
    const { instance } = supervisor([
      service('a', { name: 'prep', phase: 'prepare', failure: 'fail-start', start: () => order.push('prep') }),
      service('a', {
        name: 'worker-1',
        phase: 'background',
        failure: 'fail-start',
        start: () => order.push('w1'),
        stop: () => void order.push('stop-w1'),
      }),
      service('b', {
        name: 'worker-2',
        phase: 'background',
        failure: 'fail-start',
        enabled: (context) => !context.rehearsal,
        start: () => order.push('w2'),
        stop: () => void order.push('stop-w2'),
      }),
    ]);
    await instance.startPhase('prepare');
    const runner = new HostResourceRunner(() => undefined);
    const result = await instance.startPhase('background', runner);
    expect(result.started).toEqual(['a/worker-1', 'b/worker-2']);
    await runner.stopAllThenWait();
    expect(order).toEqual(['prep', 'w1', 'w2', 'stop-w2', 'stop-w1']);
  });

  it('skips a disabled service without recording a stop', async () => {
    const stop = vi.fn();
    const { instance } = supervisor(
      [
        service('a', {
          name: 'sender',
          phase: 'background',
          failure: 'fail-start',
          enabled: (context) => !context.rehearsal,
          start: () => 'handle',
          stop,
        }),
      ],
      true,
    );
    const runner = new HostResourceRunner(() => undefined);
    expect((await instance.startPhase('background', runner)).skipped).toEqual(['a/sender']);
    await runner.cleanup();
    expect(stop).not.toHaveBeenCalled();
  });

  it('fails Host startup when a fail-start service cannot start, and records why', async () => {
    const later = vi.fn();
    const { instance, events } = supervisor([
      service('chronicle', {
        name: 'endpoint',
        phase: 'listen',
        failure: 'fail-start',
        start: () => {
          throw new Error('EADDRINUSE');
        },
      }),
      service('chronicle', { name: 'later', phase: 'listen', failure: 'fail-start', start: later }),
    ]);
    await expect(instance.startPhase('listen', new HostResourceRunner(() => undefined))).rejects.toThrow('EADDRINUSE');
    expect(later).not.toHaveBeenCalled();
    expect(events).toEqual([
      expect.objectContaining({
        severity: 'error',
        detail: expect.objectContaining({
          kind: 'extension.service-start-failed',
          componentId: 'chronicle',
          service: 'endpoint',
          phase: 'listen',
          failurePolicy: 'fail-start',
          error: expect.stringContaining('EADDRINUSE'),
        }),
      }),
    ]);
  });

  it('runs degraded when a degrade service cannot start, and keeps starting the rest', async () => {
    const next = vi.fn(() => 'ok');
    const { instance, events, startedEvents } = supervisor([
      service('widgets', {
        name: 'renderer',
        phase: 'listen',
        failure: 'degrade',
        start: async () => {
          throw new Error('no chromium');
        },
        stop: vi.fn(),
      }),
      service('widgets', { name: 'next', phase: 'listen', failure: 'fail-start', start: next }),
    ]);
    const runner = new HostResourceRunner(() => undefined);
    const result = await instance.startPhase('listen', runner);
    expect(result).toEqual({ started: ['widgets/next'], degraded: ['widgets/renderer'], skipped: [] });
    expect(next).toHaveBeenCalled();
    expect(events[0]).toMatchObject({
      severity: 'warn',
      detail: { kind: 'extension.service-start-failed', failurePolicy: 'degrade', service: 'renderer' },
    });
    expect(events).toHaveLength(1);
    expect(startedEvents).toEqual([
      expect.objectContaining({
        severity: 'info',
        detail: { kind: 'extension.started', componentId: 'widgets', service: 'next', phase: 'listen' },
      }),
    ]);
    expect(await runner.cleanup()).toEqual([]);
  });

  it('reports a stop that outlasts its own bound and continues stopping the others', async () => {
    vi.useFakeTimers();
    try {
      const otherStop = vi.fn();
      const { instance, events } = supervisor([
        service('a', { name: 'first', phase: 'listen', failure: 'fail-start', start: () => 1, stop: otherStop }),
        service('a', {
          name: 'hung',
          phase: 'listen',
          failure: 'fail-start',
          start: () => 2,
          stop: () => new Promise<void>(() => undefined),
          stopTimeoutMs: 50,
        }),
      ]);
      const failures: string[] = [];
      const runner = new HostResourceRunner(({ name }) => void failures.push(name), { stopTimeoutMs: 5_000 });
      await instance.startPhase('listen', runner);
      const cleanup = runner.cleanup();
      await vi.advanceTimersByTimeAsync(60);
      const result = await cleanup;
      expect(result.map((failure) => failure.name)).toEqual(['hung']);
      expect(String(result[0].error)).toContain('Timed out after 50 ms');
      expect(otherStop).toHaveBeenCalledWith(1);
      expect(events).toEqual([
        expect.objectContaining({
          severity: 'warn',
          detail: expect.objectContaining({
            kind: 'extension.service-stop-timeout',
            componentId: 'a',
            service: 'hung',
            reason: 'timeout',
            timeoutMs: 50,
          }),
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a service bound longer than the stop list default take effect', async () => {
    vi.useFakeTimers();
    try {
      let finishStop: () => void = () => undefined;
      const { instance, events } = supervisor([
        service('a', {
          name: 'slow',
          phase: 'listen',
          failure: 'fail-start',
          start: () => 1,
          stop: () => new Promise<void>((resolve) => (finishStop = resolve)),
          stopTimeoutMs: 200,
        }),
      ]);
      const runner = new HostResourceRunner(() => undefined, { stopTimeoutMs: 100 });
      await instance.startPhase('listen', runner);
      const cleanup = runner.cleanup();
      await vi.advanceTimersByTimeAsync(150);
      finishStop();
      expect(await cleanup).toEqual([]);
      expect(events).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('collects probe targets of started listeners', async () => {
    const { instance } = supervisor([
      service('a', {
        name: 'endpoint',
        phase: 'listen',
        failure: 'fail-start',
        start: () => 9877,
        probe: (port) => ({ name: 'endpoint', host: '127.0.0.1', port }),
      }),
    ]);
    await instance.startPhase('listen', new HostResourceRunner(() => undefined));
    expect(instance.probeTargets()).toEqual([{ name: 'endpoint', host: '127.0.0.1', port: 9877 }]);
  });

  it('rejects duplicate service names and listener phases without a stop list', async () => {
    const start = () => undefined;
    expect(
      () =>
        supervisor([
          service('a', { name: 'x', phase: 'prepare', failure: 'fail-start', start }),
          service('a', { name: 'x', phase: 'listen', failure: 'fail-start', start }),
        ]).instance,
    ).toThrow(/Duplicate Host service: a\/x/);
    const { instance } = supervisor([service('a', { name: 'x', phase: 'listen', failure: 'fail-start', start })]);
    await expect(instance.startPhase('listen')).rejects.toThrow(/needs a stop list/);
  });
});

describe('service stop wrappers', () => {
  it('runs a stop at most once', async () => {
    const stop = vi.fn(async () => undefined);
    const once = onceStop(stop);
    await Promise.all([once('h'), once('h'), once('h')]);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('shares the first stop failure with later callers', async () => {
    const once = onceStop(() => {
      throw new Error('boom');
    });
    await expect(once('h')).rejects.toThrow('boom');
    await expect(once('h')).rejects.toThrow('boom');
  });

  it('refuses a non-positive stop bound', () => {
    expect(() =>
      boundedStop(
        async () => undefined,
        0,
        () => undefined,
      ),
    ).toThrow(/positive finite/);
  });
});

describe('Host service lifecycle contract', () => {
  const noop = () => undefined;

  it('rejects missing, later, self and cyclic requirements, and drain outside listen and background', () => {
    expect(() =>
      supervisor([
        service('a', { name: 'x', phase: 'background', failure: 'degrade', requires: ['a/y'], start: noop }),
      ]),
    ).toThrow('requires missing service a/y');
    expect(() =>
      supervisor([
        service('a', { name: 'x', phase: 'listen', failure: 'degrade', requires: ['b/y'], start: noop }),
        service('b', { name: 'y', phase: 'background', failure: 'degrade', start: noop }),
      ]),
    ).toThrow('does not start before it');
    expect(() =>
      supervisor([service('a', { name: 'x', phase: 'listen', failure: 'degrade', requires: ['a/x'], start: noop })]),
    ).toThrow('does not start before it');
    expect(() =>
      supervisor([
        service('a', { name: 'x', phase: 'listen', failure: 'degrade', requires: ['a/y'], start: noop }),
        service('a', { name: 'y', phase: 'listen', failure: 'degrade', requires: ['a/x'], start: noop }),
      ]),
    ).toThrow('does not start before it');
    expect(() =>
      supervisor([
        service('a', { name: 'x', phase: 'ingress', failure: 'degrade', drain: 'accepted-work', start: noop }),
      ]),
    ).toThrow('drain only in the listen or background phase');
    expect(() =>
      supervisor([
        service('a', { name: 'listener', phase: 'listen', failure: 'degrade', start: noop }),
        service('b', { name: 'probe', phase: 'background', failure: 'degrade', requires: ['a/listener'], start: noop }),
      ]),
    ).not.toThrow();
  });

  it('skips a service whose requirement degraded and records why', async () => {
    const started: string[] = [];
    const { instance, events } = supervisor([
      service('a', {
        name: 'listener',
        phase: 'listen',
        failure: 'degrade',
        start: () => {
          throw new Error('bind failed');
        },
      }),
      service('b', {
        name: 'probe',
        phase: 'background',
        failure: 'fail-start',
        requires: ['a/listener'],
        start: () => started.push('probe'),
      }),
    ]);
    await instance.startPhase('listen', new HostResourceRunner(noop));
    const result = await instance.startPhase('background', new HostResourceRunner(noop));
    expect(started).toEqual([]);
    expect(result.skipped).toEqual(['b/probe']);
    expect(events.map((event) => event.detail.kind)).toEqual([
      'extension.service-start-failed',
      'extension.service-skipped',
    ]);
    expect(events[1]?.detail).toMatchObject({ componentId: 'b', unmet: ['a/listener'] });
  });

  it('gives every service the probe targets of the core and of services started before it', async () => {
    let seen: readonly string[] = [];
    const instance = new HostServiceSupervisor(
      [
        service('a', {
          name: 'listener',
          phase: 'listen',
          failure: 'fail-start',
          start: () => 1,
          probe: () => ({ name: 'a-listener', host: '127.0.0.1', port: 1 }),
        }),
        service('b', {
          name: 'probe',
          phase: 'background',
          failure: 'fail-start',
          start: (context) => {
            seen = (context.probeTargets?.() ?? []).map((probe) => probe.name);
          },
        }),
      ],
      {
        context: { rehearsal: false },
        recordEvent: noop,
        log,
        coreProbes: () => [{ name: 'runtime-board', host: '127.0.0.1', port: 2 }],
      },
    );
    await instance.startPhase('listen', new HostResourceRunner(noop));
    await instance.startPhase('background', new HostResourceRunner(noop));
    expect(seen).toEqual(['runtime-board', 'a-listener']);
  });

  it('seals at the signal only the signal-moment services, and after-delivery ones at the delivery moment', async () => {
    const sealed: string[] = [];
    const sealing = (name: string) => () => void sealed.push(name);
    const { instance } = supervisor([
      service('a', { name: 'prep', phase: 'prepare', failure: 'degrade', start: noop, seal: sealing('prep') }),
      service('a', { name: 'listener', phase: 'listen', failure: 'degrade', start: noop, seal: sealing('listener') }),
      service('a', {
        name: 'jobs',
        phase: 'background',
        failure: 'degrade',
        drain: 'accepted-work',
        start: noop,
        seal: sealing('jobs'),
      }),
      service('a', {
        name: 'tts',
        phase: 'background',
        failure: 'degrade',
        drain: 'after-delivery',
        start: noop,
        seal: sealing('tts'),
      }),
      service('a', { name: 'cli', phase: 'ingress', failure: 'degrade', start: noop, seal: sealing('cli') }),
    ]);
    await instance.startPhase('prepare');
    await instance.startPhase('listen', new HostResourceRunner(noop));
    await instance.startPhase('background', new HostResourceRunner(noop));
    await instance.startPhase('ingress');
    instance.seal('signal');
    instance.seal('signal');
    expect(sealed).toEqual(['listener', 'jobs', 'cli']);
    instance.seal('delivery');
    expect(sealed).toEqual(['listener', 'jobs', 'cli', 'tts']);
  });

  it('seals a service that finishes starting after its sealing moment, and refuses later starts', async () => {
    const sealed: string[] = [];
    let finish!: () => void;
    const { instance } = supervisor([
      service('a', {
        name: 'slow',
        phase: 'ingress',
        failure: 'degrade',
        start: () => new Promise<void>((resolve) => (finish = resolve)),
        seal: () => void sealed.push('slow'),
      }),
      service('a', { name: 'late', phase: 'ingress', failure: 'degrade', start: () => sealed.push('late-started') }),
    ]);
    const starting = instance.startPhase('ingress');
    await Promise.resolve();
    instance.seal('signal');
    expect(sealed).toEqual([]);
    finish();
    const result = await starting;
    expect(sealed).toEqual(['slow']);
    expect(result.degraded).toEqual(['a/late']);
  });

  it('records a throwing seal and keeps sealing the rest', async () => {
    const sealed: string[] = [];
    const { instance, events } = supervisor([
      service('a', {
        name: 'x',
        phase: 'ingress',
        failure: 'degrade',
        start: noop,
        seal: () => {
          throw new Error('seal broke');
        },
      }),
      service('b', { name: 'y', phase: 'ingress', failure: 'degrade', start: noop, seal: () => void sealed.push('y') }),
    ]);
    await instance.startPhase('ingress');
    instance.seal('signal');
    expect(sealed).toEqual(['y']);
    expect(events[0]?.detail).toMatchObject({
      kind: 'extension.service-stop-failed',
      reason: 'seal',
      componentId: 'a',
    });
  });

  it('stops staged services in their step order and reports truncation, failure and timeout as unclean', async () => {
    const order: string[] = [];
    const stopping = (name: string, result?: boolean) => () => {
      order.push(name);
      return result;
    };
    const { instance, events } = supervisor([
      service('a', {
        name: 'w1',
        phase: 'background',
        failure: 'degrade',
        drain: 'accepted-work',
        start: noop,
        stop: stopping('w1'),
      }),
      service('a', {
        name: 'w2',
        phase: 'background',
        failure: 'degrade',
        drain: 'accepted-work',
        start: noop,
        stop: stopping('w2'),
      }),
      service('a', {
        name: 'd1',
        phase: 'background',
        failure: 'degrade',
        drain: 'after-delivery',
        start: noop,
        stop: stopping('d1'),
      }),
      service('a', {
        name: 'd2',
        phase: 'background',
        failure: 'degrade',
        drain: 'after-delivery',
        start: noop,
        stop: stopping('d2', false),
      }),
      service('a', {
        name: 'i1',
        phase: 'ingress',
        failure: 'degrade',
        start: noop,
        stopTimeoutMs: 10,
        stop: () => new Promise<never>(() => undefined),
      }),
      service('a', {
        name: 'i2',
        phase: 'ingress',
        failure: 'degrade',
        start: noop,
        stop: () => {
          throw new Error('stop broke');
        },
      }),
    ]);
    const background = new HostResourceRunner(noop);
    await instance.startPhase('background', background);
    await instance.startPhase('ingress');
    expect(await instance.stopStaged('ingress', 1000)).toBe(false);
    expect(await instance.stopStaged('accepted-work', 1000)).toBe(true);
    expect(await instance.stopStaged('after-delivery', 1000)).toBe(false);
    expect(order).toEqual(['w1', 'w2', 'd2', 'd1']);
    expect(await instance.stopStaged('accepted-work', 1000)).toBe(true);
    expect(await background.stopAllThenWait()).toEqual([]);
    expect(events.map((event) => `${event.detail.kind}/${String(event.detail.reason)}`).sort()).toEqual([
      'extension.service-stop-failed/error',
      'extension.service-stop-failed/truncated',
      'extension.service-stop-timeout/timeout',
    ]);
  });

  it('turns a runner-owned stop that reports truncation into a runner failure', async () => {
    const { instance, events } = supervisor([
      service('a', { name: 'listener', phase: 'listen', failure: 'degrade', start: () => 1, stop: () => false }),
    ]);
    const runner = new HostResourceRunner(noop);
    await instance.startPhase('listen', runner);
    const failures = await runner.cleanup();
    expect(failures.map((failure) => failure.name)).toEqual(['listener']);
    expect(events[0]?.detail).toMatchObject({ kind: 'extension.service-stop-failed', reason: 'truncated' });
  });
});
