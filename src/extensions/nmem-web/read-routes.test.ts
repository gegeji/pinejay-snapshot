import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { NmemWebClient } from './client.js';
import { handleNmemReadRoute } from './read-routes.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  vi.stubEnv('NMEM_API_URL', 'http://nmem.invalid');
  initMigratedTestDb();
});
afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
});

it('keeps policy read HTTP and diagnostics while adding a stable product reference', async () => {
  const policyModule = await import('./policy.js');
  const spy = vi.spyOn(policyModule, 'queryNmemPolicyView').mockImplementationOnce(() => {
    throw new Error('synthetic policy storage failure');
  });
  try {
    const result = await handleNmemReadRoute(
      {
        method: 'GET',
        pathname: '/api/nmem/policy',
        searchParams: new URLSearchParams(),
      },
      new NmemWebClient({ settings: hostExtensionSettings }),
    );
    expect(result).toMatchObject({
      status: 500,
      body: {
        error: 'synthetic policy storage failure',
        errorCode: 'nmem_policy_read_failed',
        errorMessage: { key: 'productError.nmemPolicyReadFailed', params: {} },
      },
    });
  } finally {
    spy.mockRestore();
  }
});

it('answers every retired audit route, including reopen, with 410', async () => {
  for (const [method, pathname] of [
    ['GET', '/api/nmem/audits'],
    ['GET', '/api/nmem/audits/synthetic-task'],
    ['POST', '/api/nmem/audits/synthetic-task/reopen'],
  ]) {
    const result = await handleNmemReadRoute(
      { method, pathname, searchParams: new URLSearchParams() },
      new NmemWebClient({ settings: hostExtensionSettings }),
    );
    expect(result).toEqual({ status: 410, body: { error: 'nmem_audits_retired' } });
  }
});
