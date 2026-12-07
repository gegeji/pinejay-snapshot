import { describe, expect, it, vi } from 'vitest';

import { HostShutdownSequence, type HostShutdownCoreSteps, type HostShutdownServices } from './shutdown-sequence.js';

function harness(overrides: Partial<HostShutdownCoreSteps> = {}, serviceResults: Record<string, boolean> = {}) {
  const order: string[] = [];
  const step =
    (name: string, result = true) =>
    async () => {
      order.push(name);
      return result;
    };
  const core: HostShutdownCoreSteps = {
    closeAdmission: () => void order.push('S0 core admission'),
    beginBackgroundStop: () => void order.push('S0 background stops issued'),
    stopIngress: step('S1 core ingress'),
    stopAcceptedWork: step('S2 core accepted work'),
    awaitBackground: step('S3 background'),
    stopContainers: step('S4 containers'),
    stopDelivery: step('S5 core delivery'),
    closeListenersAndStores: async (results) => {
      order.push(`S6-S7 listeners and stores ${JSON.stringify(results)}`);
      return true;
    },
    ...overrides,
  };
  const services: HostShutdownServices = {
    seal: (moment) => void order.push(`seal ${moment}`),
    stopStaged: async (stage, timeoutMs) => {
      order.push(`services ${stage} ${timeoutMs}`);
      return serviceResults[stage] ?? true;
    },
  };
  const errors: string[] = [];
  const sequence = new HostShutdownSequence(core, services, (name) => errors.push(name));
  return { sequence, order, errors };
}

const allClean = { ingress: true, acceptedWork: true, background: true, containers: true, delivery: true };

describe('HostShutdownSequence', () => {
  it('runs S0 in the signal turn and S1-S7 in order, sealing delivery services at S5', async () => {
    const { sequence, order } = harness();
    sequence.signal();
    expect(order).toEqual(['S0 core admission', 'seal signal', 'S0 background stops issued']);
    expect(await sequence.run()).toBe(true);
    expect(order.slice(3)).toEqual([
      'S1 core ingress',
      'services ingress 6000',
      'S2 core accepted work',
      'services accepted-work 10000',
      'S3 background',
      'S4 containers',
      'seal delivery',
      'S5 core delivery',
      'services after-delivery 15000',
      `S6-S7 listeners and stores ${JSON.stringify(allClean)}`,
    ]);
  });

  it('runs once: repeated signals and runs share the first', async () => {
    const { sequence, order } = harness();
    const first = sequence.run();
    sequence.signal();
    expect(sequence.run()).toBe(first);
    await first;
    expect(order.filter((entry) => entry === 'S0 core admission')).toHaveLength(1);
    expect(order.filter((entry) => entry === 'S4 containers')).toHaveLength(1);
  });

  it('keeps going after an unclean or throwing step and hands the stores step every result', async () => {
    const { sequence, order, errors } = harness(
      {
        stopContainers: async () => {
          order.push('S4 containers');
          throw new Error('containers broke');
        },
      },
      { 'accepted-work': false },
    );
    expect(await sequence.run()).toBe(false);
    expect(errors).toEqual(['containers']);
    expect(order.at(-1)).toBe(
      `S6-S7 listeners and stores ${JSON.stringify({ ...allClean, acceptedWork: false, containers: false })}`,
    );
  });

  it('is unclean when the final step is unclean, and survives a throwing synchronous S0 step', async () => {
    const closeAdmission = vi.fn(() => {
      throw new Error('ready file');
    });
    const { sequence, order, errors } = harness({ closeAdmission, closeListenersAndStores: async () => false });
    expect(await sequence.run()).toBe(false);
    expect(errors).toEqual(['close admission']);
    expect(order[0]).toBe('seal signal');
  });
});
