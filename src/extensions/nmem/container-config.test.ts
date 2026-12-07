import { describe, expect, it, vi } from 'vitest';

import { HostServiceSupervisor } from '../../core/extension-runtime/host-services.js';
import type { ContainerConfig } from '../../shared/groups-host/group-config-contract.js';
import { assertNmemEndpointValid, createNmemContainerConfig } from './container-config.js';
import { nmemHostExtension } from './extension.js';
import type { HostService } from '../../shared/contracts/host-service.js';

function settings(values: Record<string, string>) {
  return { get: (key: string) => values[key], processEnv: () => ({}) };
}

const config = { mcpServers: {} } as unknown as ContainerConfig;

function env(
  values: Record<string, string>,
  overrides: Partial<{ config: ContainerConfig; sharedDataAllowed: boolean }> = {},
) {
  return createNmemContainerConfig(settings(values)).env!({
    agentGroupId: 'g',
    config,
    sharedDataAllowed: true,
    hostAddress: 'gateway.test',
    ...overrides,
  });
}

describe('nMem container environment', () => {
  it('forwards only the capability and never the memory server address or key', () => {
    const entries = env(
      { NMEM_API_URL: 'http://127.0.0.1:14242/', NMEM_API_KEY: 'nmem-real-key-0c4e2a-unique' },
      { config: { ...config, nmemCapability: 'curate' } },
    );
    expect(entries).toEqual([{ name: 'NANOCLAW_NMEM_CAPABILITY', value: 'curate', forward: true }]);
    expect(JSON.stringify(entries)).not.toContain('nmem-real-key-0c4e2a-unique');
    expect(JSON.stringify(entries)).not.toContain('127.0.0.1');
  });
});

describe('nMem endpoint check at Host startup', () => {
  it('accepts no endpoint and a well-formed one', () => {
    expect(() => assertNmemEndpointValid(settings({}))).not.toThrow();
    expect(() => assertNmemEndpointValid(settings({ NMEM_API_URL: 'https://mem.example.test/api' }))).not.toThrow();
  });

  it.each(['mem.example.test:14242', 'ftp://mem.example.test', 'http//mem.example.test'])(
    'names the setting for %s',
    (url) => {
      expect(() => assertNmemEndpointValid(settings({ NMEM_API_URL: url }))).toThrow(
        /^NMEM_API_URL is not a valid http\(s\) URL/,
      );
    },
  );

  it('reports a malformed address by setting name and lets the Host continue', async () => {
    const services: { extensionId: string; service: HostService<unknown> }[] = [];
    nmemHostExtension.setup({
      settings: settings({ NMEM_API_URL: 'not a url' }),
      on: () => undefined,
      addSweepPhases: () => undefined,
      contributeContainerConfig: () => undefined,
      registerContainerService: () => undefined,
      registerEventKinds: () => undefined,
      registerBoardRoute: () => undefined,
      registerCliCommand: () => undefined,
      registerService: (service: HostService<unknown>) => services.push({ extensionId: 'nmem', service }),
    } as never);
    const events: Array<{ severity: string; detail: Record<string, unknown> }> = [];
    const supervisor = new HostServiceSupervisor(services, {
      context: { rehearsal: false },
      recordEvent: (event) => void events.push(event as (typeof events)[number]),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const result = await supervisor.startPhase('prepare');
    expect(result.degraded).toEqual(['nmem/endpoint check']);
    expect(events).toEqual([
      expect.objectContaining({
        severity: 'warn',
        detail: expect.objectContaining({
          kind: 'extension.service-start-failed',
          error: expect.stringContaining('NMEM_API_URL is not a valid http(s) URL'),
        }),
      }),
    ]);
  });
});
