import http from 'http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createChronicleAgentWriteHandler,
  type ChronicleWriteIdentity,
  type ChronicleWriter,
} from './agent-write-route.js';
import type { ChronicleApplyResult } from '../db/types.js';
import { HOST_ONLY_CHRONICLE_WRITE_OPS } from '../chronicle-writer.js';

const sessions = vi.hoisted(() => ({ threads: new Map<string, string>(), groups: new Map<string, string>() }));
vi.mock('../../../shared/db/sessions.js', () => ({
  getSession: (id: string) =>
    sessions.threads.has(id)
      ? {
          id,
          thread_id: sessions.threads.get(id),
          agent_group_id: sessions.groups.get(id) ?? 'chronicle_compiler',
          status: 'active',
        }
      : undefined,
}));
const deniedCalls: Array<Record<string, unknown>> = [];
const overriddenCalls: Array<Record<string, unknown>> = [];
vi.mock('../host/access-denied.js', () => ({
  recordChronicleAccessDenied: (input: Record<string, unknown>) => deniedCalls.push(input),
  recordChronicleActorOverridden: (input: Record<string, unknown>) => overriddenCalls.push(input),
}));

describe('createChronicleAgentWriteHandler', () => {
  let server: http.Server;
  let base: string;

  function start(
    resolveBearerIdentity: (bearer: string) => ChronicleWriteIdentity | null,
    writer: ChronicleWriter,
    resolveModel?: (sessionId: string) => string,
  ): Promise<void> {
    server = http.createServer(
      createChronicleAgentWriteHandler({
        resolveBearerIdentity,
        writer,
        resolveModel,
      }),
    );
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        base = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  afterEach(() => {
    server?.close();
    overriddenCalls.length = 0;
  });

  const writeOk: ChronicleWriter = async () => ({ ok: true, stdout: 'added fragment 12', durationMs: 3 });

  it('401s when no bearer is supplied and never calls the writer', async () => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_agent', sessionId: 's' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'add-fragment', argv: ['hi'] }),
    });
    expect(res.status).toBe(401);
    expect(writer).not.toHaveBeenCalled();
  });

  it('403s a read-only agent group (chronicle_web_agent) even with a valid bearer', async () => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_web_agent', sessionId: 's' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'add-fragment', argv: ['hi'], actor: 'whatever' }),
    });
    expect(res.status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
  });

  async function writeAs(agentGroupId: string, actor: string | undefined): Promise<ReturnType<typeof vi.fn>> {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId, sessionId: 'bearer-session' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'add-fragment', argv: ['今天有点累'], ...(actor === undefined ? {} : { actor }) }),
    });
    expect(res.status).toBe(200);
    return writer;
  }

  it.each([
    ['chronicle_agent', '对话官'],
    ['chronicle_compiler', '编纂官'],
  ])('signs a normal write from %s as %s without an event', async (group, name) => {
    const writer = await writeAs(group, name);
    expect(writer).toHaveBeenCalledWith({ op: 'add-fragment', argv: ['今天有点累'], actor: name });
    expect(overriddenCalls).toEqual([]);
  });

  it('signs a write without an actor with the name of the bearer group', async () => {
    const writer = await writeAs('chronicle_agent', undefined);
    expect(writer).toHaveBeenCalledWith({ op: 'add-fragment', argv: ['今天有点累'], actor: '对话官' });
    expect(overriddenCalls).toEqual([]);
  });

  it.each([
    ['another writer', 'chronicle_agent', '编纂官', '对话官'],
    ['a checking group', 'chronicle_compiler', '核查官', '编纂官'],
    ['a Host rule', 'chronicle_agent', 'host-statements', '对话官'],
    ['a repair script', 'chronicle_compiler', 'repair:fix', '编纂官'],
  ])('replaces a claimed %s name with the bearer group and records it', async (_, group, claimed, name) => {
    const writer = await writeAs(group, claimed);
    expect(writer).toHaveBeenCalledWith({ op: 'add-fragment', argv: ['今天有点累'], actor: name });
    expect(overriddenCalls).toEqual([
      {
        agentGroupId: group,
        sessionId: 'bearer-session',
        route: 'bridge-write',
        op: 'add-fragment',
        claimedActor: claimed,
        actor: name,
      },
    ]);
  });

  it('stamps the raising session on add-clarification-request over a forged one', async () => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_compiler', sessionId: 'compiler-session' }), writer);
    const argv = ['date_conflict', 'low', '哪天？', '', '[1]'];
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'add-clarification-request', argv: [...argv, '', '', '', '', 'forged'] }),
    });
    expect(res.status).toBe(200);
    expect(writer).toHaveBeenCalledWith({
      op: 'add-clarification-request',
      argv: [...argv, '', '', '', '', 'compiler-session'],
      actor: '编纂官',
    });
  });

  it('refuses restore-statement from a container group that may retract', async () => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_agent', sessionId: 'agent-session' }), writer);
    const response = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'restore-statement', argv: ['12', '撤错了'] }),
    });
    expect(response.status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
  });

  it('stamps the summary writer session and leaves the model to the host', async () => {
    const writer = vi.fn(writeOk);
    await start(
      () => ({ agentGroupId: 'chronicle_compiler', sessionId: 'actual-session' }),
      writer,
      () => 'codex/test-model',
    );
    const response = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({
        op: 'set-entity-summary',
        argv: ['5', '概要', '[1,2]', 'forged-session', 'forged-model'],
      }),
    });
    expect(response.status).toBe(200);
    expect(writer).toHaveBeenCalledWith({
      op: 'set-entity-summary',
      argv: ['5', '概要', '[1,2]', 'actual-session', 'codex/test-model'],
      actor: '编纂官',
    });
  });

  it.each([
    ['add-statements', { fields: { statements: [], rationale: 'r' } }, ['[]', 'r', 'actual-session']],
    ['add-statements', { argv: ['[]', 'r', 'forged-session'] }, ['[]', 'r', 'actual-session']],
    [
      'mark-fragment-nothing-to-record',
      { fields: { fragment_id: 4, reason: '应答' } },
      ['4', '应答', 'actual-session'],
    ],
    ['add-compiler-run', { fields: { outcome: 'clean' } }, ['', '', '', 'clean', '', '', '', '', 'actual-session']],
  ])('stamps the compiler session from the bearer for %s (%j)', async (op, body, expected) => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_compiler', sessionId: 'actual-session' }), writer);
    const response = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op, ...body }),
    });
    expect(response.status).toBe(200);
    expect(writer).toHaveBeenCalledWith({ op, argv: expected, actor: '编纂官' });
  });

  it('does not let a container call the claim op itself', async () => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_compiler', sessionId: 'actual-session' }), writer);
    const response = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'claim-fragment-batches', fields: {} }),
    });
    expect(response.status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
  });

  it('rejects every shared host-only operation for a normal writable container group', async () => {
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_agent', sessionId: 'chat' }), writer);
    for (const op of HOST_ONLY_CHRONICLE_WRITE_OPS) {
      const res = await fetch(`${base}/chronicle/write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
        body: JSON.stringify({ op, argv: [], actor: 'host-maintenance' }),
      });
      expect(res.status, op).toBe(403);
    }
    expect(writer).not.toHaveBeenCalled();
  });

  it('maps a CHRONICLE_NOT_FOUND write result to HTTP 404 with the body unchanged', async () => {
    const writer: ChronicleWriter = async (): Promise<ChronicleApplyResult> => ({
      ok: false,
      error: 'no such event 999',
      code: 'CHRONICLE_NOT_FOUND',
    });
    await start(() => ({ agentGroupId: 'chronicle_agent', sessionId: 's' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'update-event', argv: ['999', '--title', 'x'] }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ChronicleApplyResult;
    expect(body).toEqual({ ok: false, error: 'no such event 999', code: 'CHRONICLE_NOT_FOUND' });
  });

  it('maps an UNKNOWN_OP write result to HTTP 400', async () => {
    const writer: ChronicleWriter = async (): Promise<ChronicleApplyResult> => ({
      ok: false,
      error: 'unknown op',
      code: 'UNKNOWN_OP',
    });
    await start(() => ({ agentGroupId: 'chronicle_agent', sessionId: 's' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op: 'bogus' }),
    });
    expect(res.status).toBe(400);
  });

  async function post(agentGroupId: string, op: string, writer = vi.fn(writeOk)) {
    deniedCalls.length = 0;
    await start(() => ({ agentGroupId, sessionId: 'sess-1' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op, argv: [] }),
    });
    server.close();
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, writer };
  }

  it.each([
    ['chronicle_web_agent', 'add-entity'],
    ['chronicle_web_agent', 'resolve-clarification-request'],
    ['chronicle_auditor', 'add-clarification-request'],
    ['chronicle_adjudicator', 'resolve-clarification-request'],
    ['chronicle_agent', 'add-compiler-run'],
    ['chronicle_agent', 'mark-clarification-asked'],
    ['chronicle_compiler', 'mark-clarification-asked'],
    ['chronicle_agent', 'add-fragment-if-new'],
    ['chronicle_agent', 'complete-trace'],
    ['chronicle_agent', 'log-read'],
    ['chronicle_compiler', 'insert-trace'],
    ['chronicle_compiler', 'migrate'],
    ['chronicle_agent', 'init'],
    ['qa2_agent', 'add-fragment'],
  ])('403s %s calling %s, records the refusal and never calls the writer', async (group, op) => {
    const { status, body, writer } = await post(group, op);
    expect(status).toBe(403);
    expect(body).toMatchObject({ ok: false, code: 'CHRONICLE_WRITE_FORBIDDEN' });
    expect(writer).not.toHaveBeenCalled();
    expect(deniedCalls).toEqual([
      expect.objectContaining({ agentGroupId: group, sessionId: 'sess-1', route: 'bridge-write', op }),
    ]);
  });

  it.each([
    ['chronicle_compiler', 'add-compiler-run'],
    ['chronicle_compiler', 'delete-entity'],
    ['chronicle_compiler', 'resolve-clarification-request'],
    ['chronicle_agent', 'merge-entity'],
  ])('lets %s call %s, as it did on the production Host', async (group, op) => {
    const { status, writer } = await post(group, op);
    expect(status).toBe(200);
    expect(writer).toHaveBeenCalledOnce();
    expect(deniedCalls).toEqual([]);
  });

  async function postIn(thread: string, op: string, fields: Record<string, unknown>) {
    deniedCalls.length = 0;
    sessions.threads.set('sess-view', thread);
    const writer = vi.fn(writeOk);
    await start(() => ({ agentGroupId: 'chronicle_adjudicator', sessionId: 'sess-view' }), writer);
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op, fields }),
    });
    server.close();
    sessions.threads.delete('sess-view');
    return { status: res.status, writer };
  }

  it.each([
    ['retract-statement', { id: 3, reason: 'x' }],
    ['resolve-clarification-request', { id: 7, status: 'resolved' }],
  ])('refuses %s in a check view run', async (op, fields) => {
    const { status, writer } = await postIn('auditor:check-view-7-abc', op, fields);
    expect(status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
  });

  it.each(['auditor:adjudicate-7', 'check:7'])(
    'refuses propose-check-view outside a check view run (%s)',
    async (thread) => {
      const { status, writer } = await postIn(thread, 'propose-check-view', { request_id: 7, view: {} });
      expect(status).toBe(403);
      expect(writer).not.toHaveBeenCalled();
    },
  );
});

describe('check assistant writes', () => {
  let server: http.Server;
  afterEach(() => {
    server?.close();
    sessions.threads.delete('sess-assist');
    sessions.groups.delete('sess-assist');
  });

  async function postAssistant(
    op: string,
    fields: Record<string, unknown> | string,
    { thread = 'check:7', said = [] as string[] } = {},
  ) {
    deniedCalls.length = 0;
    sessions.threads.set('sess-assist', thread);
    sessions.groups.set('sess-assist', 'chronicle_check_assistant');
    const writer = vi.fn<ChronicleWriter>(async () => ({ ok: true, stdout: '{"status":"ready"}', durationMs: 1 }));
    const viewed: number[] = [];
    server = http.createServer(
      createChronicleAgentWriteHandler({
        resolveBearerIdentity: () => ({ agentGroupId: 'chronicle_check_assistant', sessionId: 'sess-assist' }),
        writer,
        afterAssistantView: (id) => viewed.push(id),
        assistantUserTexts: () => said,
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ op, fields }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, writer, viewed };
  }

  it('lets the assistant hand in a view of its own request, marks it as the assistant and tells the page', async () => {
    const { status, writer, viewed } = await postAssistant('propose-check-view', {
      request_id: 7,
      view: { blocks: [] },
    });
    expect(status).toBe(200);
    expect(writer).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'propose-check-view', argv: ['7', '{"blocks":[]}', 'sess-assist', 'assistant'] }),
    );
    expect(viewed).toEqual([7]);
  });

  it('locks the session to the request of its thread', async () => {
    const { status, body, writer, viewed } = await postAssistant('propose-check-view', {
      request_id: 8,
      view: { blocks: [] },
    });
    expect(status).toBe(403);
    expect(String(body.error)).toContain('request #7 only');
    expect(writer).not.toHaveBeenCalled();
    expect(viewed).toEqual([]);
    expect(deniedCalls).toEqual([expect.objectContaining({ agentGroupId: 'chronicle_check_assistant' })]);
  });

  it.each([
    ['retract-statement', { id: 3, reason: 'x' }],
    ['add-statements', { statements: [] }],
    ['resolve-clarification-request', { id: 7, status: 'resolved' }],
    ['add-clarification-request', { request_type: 'other', question: 'x' }],
    ['merge-entity', { merged_id: 1, canonical_id: 2 }],
  ])('refuses %s: the assistant only proposes views', async (op, fields) => {
    const { status, writer } = await postAssistant(op, fields);
    expect(status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
  });

  it('accepts an option quoting the user only with words the user said in this conversation', async () => {
    const view = (answer: string) => ({
      request_id: 7,
      view: { blocks: [{ kind: 'choice', id: 'main', options: [{ id: 'a', answer }] }] },
    });
    const said = ['伯婆也算他们家的', '回答追问「是谁？」：是表姐'];
    expect((await postAssistant('propose-check-view', view('伯婆也算他们家的'), { said })).status).toBe(200);
    expect((await postAssistant('propose-check-view', view('是表姐'), { said })).status).toBe(200);
    const made = await postAssistant('propose-check-view', view('伯婆不算'), { said });
    expect(made.status).toBe(403);
    expect(made.writer).not.toHaveBeenCalled();
  });

  it('reads fields sent as JSON text as the object it spells', async () => {
    const { status, writer } = await postAssistant(
      'propose-check-view',
      JSON.stringify({ request_id: 7, view: { blocks: [] } }),
    );
    expect(status).toBe(200);
    expect(writer).toHaveBeenCalledOnce();
  });
});
