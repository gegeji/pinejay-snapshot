import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import { chronicleCheckWriteRoute, type CheckWriteDeps } from './check-write-routes.js';
import type { BoardRouteContext } from '../../../shared/contracts/host-service.js';
import { assertPositionalArity } from '../db/write-contract.js';

function harness(over: Partial<CheckWriteDeps> = {}) {
  const deps: CheckWriteDeps = {
    apply: vi.fn(async () => ({ ok: true as const, stdout: '{"status":"pending"}', durationMs: 0 })),
    recheck: vi.fn(() => 0),
    ...over,
  };
  const route = chronicleCheckWriteRoute(deps);
  const context: BoardRouteContext = {
    actorId: 'alice',
    listener: 'local',
    loopbackToken: null,
    recordAudit: vi.fn(),
    websiteSession: null,
  };
  async function call(path: string, body: unknown, method = 'POST', actor = context) {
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
    const handled = await route.handle(method, `/api/chronicle/check-actions/${path}`, req, res, actor);
    return { status, result, handled };
  }
  return { deps, context, call };
}
const answer = {
  opId: 'test-op-123',
  revision: 'a'.repeat(64),
  choice: { kind: 'option', source: 'template', option: 'confirm' },
};
describe('authenticated check write route', () => {
  it('records the verified principal, ignores forged actors, and coalesces concurrent retries', async () => {
    const h = harness();
    const results = await Promise.all([
      h.call('issues/1/choose', { ...answer, actor: 'admin' }),
      h.call('issues/1/choose', { ...answer, actor: 'admin' }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(h.deps.apply).toHaveBeenCalledTimes(1);
    expect(h.deps.apply).toHaveBeenCalledWith(expect.objectContaining({ actor: 'panel:alice' }));
    expect(h.context.recordAudit).toHaveBeenCalledTimes(2);
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ actorId: 'alice', status: 'succeeded' }),
    );
    expect((await h.call('issues/1/choose', { ...answer, choice: { kind: 'rewrite', text: '别的' } })).status).toBe(
      409,
    );
  });
  it('maps content conflicts to 409 without asking the assistant and audits failure', async () => {
    const say = vi.fn(async () => {});
    const h = harness({
      apply: vi.fn(async () => ({
        ok: false as const,
        code: 'CHRONICLE_INVALID_INPUT' as const,
        error: 'CHECK_CONTENT_CHANGED',
      })),
      assistant: { say, end: vi.fn(async () => {}) },
    });
    expect((await h.call('issues/1/choose', answer)).status).toBe(409);
    expect(say).not.toHaveBeenCalled();
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  it('sends a choice that needs the model to the check assistant, and nothing else', async () => {
    const say = vi.fn(async () => {});
    const h = harness({
      apply: vi.fn(async () => ({
        ok: true as const,
        stdout: '{"id":1,"state":"assistant","say":"补充：伯婆也算他们家的","typed":"伯婆也算他们家的"}',
        durationMs: 0,
      })),
      assistant: { say, end: vi.fn(async () => {}) },
    });
    const sent = await h.call('issues/1/choose', { ...answer, choice: { kind: 'rewrite', text: '伯婆也算他们家的' } });
    expect(sent).toMatchObject({ status: 200, result: { ok: true, id: 1, state: 'assistant' } });
    expect(say).toHaveBeenCalledWith(1, '补充：伯婆也算他们家的', '伯婆也算他们家的');
    const template = harness({ assistant: { say, end: vi.fn(async () => {}) } });
    say.mockClear();
    expect((await template.call('issues/1/choose', answer)).status).toBe(200);
    expect(say).not.toHaveBeenCalled();
  });

  it('answers 503 when the assistant is unavailable, and template answers still go through', async () => {
    const say = vi.fn(async () => {
      throw new Error('CHECK_ASSISTANT_UNAVAILABLE: the container did not start');
    });
    const apply = vi.fn(async (input: { op: string }) => ({
      ok: true as const,
      stdout:
        input.op === 'apply-check-answer-draft'
          ? '{"id":1,"answerId":4,"state":"applied"}'
          : JSON.stringify({ id: 1, state: 'assistant', say: '补充：x' }),
      durationMs: 0,
    }));
    const end = vi.fn(async () => {});
    const h = harness({ apply, assistant: { say, end } });
    const refused = await h.call('issues/1/choose', { ...answer, choice: { kind: 'rewrite', text: 'x' } });
    expect(refused.status).toBe(503);
    expect(String(refused.result.error)).toContain('CHECK_ASSISTANT_UNAVAILABLE');
    const applied = await h.call('issues/1/apply-draft', { opId: 'test-op-apply', answerId: 4 });
    expect(applied).toMatchObject({ status: 200, result: { state: 'applied' } });
    expect(end).toHaveBeenCalledWith(1);
  });

  it('undoes the latest answer once per operation, audited, and maps a changed row to 409', async () => {
    const h = harness({
      apply: vi.fn(async () => ({
        ok: true as const,
        stdout: '{"id":3,"answerId":7,"state":"undone"}',
        durationMs: 0,
      })),
    });
    const results = await Promise.all([
      h.call('issues/3/undo-answer', { opId: 'undo-op-123' }),
      h.call('issues/3/undo-answer', { opId: 'undo-op-123' }),
    ]);
    expect(results.map((r) => [r.status, r.result.state])).toEqual([
      [200, 'undone'],
      [200, 'undone'],
    ]);
    expect(h.deps.apply).toHaveBeenCalledTimes(1);
    expect(h.deps.apply).toHaveBeenCalledWith({ op: 'undo-check-answer', actor: 'panel:alice', argv: ['3'] });
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'chronicle_check_undo_answer', targetId: '3', status: 'succeeded' }),
    );
    const refused = harness({
      apply: vi.fn(async () => ({
        ok: false as const,
        code: 'CHRONICLE_INVALID_INPUT' as const,
        error: 'CHECK_UNDO_CHANGED: statements#12 was written after this answer',
      })),
    });
    expect((await refused.call('issues/3/undo-answer', { opId: 'undo-op-456' })).status).toBe(409);
  });

  it('drops a draft with answerId, in arguments the writer contract accepts', async () => {
    const h = harness({
      apply: vi.fn(async () => ({
        ok: true as const,
        stdout: '{"id":3,"answerId":9,"state":"discarded"}',
        durationMs: 0,
      })),
    });
    const dropped = await h.call('issues/3/undo-answer', { opId: 'drop-op-123', answerId: 9 });
    expect(dropped).toMatchObject({ status: 200, result: { state: 'discarded' } });
    expect(h.deps.apply).toHaveBeenCalledWith({ op: 'undo-check-answer', actor: 'panel:alice', argv: ['3', '9'] });
    expect(() => assertPositionalArity('undo-check-answer', ['3', '9'])).not.toThrow();
    expect((await h.call('issues/3/undo-answer', { opId: 'drop-op-456', answerId: 'x' })).status).toBe(400);
  });

  it('asks an undone correction again when the user reopens it, audited, and maps a refusal to 409', async () => {
    const h = harness({
      apply: vi.fn(async () => ({ ok: true as const, stdout: '{"id":3,"state":"open"}', durationMs: 0 })),
    });
    const reopened = await h.call('issues/3/reopen', { opId: 'reopen-op-123' });
    expect(reopened).toMatchObject({ status: 200, result: { state: 'open' } });
    expect(h.deps.apply).toHaveBeenCalledWith({ op: 'reopen-check-issue', actor: 'panel:alice', argv: ['3'] });
    expect(() => assertPositionalArity('reopen-check-issue', ['3'])).not.toThrow();
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'chronicle_check_reopen', targetId: '3', status: 'succeeded' }),
    );
    const refused = harness({
      apply: vi.fn(async () => ({
        ok: false as const,
        code: 'CHRONICLE_INVALID_INPUT' as const,
        error: 'CHECK_NOT_REOPENABLE',
      })),
    });
    expect((await refused.call('issues/3/reopen', { opId: 'reopen-op-456' })).status).toBe(409);
  });

  it('requires a choice, JSON object, op id and POST', async () => {
    const h = harness();
    for (const body of [[], {}, { ...answer, choice: undefined }])
      expect((await h.call('issues/1/choose', body)).status).toBe(400);
    expect((await h.call('issues/1/choose', answer, 'GET')).status).toBe(405);
    expect(h.deps.apply).not.toHaveBeenCalled();
  });

  it('no longer takes the old confirm, dismiss, answer and undo-merge actions', async () => {
    const h = harness();
    for (const action of ['confirm', 'dismiss', 'answer', 'undo-merge'])
      expect((await h.call(`issues/1/${action}`, answer)).handled).toBe(false);
  });

  it('settles a side finding once per operation, audited', async () => {
    const h = harness({
      apply: vi.fn(async () => ({
        ok: true as const,
        stdout: '{"id":4,"index":0,"action":"open","requestId":80}',
        durationMs: 0,
      })),
    });
    const body = { opId: 'side-op-123', index: 0, action: 'open' };
    expect((await h.call('issues/4/side-finding', body)).result).toMatchObject({ ok: true, requestId: 80 });
    await h.call('issues/4/side-finding', body);
    expect(h.deps.apply).toHaveBeenCalledTimes(1);
    expect(h.deps.apply).toHaveBeenCalledWith({
      op: 'settle-check-side-finding',
      actor: 'panel:alice',
      argv: ['4', '0', 'open'],
    });
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'chronicle_check_side_finding', targetId: '4', status: 'succeeded' }),
    );
    expect((await h.call('issues/4/side-finding', { ...body, opId: 'side-op-456', action: 'later' })).status).toBe(400);
  });

  it('settles a custom category once per operation, audited by label, and refuses a bad body', async () => {
    const h = harness({
      apply: vi.fn(async () => ({
        ok: true as const,
        stdout: '{"label":"称呼对不上","action":"merge","category":"who","views":3,"changed":true}',
        durationMs: 0,
      })),
    });
    const body = { opId: 'cat-op-123', label: '称呼对不上', action: 'merge', category: 'who' };
    const results = await Promise.all([h.call('categories', body), h.call('categories', body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(h.deps.apply).toHaveBeenCalledTimes(1);
    expect(h.deps.apply).toHaveBeenCalledWith({
      op: 'settle-check-category',
      actor: 'panel:alice',
      argv: ['称呼对不上', 'merge', 'who'],
    });
    expect(h.context.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'chronicle_check_category',
        targetKind: 'check_category',
        targetId: '称呼对不上',
      }),
    );
    expect((await h.call('categories', { ...body, label: '别的' })).status).toBe(409);
    for (const bad of [
      { opId: 'cat-op-456', label: '', action: 'promote' },
      { opId: 'cat-op-457', label: '称呼', action: 'rename' },
      { opId: 'cat-op-458', label: '称呼', action: 'merge' },
    ])
      expect((await h.call('categories', bad)).status).toBe(400);
  });
});
