import { describe, expect, it } from 'vitest';

import {
  applyRuntimeRouteToConfig,
  parseRuntimeRoutesConfig,
  resolveRuntimeRoute,
  RuntimeRouteConfigurationError,
  runtimeRouteIdForRuntime,
} from './runtime-routes.js';

const ROUTES = {
  defaultRoute: 'primary',
  routes: {
    primary: { channel: 'codex-oauth', model: 'gpt-5.6-luna' },
    'claude-session': { channel: 'claude-oauth', model: 'claude-sonnet-4-6' },
  },
};

describe('explicit runtime routes', () => {
  it('resolves the named default and a session override without Provider fallback', () => {
    expect(resolveRuntimeRoute(ROUTES).route.model).toBe('gpt-5.6-luna');
    expect(resolveRuntimeRoute(ROUTES, 'claude-session').route.model).toBe('claude-sonnet-4-6');
    expect(runtimeRouteIdForRuntime(ROUTES, 'claude')).toBe('claude-session');
  });

  it('rejects a missing or unknown channel, a missing model, a missing outlet and an outlet on OAuth', () => {
    const cases = [
      { defaultRoute: 'primary', routes: { primary: { model: 'm' } } },
      { defaultRoute: 'primary', routes: { primary: { channel: 'gemini-api-key', model: 'm', outlet: 'x' } } },
      { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth' } } },
      { defaultRoute: 'primary', routes: { primary: { channel: 'codex-api-key', model: 'm' } } },
      { defaultRoute: 'primary', routes: { primary: { channel: 'claude-oauth', model: 'm', outlet: 'x' } } },
    ];
    for (const value of cases) expect(() => parseRuntimeRoutesConfig(value)).toThrow(RuntimeRouteConfigurationError);
  });

  it('rejects a route id that does not exist', () => {
    expect(() => resolveRuntimeRoute(ROUTES, 'missing')).toThrow(/not defined/);
  });

  it('projects only the runtime, model and Codex tier, never credentials', () => {
    const config: { provider?: string; model?: string; codexServiceTier?: 'default' | 'fast' } = {};
    applyRuntimeRouteToConfig(config, resolveRuntimeRoute(ROUTES));
    expect(config).toEqual({ provider: 'codex', model: 'gpt-5.6-luna', codexServiceTier: 'default' });
  });

  it('round trips Codex speed and resets it when selecting a different route', () => {
    const routes = parseRuntimeRoutesConfig({
      defaultRoute: 'fast',
      routes: {
        fast: { channel: 'codex-oauth', model: 'gpt-native', serviceTier: 'fast' },
        standard: { channel: 'codex-oauth', model: 'gpt-native' },
      },
    });
    expect(parseRuntimeRoutesConfig(JSON.parse(JSON.stringify(routes)))).toEqual(routes);
    const config: { codexServiceTier?: 'default' | 'fast' } = {};
    applyRuntimeRouteToConfig(config, resolveRuntimeRoute(routes));
    expect(config.codexServiceTier).toBe('fast');
    applyRuntimeRouteToConfig(config, resolveRuntimeRoute(routes, 'standard'));
    expect(config.codexServiceTier).toBe('default');
  });

  it.each(['priority', 'ultrafast', '', null, true])('rejects invalid service tier %s', (serviceTier) => {
    expect(() =>
      parseRuntimeRoutesConfig({
        defaultRoute: 'main',
        routes: {
          main: { channel: 'codex-oauth', model: 'gpt-native', serviceTier },
        },
      }),
    ).toThrow(/serviceTier/);
  });

  it('rejects Codex speed on another runtime', () => {
    expect(() =>
      parseRuntimeRoutesConfig({
        defaultRoute: 'main',
        routes: {
          main: { channel: 'claude-oauth', model: 'claude-native', serviceTier: 'fast' },
        },
      }),
    ).toThrow(/serviceTier/);
  });
});
