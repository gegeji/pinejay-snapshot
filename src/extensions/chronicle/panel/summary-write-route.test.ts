import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import { chronicleSummaryWriteRoute, type SummaryWriteDeps } from './summary-write-route.js';
import type { BoardRouteContext } from '../../../shared/contracts/host-service.js';

function harness(request: SummaryWriteDeps['request']) {
  const route = chronicleSummaryWriteRoute({ request });
  const context: BoardRouteContext = {
    actorId: 'alice',
    listener: 'local',
    loopbackToken: null,
    recordAudit: vi.fn(),
    websiteSession: null,
  };
  async function call(body: unknown, method = 'POST', path = '/api/chronicle/summary-actions/regenerate') {
    let status = 0;
    let result: Record<string, unknown> = {};
    const req = Readable.from([JSON.stringify(body)]) as IncomingMessage;
    const res = {
      writeHead: (s: number) => {
        status = s;
      },
      end: (s: string) => {
        result = JSON.parse(s);
      },
    } as ServerResponse;
    const handled = await route.handle(method, path, req, res, context);
    return { status, result, handled };
  }
  return { context, call };
}

describe('summary regenerate route', () => {
  it('records the verified user, asks for the entity and reports when it was queued', async () => {
    const request = vi.fn(async () => ({ requestedAt: '2026-11-03T10:00:00Z', queued: true }));
    const h = harness(request);
    const r = await h.call({ entityId: 12, opId: 'op-12345678', actor: 'forged' });
    expect(r).toMatchObject({ status: 200, result: { ok: true, requested_at: '2026-11-03T10:00:00Z', queued: true } });
    expect(request).toHaveBeenCalledWith(12, 'op-12345678', 'alice');
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        actorId: 'alice',
        action: 'chronicle_summary_regenerate',
        status: 'succeeded',
        targetId: '12',
      }),
    );
  });

  it('refuses a bad body or method and passes a missing summary through as 404', async () => {
    const h = harness(vi.fn(async () => ({ error: 'entity 9 has no summary to regenerate', notFound: true })));
    expect((await h.call({ entityId: 'x', opId: 'op-12345678' })).status).toBe(400);
    expect((await h.call({ entityId: 3, opId: 'short' })).status).toBe(400);
    expect((await h.call({ entityId: 3, opId: 'op-12345678' }, 'GET')).status).toBe(405);
    expect((await h.call({}, 'POST', '/api/chronicle/summary-actions/other')).handled).toBe(false);
    const missing = await h.call({ entityId: 9, opId: 'op-12345678' });
    expect(missing.status).toBe(404);
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed' }));
  });
});
