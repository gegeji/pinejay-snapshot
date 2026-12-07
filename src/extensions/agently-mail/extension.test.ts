import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup, updateAgentGroupConfigFlags } from '../../shared/db/agent-groups.js';
import { closeDb } from '../../shared/db/connection.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import {
  containerServiceServesGroup,
  scopeContainerServiceBearer,
  type ContainerService,
} from '../../shared/contracts/host-service.js';

const sidecar = vi.hoisted(() => ({ runSidecarContainer: vi.fn() }));
vi.mock('../../core/container/sidecar-container.js', () => sidecar);

import { agentlyMailHostExtension } from './extension.js';
import { AGENTLY_MAIL_RUN_PATH } from './service.js';

function registeredService(): ContainerService {
  const services: ContainerService[] = [];
  agentlyMailHostExtension.setup({
    install: { dataDir: '/synthetic/data' },
    registerContainerService: (service: ContainerService) => services.push(service),
  } as never);
  expect(services).toHaveLength(1);
  return services[0];
}

beforeEach(() => {
  initMigratedTestDb();
  for (const id of ['ag-mail-on', 'ag-mail-off']) {
    createAgentGroup({ id, name: id, folder: id.replace(/-/g, '_'), created_at: '2026-12-01T00:00:00.000Z' });
  }
  updateAgentGroupConfigFlags('ag-mail-on', { agently_mail_enabled: 1 });
  sidecar.runSidecarContainer.mockReset();
});

afterEach(() => closeDb());

describe('Agently mail extension', () => {
  it('serves only groups with the mail switch on, and stops when the switch is turned off', () => {
    const service = registeredService();

    expect(containerServiceServesGroup(service, 'ag-mail-on')).toBe(true);
    expect(containerServiceServesGroup(service, 'ag-mail-off')).toBe(false);
    expect(containerServiceServesGroup(service, 'ag-unknown')).toBe(false);

    updateAgentGroupConfigFlags('ag-mail-on', { agently_mail_enabled: 0 });
    expect(containerServiceServesGroup(service, 'ag-mail-on')).toBe(false);
  });

  it('refuses a container of a group with the switch off without starting a sidecar', async () => {
    const service = registeredService();
    const resolve = scopeContainerServiceBearer(service, (bearer) =>
      bearer === 'off-bearer' ? { agentGroupId: 'ag-mail-off', sessionId: 'sess-off' } : null,
    );
    const server = http.createServer(service.createHandler({ resolveBearerIdentity: resolve }));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}${AGENTLY_MAIL_RUN_PATH}`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer off-bearer', 'content-type': 'application/json' },
          body: JSON.stringify({ args: ['message', '+list'] }),
        },
      );
      expect(response.status).toBe(401);
      expect(sidecar.runSidecarContainer).not.toHaveBeenCalled();
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});
