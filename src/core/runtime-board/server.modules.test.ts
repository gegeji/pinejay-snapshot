import { exampleCardKey, registerExampleCard } from '../../shared/contracts/__tests__/example-panel-card.js';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { panelContractVersion, type PanelContribution } from '../../shared/contracts/shared/panel.js';
import { closeDb } from '../../shared/db/connection.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

registerExampleCard();

const token = 'synthetic-modules-test-token';
let board: RuntimeBoardServer | undefined;

const { extensionId, ...cardWire } = {
  id: 'wiki.overview',
  extensionId: 'wiki',
  slot: 'overview.card',
  component: exampleCardKey,
  titleKey: 'wiki.title',
  order: 100,
  size: 'l12',
} satisfies PanelContribution;

async function start(panelContributions?: readonly PanelContribution[]): Promise<string> {
  board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: os.tmpdir(),
    loopbackToken: token,
    panelContributions,
  });
  return `${board.url}/api/runtime-board/modules`;
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(async () => {
  await board?.close();
  board = undefined;
  closeDb();
});

describe('GET /api/runtime-board/modules', () => {
  it('lists the contributions by extension with the contract version', async () => {
    const res = await fetch(await start([{ ...cardWire, extensionId }]), {
      headers: { 'x-nanoclaw-loopback-token': token },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      contractVersion: panelContractVersion(),
      modules: [{ id: 'wiki', contributions: [cardWire] }],
    });
  });

  it('answers an empty module list when nothing contributes', async () => {
    const res = await fetch(await start(), { headers: { 'x-nanoclaw-loopback-token': token } });
    expect(await res.json()).toEqual({ contractVersion: panelContractVersion(), modules: [] });
  });

  it('keeps the loopback token requirement of the other reads and answers only GET', async () => {
    const url = await start([{ ...cardWire, extensionId }]);
    expect((await fetch(url)).status).toBe(403);
    const post = await fetch(url, { method: 'POST', headers: { 'x-nanoclaw-loopback-token': token } });
    expect(post.status).not.toBe(200);
  });
});
