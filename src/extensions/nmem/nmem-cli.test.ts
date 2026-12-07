import { describe, expect, it } from 'vitest';

import { NmemEndpointNotConfiguredError } from './container-config.js';
import { nmemApiUrl, nmemAuthHeaders, nmemCliEnv } from './nmem-cli.js';

const settings = (values: Record<string, string>) => ({
  get: (key: string) => values[key],
  processEnv: () => ({}),
});

describe('nmem endpoint', () => {
  it('comes from configuration only, with no built-in address', () => {
    expect(() => nmemApiUrl(settings({}))).toThrow(NmemEndpointNotConfiguredError);

    const configured = settings({ NMEM_API_URL: 'https://mem.example.test/remote-api/', NMEM_API_KEY: 'nmem_key' });
    expect(nmemApiUrl(configured)).toBe('https://mem.example.test/remote-api');
    expect(nmemCliEnv(configured)).toEqual({
      NMEM_API_URL: 'https://mem.example.test/remote-api',
      NMEM_API_KEY: 'nmem_key',
    });
    expect(nmemAuthHeaders(configured)).toEqual({ Authorization: 'Bearer nmem_key', 'X-NMEM-API-Key': 'nmem_key' });
  });
});
