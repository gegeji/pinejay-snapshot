import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../shared/db/connection.js';
import { parseProductFailure } from '../../shared/i18n/product-errors.js';
import { createWidget, softDeleteWidget } from '../../extensions/widget-renderer/db.js';
import { widgetGalleryBoardRoute } from '../../extensions/widget-renderer/gallery-board-route.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let board: RuntimeBoardServer | undefined;
const token = 'synthetic-widget-test-token';
const previous = process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN;

beforeEach(async () => {
  process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN = token;
  initMigratedTestDb();
  board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: os.tmpdir(),
    extensionRoutes: [widgetGalleryBoardRoute],
  });
});

afterEach(async () => {
  await board?.close();
  closeDb();
  if (previous === undefined) delete process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN;
  else process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN = previous;
});

const get = (id: string) =>
  fetch(`${board!.url}/api/runtime-board/widgets/${encodeURIComponent(id)}`, {
    headers: { 'x-nanoclaw-loopback-token': token },
  });

describe('GET /api/runtime-board/widgets/<id>', () => {
  it('returns the metadata of a widget that is neither the newest nor agent-authored', async () => {
    const db = getDb();
    const older = createWidget(db, { agentGroupId: 'g1', title: 'Older', description: 'd', html: '<h1>a</h1>' });
    const host = createWidget(db, { agentGroupId: 'g1', title: 'Dossier', description: 'd', html: '' });
    db.prepare("UPDATE widgets SET origin='host:nmem-governance' WHERE id=?").run(host.id);
    createWidget(db, { agentGroupId: 'g2', title: 'Newest', description: 'd', html: '' });

    const res = await get(older.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { widget: Record<string, unknown> };
    expect(body.widget).toMatchObject({ id: older.id, title: 'Older', status: 'draft', origin: 'agent' });
    expect(body.widget).not.toHaveProperty('html');

    const hostRes = await get(host.id);
    expect(hostRes.status).toBe(200);
    expect(((await hostRes.json()) as { widget: { origin: string } }).widget.origin).toBe('host:nmem-governance');
  });

  it('answers 410 for a deleted widget and 404 with a typed failure for an unknown one', async () => {
    const gone = createWidget(getDb(), { agentGroupId: 'g1', title: 'Gone', description: 'd', html: '' });
    softDeleteWidget(getDb(), gone.id);

    const deleted = await get(gone.id);
    expect(deleted.status).toBe(410);
    expect(await deleted.json()).toEqual({ error: 'widget_deleted' });

    const missing = await get('widget_missing');
    expect(missing.status).toBe(404);
    const body = (await missing.json()) as { error: string; errorCode: string; errorMessage: unknown };
    expect(body.error).toBe('widget_not_found');
    expect(parseProductFailure({ code: body.errorCode, message: body.errorMessage })?.code).toBe(
      'tools_widget_not_found',
    );
  });
});
