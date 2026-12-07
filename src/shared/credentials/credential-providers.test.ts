import { describe, expect, it } from 'vitest';

import { credentialProviders, type CredentialProvider } from './credential-providers.js';

describe('credentialProviders', () => {
  it('exports the anthropic and zenmux credential providers', () => {
    expect(Object.keys(credentialProviders).sort()).toEqual(['anthropic', 'zenmux']);
  });

  it('contains valid provider entries with non-empty env vars', () => {
    for (const [name, provider] of Object.entries(credentialProviders)) {
      expect(name).toMatch(/^[a-z0-9-]+$/);
      expect(provider.upstream).toMatch(/^https:\/\//);
      expect(provider.auth.envVar).toMatch(/^[A-Z0-9_]+$/);
      expect(provider.auth.envVar.length).toBeGreaterThan(0);
    }
  });

  it('keeps the legacy provider catalogue API-key-only', () => {
    const providers: Record<string, CredentialProvider & { auth: { type: string; envVar: string } }> =
      credentialProviders;

    for (const provider of Object.values(providers)) {
      expect(provider.auth.type).not.toBe('oauth-claude');
      expect(provider.auth.envVar).not.toBe('CLAUDE_CODE_OAUTH_TOKEN');
    }
  });
});
