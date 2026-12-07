import { settingDefinition } from '../config-store/installation-settings.js';
import { readSetting } from '../config-store/settings-reader.js';

/**
 * Host-side provider container-config registry.
 *
 * Providers that need per-spawn host-side setup (extra volume mounts, env var
 * passthrough, per-session directories) register a function here. The
 * container-runner resolves the session's effective provider name, looks up
 * the registered config fn, and merges the returned mounts/env into the spawn
 * args.
 *
 * Providers without host-side needs (e.g. `claude`, `mock`) don't appear in
 * this registry at all — the lookup returns `undefined` and the spawn path
 * proceeds with only the default mounts and env.
 *
 * Skills add a new provider's host config by creating `src/shared/providers/<name>.ts`
 * with a top-level `registerProviderContainerConfig(...)` call, then appending
 * `import './<name>.js';` to `src/shared/providers/index.ts` (the barrel).
 */

export interface VolumeMount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

export interface ProviderContainerContext {
  sessionDir: string;
  stateDir: string;
  agentGroupId: string;
  containerConfig?: import('../../core/container/container-config.js').ContainerConfig;
  route: { model: string; auth: { mode: 'oauth' | 'api-key' } };
  hostEnv: NodeJS.ProcessEnv;
}

export interface ProviderContainerContribution {
  /** Extra volume mounts (merged with the default session/group/agent-runner mounts). */
  mounts?: VolumeMount[];
  /** Extra env vars to pass to the container (`-e KEY=VALUE`). */
  env?: Record<string, string>;
}

export type ProviderContainerConfigFn = (ctx: ProviderContainerContext) => ProviderContainerContribution;

export function resolveProviderEnv(
  keys: readonly string[],
  hostEnv: NodeJS.ProcessEnv,
  projectEnv: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of keys) {
    const legacy = hostEnv[key] || projectEnv[key];
    const value = settingDefinition(key) ? readSetting(key, legacy) : legacy;
    if (value) env[key] = value;
  }
  return env;
}

const registry = new Map<string, ProviderContainerConfigFn>();

export function registerProviderContainerConfig(name: string, fn: ProviderContainerConfigFn): void {
  if (registry.has(name)) {
    throw new Error(`Provider container config already registered: ${name}`);
  }
  registry.set(name, fn);
}

export function getProviderContainerConfig(name: string): ProviderContainerConfigFn | undefined {
  return registry.get(name);
}

const BUILTIN_PROVIDERS = ['claude', 'codex'];

export function listInstalledProviders(): string[] {
  const registered = Array.from(registry.keys()).filter((name) => name !== 'mock');
  return [...new Set([...BUILTIN_PROVIDERS, ...registered])];
}
