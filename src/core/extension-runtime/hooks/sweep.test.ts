import { describe, it, expect, vi } from 'vitest';

import { defineHostExtension } from '../../../shared/contracts/host-extension.js';
import type {
  InlineSweepPhase,
  SweepPhaseContribution,
  SweepSessionContext,
  SweepSessionPhase,
} from '../../../shared/contracts/sweep-extension.js';
import { builtInHostRegistrations } from '../built-in-registrations.js';
import { composeHostExtensions } from '../compose.js';

import { composeSweepExtensions, runSweepPhases } from './sweep.js';

const ctx = { session: { id: 'sess-1' } } as SweepSessionContext;

function deps() {
  return {
    trackWork: vi.fn((work: Promise<unknown>): unknown => work),
    warn: vi.fn((_message: string, _fields: Record<string, unknown>): void => {}),
  };
}

function inline(id: string, run: InlineSweepPhase['run']): SweepSessionPhase {
  return { id, point: 'before-wake', mode: 'inline', run };
}

describe('runSweepPhases', () => {
  it('runs inline phases in order and awaits each', async () => {
    const seen: string[] = [];
    const phases = [
      inline('a', async () => {
        await Promise.resolve();
        seen.push('a');
      }),
      inline('b', () => {
        seen.push('b');
      }),
    ];

    await runSweepPhases(phases, ctx, deps());

    expect(seen).toEqual(['a', 'b']);
  });

  it('reports a failing phase and keeps going', async () => {
    const d = deps();
    const seen: string[] = [];
    const phases = [
      inline('boom', () => {
        throw new Error('nope');
      }),
      inline('after', () => {
        seen.push('after');
      }),
    ];

    await runSweepPhases(phases, ctx, d);

    expect(seen).toEqual(['after']);
    expect(d.warn).toHaveBeenCalledWith(
      'Sweep phase failed; the session sweep continues',
      expect.objectContaining({ sessionId: 'sess-1', phaseId: 'boom' }),
    );
  });

  it('reports a rejected async phase the same way', async () => {
    const d = deps();
    const seen: string[] = [];
    const phases = [
      inline('boom', () => Promise.reject(new Error('async nope'))),
      inline('after', () => {
        seen.push('after');
      }),
    ];

    await runSweepPhases(phases, ctx, d);

    expect(seen).toEqual(['after']);
    expect(d.warn).toHaveBeenCalledTimes(1);
  });

  it('tracks background work without awaiting it', async () => {
    const d = deps();
    let resolveWork!: () => void;
    const work = new Promise<void>((resolve) => {
      resolveWork = resolve;
    });
    let finished = false;

    const phases: SweepSessionPhase[] = [
      {
        id: 'bg',
        point: 'before-wake',
        mode: 'background',
        start: () => work,
      },
    ];

    await runSweepPhases(phases, ctx, d);
    expect(finished).toBe(false);
    expect(d.trackWork).toHaveBeenCalledTimes(1);

    resolveWork();
    await work.then(() => {
      finished = true;
    });
    expect(finished).toBe(true);
  });

  it('treats an undefined background return as nothing to do, not a failure', async () => {
    const d = deps();
    const phases: SweepSessionPhase[] = [
      {
        id: 'bg',
        point: 'before-wake',
        mode: 'background',
        start: () => undefined,
      },
    ];

    await runSweepPhases(phases, ctx, d);

    expect(d.trackWork).not.toHaveBeenCalled();
    expect(d.warn).not.toHaveBeenCalled();
  });

  it('reports a background rejection through the tracked promise, not as an unhandled rejection', async () => {
    const d = deps();
    const phases: SweepSessionPhase[] = [
      {
        id: 'bg',
        point: 'before-wake',
        mode: 'background',
        start: () => Promise.reject(new Error('late failure')),
      },
    ];

    await runSweepPhases(phases, ctx, d);
    const tracked = d.trackWork.mock.calls[0]![0] as Promise<unknown>;
    await expect(tracked).resolves.toBeUndefined();

    expect(d.warn).toHaveBeenCalledWith(
      'Sweep phase failed; the session sweep continues',
      expect.objectContaining({ phaseId: 'bg' }),
    );
  });

  it('does nothing when no phases are installed', async () => {
    const d = deps();

    await runSweepPhases([], ctx, d);

    expect(d.warn).not.toHaveBeenCalled();
    expect(d.trackWork).not.toHaveBeenCalled();
  });
});

function contribution(componentId: string, phases: SweepPhaseContribution['phases']): SweepPhaseContribution {
  return { componentId, phases };
}

function inlinePhase(id: string, point: 'before-wake' | 'after-wake') {
  return { id, point, mode: 'inline' as const, run: () => {} };
}

describe('composeSweepExtensions', () => {
  it('composes the built-in phases, each point in registration order', () => {
    const extensions = composeSweepExtensions(builtInHostRegistrations.sweepPhases);
    const registered = (point: 'before-wake' | 'after-wake') =>
      builtInHostRegistrations.sweepPhases.flatMap((entry) =>
        entry.phases.filter((phase) => phase.point === point).map((phase) => phase.id),
      );
    expect(extensions.beforeWake.map((phase) => phase.id)).toEqual(registered('before-wake'));
    expect(extensions.afterWake.map((phase) => phase.id)).toEqual(registered('after-wake'));
    expect([...extensions.beforeWake, ...extensions.afterWake].some((phase) => phase.id.includes('recurrence'))).toBe(
      false,
    );
  });

  it('preserves each built-in phase mode', () => {
    const extensions = composeSweepExtensions(builtInHostRegistrations.sweepPhases);
    const byId = new Map([...extensions.beforeWake, ...extensions.afterWake].map((p) => [p.id, p]));

    expect(byId.get('nmem-chat-export')?.mode).toBe('background');
    expect(byId.get('hermes-prewake')?.mode).toBe('inline');
  });

  it('keeps registration order: components in order, phases of one component in setup order', () => {
    const extensions = composeSweepExtensions([
      contribution('b', [
        inlinePhase('b1', 'after-wake'),
        inlinePhase('b2', 'after-wake'),
        inlinePhase('b0', 'before-wake'),
      ]),
      contribution('a', [inlinePhase('a1', 'after-wake')]),
    ]);
    expect(extensions.beforeWake.map((p) => p.id)).toEqual(['b0']);
    expect(extensions.afterWake.map((p) => p.id)).toEqual(['b1', 'b2', 'a1']);
  });

  it('keeps the phases one extension registers in its setup order', () => {
    const phases = (componentId: string, ids: string[]) =>
      defineHostExtension({
        id: componentId,
        setup(api) {
          api.addSweepPhases({ componentId, phases: ids.map((id) => inlinePhase(id, 'after-wake')) });
        },
      });
    const runtime = composeHostExtensions([phases('second', ['z', 'y']), phases('first', ['x'])]);
    expect(composeSweepExtensions(runtime.sweepPhases).afterWake.map((p) => p.id)).toEqual(['z', 'y', 'x']);
  });

  it('freezes the result so nothing can append a phase after startup', () => {
    const extensions = composeSweepExtensions([contribution('c', [inlinePhase('x', 'before-wake')])]);

    expect(Object.isFrozen(extensions)).toBe(true);
    expect(Object.isFrozen(extensions.beforeWake)).toBe(true);
    expect(() => (extensions.beforeWake as unknown as unknown[]).push(inlinePhase('late', 'before-wake'))).toThrow();
  });

  it('rejects a duplicate component', () => {
    const dupe = [
      contribution('c', [inlinePhase('x', 'before-wake')]),
      contribution('c', [inlinePhase('y', 'after-wake')]),
    ];

    expect(() => composeSweepExtensions(dupe)).toThrow(/Duplicate sweep phase component: c/);
  });

  it('rejects a duplicate phase id inside one component', () => {
    const dupe = [contribution('c', [inlinePhase('same', 'before-wake'), inlinePhase('same', 'after-wake')])];

    expect(() => composeSweepExtensions(dupe)).toThrow(/Duplicate sweep phase: c\/same/);
  });

  it('rejects an unknown point', () => {
    const bad = [contribution('c', [{ ...inlinePhase('x', 'before-wake'), point: 'mid-wake' } as never])];

    expect(() => composeSweepExtensions(bad)).toThrow(/unknown point mid-wake/);
  });

  it('rejects a phase whose declared mode does not match what it supplies', () => {
    const bad = [contribution('c', [{ ...inlinePhase('x', 'before-wake'), run: undefined } as never])];

    expect(() => composeSweepExtensions(bad)).toThrow(/declares mode inline but is not callable/);
  });

  it('is pure: composing twice does not accumulate state', () => {
    const first = composeSweepExtensions(builtInHostRegistrations.sweepPhases);
    const second = composeSweepExtensions(builtInHostRegistrations.sweepPhases);

    expect(second.beforeWake).toHaveLength(first.beforeWake.length);
    expect(second.afterWake.map((p) => p.id)).toEqual(first.afterWake.map((p) => p.id));
  });

  it('never invokes a phase while composing', () => {
    let called = false;
    composeSweepExtensions([
      contribution('c', [
        {
          id: 'x',
          point: 'before-wake' as const,
          mode: 'inline' as const,
          run: () => {
            called = true;
          },
        },
      ]),
    ]);

    expect(called).toBe(false);
  });
});
