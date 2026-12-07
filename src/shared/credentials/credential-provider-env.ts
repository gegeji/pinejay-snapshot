import { parseEnvContent } from '../env.js';
import { credentialProviders } from './credential-providers.js';
import { outletCredentialPool, type OutletRegistry } from '../db/api-routing.js';

const LEGACY_BASE_URL_ENV = 'ANTHROPIC_BASE_URL';
const LEGACY_API_KEY_ENV = 'ANTHROPIC_API_KEY';
const OAUTH_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

const PROVIDER_KEYS = Object.keys(credentialProviders).sort();
const PROVIDER_ENV_VARS = PROVIDER_KEYS.map((providerKey) => credentialProviders[providerKey].auth.envVar);

const OUTLET_ONLY_ENV_VARS = ['OPENAI_API_KEY', OAUTH_ENV] as const;

export interface CredentialProviderResolution {
  status: 'configured' | 'missing';
  providerKey: string;
  targetEnvVar: string;
  actualEnvVar?: string;
  source: 'provider-env' | 'base-url-hint' | 'default-anthropic' | 'claude-oauth';
}

export function resolveCredentialProviderFromEnvContent(
  content: string,
  baseEnv: NodeJS.ProcessEnv = {},
): CredentialProviderResolution {
  const { mergedEntries } = mergeEnvEntries(baseEnv, content);
  return resolveCredentialProvider(mergedEntries);
}

export function buildCredentialRuntimeEnv(
  baseEnv: NodeJS.ProcessEnv,
  content: string,
  registry?: OutletRegistry,
): NodeJS.ProcessEnv {
  const { fileEntries, mergedEntries } = mergeEnvEntries(baseEnv, content);
  const resolved = resolveCredentialProvider(mergedEntries);
  const runtimeEnv: NodeJS.ProcessEnv = { ...baseEnv };

  const outletKeys = registry ? [...registry.outlets.values()].flatMap(outletCredentialPool) : [];
  for (const envVar of new Set([...PROVIDER_ENV_VARS, ...OUTLET_ONLY_ENV_VARS, ...outletKeys])) {
    if (!runtimeEnv[envVar] && fileEntries[envVar]) {
      runtimeEnv[envVar] = fileEntries[envVar];
    }
  }

  if (
    resolved.status === 'configured' &&
    resolved.actualEnvVar &&
    mergedEntries[resolved.actualEnvVar] &&
    !runtimeEnv[resolved.targetEnvVar]
  ) {
    runtimeEnv[resolved.targetEnvVar] = mergedEntries[resolved.actualEnvVar];
  }

  return runtimeEnv;
}

function mergeEnvEntries(
  baseEnv: NodeJS.ProcessEnv,
  content: string,
): { fileEntries: Record<string, string>; mergedEntries: Record<string, string> } {
  const fileEntries = parseEnvContent(content);
  const mergedEntries = {
    ...fileEntries,
    ...pickRelevantEnvVars(baseEnv),
  };
  return { fileEntries, mergedEntries };
}

function resolveCredentialProvider(entries: Record<string, string>): CredentialProviderResolution {
  const hintedProvider = providerForBaseUrl(entries[LEGACY_BASE_URL_ENV]);
  if (hintedProvider) {
    const targetEnvVar = credentialProviders[hintedProvider].auth.envVar;
    if (entries[targetEnvVar]) {
      return {
        status: 'configured',
        providerKey: hintedProvider,
        targetEnvVar,
        actualEnvVar: targetEnvVar,
        source: 'base-url-hint',
      };
    }
    if (entries[LEGACY_API_KEY_ENV]) {
      return {
        status: 'configured',
        providerKey: hintedProvider,
        targetEnvVar,
        actualEnvVar: LEGACY_API_KEY_ENV,
        source: 'base-url-hint',
      };
    }
    return {
      status: 'missing',
      providerKey: hintedProvider,
      targetEnvVar,
      source: 'base-url-hint',
    };
  }

  const configuredProviders = PROVIDER_KEYS.filter((providerKey) => {
    const envVar = credentialProviders[providerKey].auth.envVar;
    return Boolean(entries[envVar]);
  });
  if (configuredProviders.length > 0) {
    const providerKey = configuredProviders.find((key) => key !== 'anthropic') ?? configuredProviders[0];
    const targetEnvVar = credentialProviders[providerKey].auth.envVar;
    return {
      status: 'configured',
      providerKey,
      targetEnvVar,
      actualEnvVar: targetEnvVar,
      source: providerKey === 'anthropic' ? 'default-anthropic' : 'provider-env',
    };
  }

  if (entries[OAUTH_ENV]) {
    return {
      status: 'configured',
      providerKey: 'claude-oauth',
      targetEnvVar: OAUTH_ENV,
      actualEnvVar: OAUTH_ENV,
      source: 'claude-oauth',
    };
  }

  return {
    status: 'missing',
    providerKey: 'anthropic',
    targetEnvVar: LEGACY_API_KEY_ENV,
    source: 'default-anthropic',
  };
}

function providerForBaseUrl(baseUrl: string | undefined): string | undefined {
  const normalized = normalizeUrl(baseUrl);
  if (!normalized) return undefined;
  for (const providerKey of PROVIDER_KEYS) {
    if (normalizeUrl(credentialProviders[providerKey].upstream) === normalized) {
      return providerKey;
    }
  }
  return undefined;
}

function normalizeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const pathname = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    return `${url.protocol}//${url.host}${pathname || '/'}`;
  } catch {
    return undefined;
  }
}

function pickRelevantEnvVars(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const relevantKeys = new Set<string>([
    LEGACY_BASE_URL_ENV,
    LEGACY_API_KEY_ENV,
    OAUTH_ENV,
    ...PROVIDER_ENV_VARS,
    ...OUTLET_ONLY_ENV_VARS,
  ]);

  const picked: Record<string, string> = {};
  for (const key of relevantKeys) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value.trim()) {
      picked[key] = value;
    }
  }
  return picked;
}
