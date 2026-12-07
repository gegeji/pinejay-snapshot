import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import { chronicleMemberWriteRoute, type MemberWriteDeps } from './member-write-route.js';
import type { BoardRouteContext } from '../../../shared/contracts/host-service.js';

function harness(request: MemberWriteDeps['request']) {
  const route = chronicleMemberWriteRoute({ request });
  const context: BoardRouteContext = {
    actorId: 'alice',
    listener: 'local',
    loopbackToken: null,
    recordAudit: vi.fn(),
    websiteSession: null,
  };
  async function call(body: unknown, method = 'POST', path = '/api/chronicle/member-actions/review') {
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

describe('collective member review route', () => {
  it('passes the scope on, reports the outcome and audits who asked', async () => {
    const groups = [{ id: 3, name: '示例组' }];
    const request = vi.fn(() => ({ groups, batches: 1, queued: 1 }));
    const h = harness(request);
    const r = await h.call({ opId: 'op-12345678', excludeGroupIds: [9], actor: 'forged' });
    expect(r).toMatchObject({ status: 200, result: { ok: true, dry_run: false, groups, batches: 1, queued: 1 } });
    expect(request).toHaveBeenCalledWith({ excludeGroupIds: [9], dryRun: false }, 'op-12345678');
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ actorId: 'alice', action: 'chronicle_member_review', status: 'succeeded' }),
    );
  });

  it('refuses a bad scope and anything but POST without asking for a review', async () => {
    const request = vi.fn(() => ({ groups: [], batches: 0, queued: 0 }));
    const h = harness(request);
    expect((await h.call({ opId: 'short' })).status).toBe(400);
    expect((await h.call({ opId: 'op-12345678', groupIds: ['1'] })).status).toBe(400);
    expect((await h.call({ opId: 'op-12345678', excludeGroupIds: 3 })).status).toBe(400);
    expect((await h.call({ opId: 'op-12345678', dryRun: 'yes' })).status).toBe(400);
    expect((await h.call({}, 'GET')).status).toBe(405);
    expect((await h.call({}, 'POST', '/api/chronicle/member-actions/other')).handled).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('records a failure', async () => {
    const h = harness(() => {
      throw new Error('queue is down');
    });
    expect(await h.call({ opId: 'op-12345678' })).toMatchObject({
      status: 500,
      result: { ok: false, error: 'queue is down' },
    });
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed' }));
  });
});
