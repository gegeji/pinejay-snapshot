import { describe, expect, it } from 'vitest';

import type { RouterExtensionContribution } from '../../../shared/contracts/router-extension.js';
import type { RouterPolicies, RouterPolicyContribution } from '../../../shared/contracts/router-policy.js';
import { builtInHostRegistrations } from '../built-in-registrations.js';

import { ROUTER_POLICY_NAMES, composeRouterExtensions, composeRouterPolicies } from './router.js';

const intercept = async () => ({ handled: false as const });

function contribution(componentId: string): RouterExtensionContribution {
  return { componentId };
}

describe('composeRouterExtensions', () => {
  it('composes the built-in router extensions in registration order', () => {
    const extensions = composeRouterExtensions(builtInHostRegistrations.routerExtensions);
    expect(extensions.interceptors.map((entry) => `${entry.componentId}/${entry.name}`)).toEqual(
      builtInHostRegistrations.routerExtensions.flatMap((entry) =>
        (entry.interceptors ?? []).map((interceptor) => `${entry.componentId}/${interceptor.name}`),
      ),
    );
    expect(Object.keys(extensions)).toEqual(['interceptors']);
  });

  it('keeps the Feed digest-reply interceptor on replies only, the default branch', () => {
    const extensions = composeRouterExtensions(builtInHostRegistrations.routerExtensions);
    const feeds = extensions.interceptors.filter((entry) => entry.componentId === 'feeds');
    expect(feeds.length).toBeGreaterThan(0);
    for (const entry of feeds) expect(entry.branches).toEqual(['reply-target']);
  });

  it('keeps interceptors in registration order across and inside components', () => {
    const extensions = composeRouterExtensions([
      {
        componentId: 'y',
        interceptors: [
          { name: 'j', intercept },
          { name: 'k', intercept },
        ],
      },
      { componentId: 'x', interceptors: [{ name: 'i', intercept }] },
    ]);
    expect(extensions.interceptors.map((entry) => `${entry.componentId}/${entry.name}`)).toEqual(['y/j', 'y/k', 'x/i']);
  });

  it('rejects an interceptor that names an unknown branch or none', () => {
    for (const branches of [[], ['side-door']] as const) {
      expect(() =>
        composeRouterExtensions([
          { componentId: 'x', interceptors: [{ name: 'i', branches: branches as never, intercept }] },
        ]),
      ).toThrow(/unknown or no branches/);
    }
  });

  it('rejects a duplicate or unnamed interceptor', () => {
    expect(() =>
      composeRouterExtensions([
        {
          componentId: 'x',
          interceptors: [
            { name: 'i', intercept },
            { name: 'i', intercept },
          ],
        },
      ]),
    ).toThrow(/Duplicate or unnamed router interceptor: x\/i/);
    expect(() => composeRouterExtensions([{ componentId: 'x', interceptors: [{ name: '', intercept }] }])).toThrow(
      /Duplicate or unnamed router interceptor/,
    );
  });

  it('rejects a non-callable interceptor', () => {
    expect(() =>
      composeRouterExtensions([{ componentId: 'x', interceptors: [{ name: 'i', intercept: undefined as never }] }]),
    ).toThrow(/Router interceptor x\/i is not callable/);
  });

  it('freezes the composed lists', () => {
    const extensions = composeRouterExtensions([contribution('a')]);
    expect(Object.isFrozen(extensions)).toBe(true);
    expect(Object.isFrozen(extensions.interceptors)).toBe(true);
  });

  it('rejects a duplicate component', () => {
    expect(() => composeRouterExtensions([contribution('a'), contribution('a')])).toThrow(
      /Duplicate router extension component: a/,
    );
  });
});

function policyContribution(
  componentId: string,
  policies: RouterPolicyContribution['policies'],
): RouterPolicyContribution {
  return { componentId, policies };
}

const requestGates: RouterPolicies = {
  channelRequestGate: async () => {},
  logicalChannelRequestGate: async () => ({ status: 'asked' }),
};

describe('composeRouterPolicies', () => {
  it('offers only the two request gates as slots', () => {
    expect([...ROUTER_POLICY_NAMES]).toEqual(['channelRequestGate', 'logicalChannelRequestGate']);
  });

  it('fills both request gates from the built-in registrations', () => {
    const policies = composeRouterPolicies(builtInHostRegistrations.routerPolicies);
    for (const name of ROUTER_POLICY_NAMES) {
      expect(typeof policies[name], name).toBe('function');
    }
  });

  it('returns a frozen value, so nothing can add a policy after startup', () => {
    expect(Object.isFrozen(composeRouterPolicies([policyContribution('a', requestGates)]))).toBe(true);
  });

  it('composes with no provider and leaves the slots empty', () => {
    expect(composeRouterPolicies([])).toEqual({});
  });

  it('accepts the slots spread across several components', () => {
    const { channelRequestGate, logicalChannelRequestGate } = requestGates;
    const policies = composeRouterPolicies([
      policyContribution('a', { channelRequestGate }),
      policyContribution('b', { logicalChannelRequestGate }),
    ]);
    expect(policies.channelRequestGate).toBe(channelRequestGate);
    expect(policies.logicalChannelRequestGate).toBe(logicalChannelRequestGate);
  });

  it('refuses two providers for one exclusive slot', () => {
    expect(() =>
      composeRouterPolicies([
        policyContribution('a', requestGates),
        policyContribution('b', { channelRequestGate: async () => {} }),
      ]),
    ).toThrow(/channelRequestGate is exclusive but was provided by both a and b/);
  });

  it('refuses a duplicate component', () => {
    expect(() => composeRouterPolicies([policyContribution('a', requestGates), policyContribution('a', {})])).toThrow(
      /Duplicate router policy component: a/,
    );
  });

  it('refuses a non-callable policy', () => {
    expect(() => composeRouterPolicies([policyContribution('a', { channelRequestGate: 'nope' as never })])).toThrow(
      /a\/channelRequestGate is not callable/,
    );
  });
});
