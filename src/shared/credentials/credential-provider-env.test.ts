import { describe, expect, it } from 'vitest';

import { buildCredentialRuntimeEnv, resolveCredentialProviderFromEnvContent } from './credential-provider-env.js';

describe('resolveCredentialProviderFromEnvContent', () => {
  it('defaults to anthropic when only an Anthropic API key is present', () => {
    expect(resolveCredentialProviderFromEnvContent('ANTHROPIC_API_KEY=sk-ant-api123')).toMatchObject({
      status: 'configured',
      providerKey: 'anthropic',
      targetEnvVar: 'ANTHROPIC_API_KEY',
      actualEnvVar: 'ANTHROPIC_API_KEY',
    });
  });

  it('infers zenmux from a legacy Anthropic-compatible base URL plus Anthropic API key', () => {
    expect(
      resolveCredentialProviderFromEnvContent(
        'ANTHROPIC_BASE_URL=https://zenmux.ai/api/anthropic\nANTHROPIC_API_KEY=legacy-key',
      ),
    ).toMatchObject({
      status: 'configured',
      providerKey: 'zenmux',
      targetEnvVar: 'ZENMUX_API_KEY',
      actualEnvVar: 'ANTHROPIC_API_KEY',
      source: 'base-url-hint',
    });
  });

  it('uses provider-specific keys directly when they are already present', () => {
    expect(resolveCredentialProviderFromEnvContent('ZENMUX_API_KEY=zen-key')).toMatchObject({
      status: 'configured',
      providerKey: 'zenmux',
      targetEnvVar: 'ZENMUX_API_KEY',
      actualEnvVar: 'ZENMUX_API_KEY',
    });
  });

  it('keeps the provider hint even when a compatible key is missing', () => {
    expect(resolveCredentialProviderFromEnvContent('ANTHROPIC_BASE_URL=https://zenmux.ai/api/anthropic')).toMatchObject(
      {
        status: 'missing',
        providerKey: 'zenmux',
        targetEnvVar: 'ZENMUX_API_KEY',
      },
    );
  });

  it('accepts a Claude setup-token as the host-held OAuth outlet', () => {
    expect(resolveCredentialProviderFromEnvContent('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-test')).toMatchObject({
      status: 'configured',
      providerKey: 'claude-oauth',
      targetEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
      actualEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
      source: 'claude-oauth',
    });
  });
});

describe('buildCredentialRuntimeEnv', () => {
  it('loads custom outlet and pool keys without copying unrelated secrets', () => {
    const registry = {
      outlets: new Map([
        [
          'custom',
          {
            id: 'custom',
            upstream: 'https://example.test',
            authEnvVar: 'CUSTOM_API_KEY',
            protocolFamily: 'anthropic' as const,
            rpmLimit: null,
            fallbackOutletId: null,
            poolCredentialEnvVars: ['SECOND_KEY'],
          },
        ],
      ]),
      rules: [],
      defaultOutletId: 'custom',
    };
    const env = buildCredentialRuntimeEnv(
      {},
      'CUSTOM_API_KEY=first\nSECOND_KEY=second\nUNRELATED_SECRET=private',
      registry,
    );
    expect(env.CUSTOM_API_KEY).toBe('first');
    expect(env.SECOND_KEY).toBe('second');
    expect(env.UNRELATED_SECRET).toBeUndefined();
  });
  it('loads provider-specific keys from .env into the runtime env', () => {
    const env = buildCredentialRuntimeEnv({}, 'ZENMUX_API_KEY=zen-key');
    expect(env.ZENMUX_API_KEY).toBe('zen-key');
  });

  it('aliases legacy Anthropic-compatible keys into provider-specific env vars for the proxy', () => {
    const env = buildCredentialRuntimeEnv(
      {},
      'ANTHROPIC_BASE_URL=https://zenmux.ai/api/anthropic\nANTHROPIC_API_KEY=legacy-key',
    );

    expect(env.ZENMUX_API_KEY).toBe('legacy-key');
  });

  it('loads the Claude setup-token only into the host proxy environment', () => {
    const env = buildCredentialRuntimeEnv({}, 'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-test');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-test');
  });
});
