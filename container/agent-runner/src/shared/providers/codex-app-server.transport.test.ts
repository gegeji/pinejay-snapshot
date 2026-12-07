import { describe, it, expect } from 'bun:test';

import {
  attachCodexAutoApproval,
  markCodexAppServerFatal,
  sendCodexRequest,
  sendCodexResponse,
  startCodexTurn,
  startOrResumeCodexThread,
  verifyCodexGuardHook,
  verifyCodexMcpInventory,
  type AppServer,
  type JsonRpcResponse,
  type JsonRpcServerRequest,
} from './codex-app-server.js';

interface Harness {
  server: AppServer;
  lines: string[];
  parsed: () => Array<Record<string, unknown>>;
}

function harness(opts: { writeError?: Error } = {}): Harness {
  const lines: string[] = [];
  const server = {
    process: {
      stdin: {
        write: (line: string) => {
          if (opts.writeError) throw opts.writeError;
          lines.push(line);
          return true;
        },
      },
      kill: () => true,
    },
    stdoutLines: { close: () => undefined },
    pending: new Map(),
    notificationHandlers: [],
    serverRequestHandlers: [],
    stderrHandlers: [],
    fatalHandlers: [],
  } as unknown as AppServer;

  return {
    server,
    lines,
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

function deliver(server: AppServer, resp: JsonRpcResponse): void {
  const handler = server.pending.get(resp.id);
  if (!handler) return;
  server.pending.delete(resp.id);
  handler.resolve(resp);
}

function serverRequest(server: AppServer, req: JsonRpcServerRequest): void {
  for (const h of [...server.serverRequestHandlers]) h(req);
}

function captureConsoleError(): { restore: () => void; messages: string[] } {
  const messages: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    messages.push(args.map((a) => String(a)).join(' '));
  };
  return {
    messages,
    restore: () => {
      console.error = original;
    },
  };
}

describe('sendCodexRequest', () => {
  it('writes one newline-terminated JSON-RPC line carrying the method and params', async () => {
    const h = harness();
    const pending = sendCodexRequest(h.server, 'thread/start', { model: 'gpt-5.5', cwd: '/workspace' });

    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]!.endsWith('\n')).toBe(true);
    const req = h.parsed()[0]!;
    expect(req.method).toBe('thread/start');
    expect(req.params).toEqual({ model: 'gpt-5.5', cwd: '/workspace' });
    expect(typeof req.id).toBe('number');

    deliver(h.server, { id: req.id as number, result: { thread: { id: 't-1' } } });
    await expect(pending).resolves.toEqual({ id: req.id as number, result: { thread: { id: 't-1' } } });
  });

  it('correlates concurrent requests by id even when responses arrive out of order', async () => {
    const h = harness();
    const first = sendCodexRequest(h.server, 'thread/resume', { threadId: 't-1' });
    const second = sendCodexRequest(h.server, 'turn/start', { threadId: 't-1' });

    const [firstReq, secondReq] = h.parsed();
    expect(firstReq!.id).not.toBe(secondReq!.id);
    expect(h.server.pending.size).toBe(2);

    deliver(h.server, { id: secondReq!.id as number, result: 'second' });
    deliver(h.server, { id: firstReq!.id as number, result: 'first' });

    await expect(first).resolves.toMatchObject({ result: 'first' });
    await expect(second).resolves.toMatchObject({ result: 'second' });
    expect(h.server.pending.size).toBe(0);
  });

  it('resolves error responses instead of rejecting, leaving the JSON-RPC error to the caller', async () => {
    const h = harness();
    const pending = sendCodexRequest(h.server, 'thread/resume', { threadId: 'gone' });
    const id = h.parsed()[0]!.id as number;
    deliver(h.server, { id, error: { code: -32602, message: 'thread not found' } });

    const resp = await pending;
    expect(resp.error?.message).toBe('thread not found');
  });

  it('rejects without writing anything once the app-server is fatal', async () => {
    const h = harness();
    const fatal = new Error('Codex app-server exited: code=1 signal=null');
    markCodexAppServerFatal(h.server, fatal);

    await expect(sendCodexRequest(h.server, 'turn/start', {})).rejects.toBe(fatal);
    expect(h.lines).toHaveLength(0);
    expect(h.server.pending.size).toBe(0);
  });

  it('rejects with the first fatal error when a later failure follows', async () => {
    const h = harness();
    const first = new Error('process error: EPIPE');
    markCodexAppServerFatal(h.server, first);
    markCodexAppServerFatal(h.server, new Error('Codex app-server exited: code=null signal=SIGTERM'));

    await expect(sendCodexRequest(h.server, 'turn/start', {})).rejects.toBe(first);
  });

  it('rejects an in-flight request when the app-server dies mid-request', async () => {
    const h = harness();
    const pending = sendCodexRequest(h.server, 'turn/start', { threadId: 't-1' });
    expect(h.server.pending.size).toBe(1);

    const fatal = new Error('Codex app-server exited: code=null signal=SIGKILL');
    markCodexAppServerFatal(h.server, fatal);

    await expect(pending).rejects.toBe(fatal);
    expect(h.server.pending.size).toBe(0);
  });

  it('rejects on timeout naming the method and budget, and ignores a late response', async () => {
    const h = harness();
    const pending = sendCodexRequest(h.server, 'thread/start', {}, 10);

    await expect(pending).rejects.toThrow(/Timeout waiting for thread\/start response \(10ms\)/);
    expect(h.server.pending.size).toBe(0);
    const id = h.parsed()[0]!.id as number;
    expect(() => deliver(h.server, { id, result: { late: true } })).not.toThrow();
  });

  it('rejects instead of throwing synchronously when the stdin write fails', async () => {
    const h = harness({ writeError: new Error('write EPIPE') });
    const pending = sendCodexRequest(h.server, 'turn/start', {});

    await expect(pending).rejects.toThrow(/write EPIPE/);
    expect(h.server.pending.size).toBe(0);
  });

  it('clears the response timeout on every settle path so no timer outlives the request', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const live = new Set<unknown>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).setTimeout = (...args: unknown[]) => {
      const handle = (realSetTimeout as unknown as (...a: unknown[]) => unknown)(...args);
      live.add(handle);
      return handle;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).clearTimeout = (handle: unknown) => {
      live.delete(handle);
      return (realClearTimeout as unknown as (h: unknown) => unknown)(handle);
    };

    try {
      const h = harness();
      const resolved = sendCodexRequest(h.server, 'thread/start', {});
      expect(live.size).toBe(1);
      deliver(h.server, { id: h.parsed()[0]!.id as number, result: {} });
      await resolved;
      expect(live.size).toBe(0);

      const fatalServer = harness();
      const rejected = sendCodexRequest(fatalServer.server, 'turn/start', {});
      markCodexAppServerFatal(fatalServer.server, new Error('exited'));
      await expect(rejected).rejects.toThrow(/exited/);
      expect(live.size).toBe(0);

      const failing = harness({ writeError: new Error('write EPIPE') });
      await expect(sendCodexRequest(failing.server, 'turn/start', {})).rejects.toThrow(/EPIPE/);
      expect(live.size).toBe(0);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });
});

describe('sendCodexResponse', () => {
  it('writes a newline-terminated line echoing the server request id and result', () => {
    const h = harness();
    sendCodexResponse(h.server, 7, { decision: 'accept' });

    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]!.endsWith('\n')).toBe(true);
    expect(h.parsed()[0]).toEqual({ id: 7, result: { decision: 'accept' } });
  });

  it('preserves a null payload rather than dropping the result field', () => {
    const h = harness();
    sendCodexResponse(h.server, 2, { input: null });
    expect(h.parsed()[0]).toEqual({ id: 2, result: { input: null } });
  });

  it('swallows a stdin write failure so an approval handler cannot break dispatch', () => {
    const h = harness({ writeError: new Error('write EPIPE') });
    const captured = captureConsoleError();
    try {
      expect(() => sendCodexResponse(h.server, 9, { decision: 'accept' })).not.toThrow();
    } finally {
      captured.restore();
    }
    expect(captured.messages.join('\n')).toContain('id=9');
  });

  it('answers each auto-approval request on the id it arrived with', () => {
    const h = harness();
    attachCodexAutoApproval(h.server);
    const captured = captureConsoleError();
    try {
      serverRequest(h.server, { id: 11, method: 'item/commandExecution/requestApproval', params: {} });
      serverRequest(h.server, { id: 12, method: 'item/tool/call', params: { tool: 'browser' } });
    } finally {
      captured.restore();
    }

    const [approval, toolCall] = h.parsed();
    expect(approval).toEqual({ id: 11, result: { decision: 'accept' } });
    expect(toolCall!.id).toBe(12);
    expect((toolCall!.result as { success: boolean }).success).toBe(false);
  });

  it('answers with a denial under the review profile', () => {
    const h = harness();
    attachCodexAutoApproval(h.server, 'review');
    const captured = captureConsoleError();
    try {
      serverRequest(h.server, { id: 21, method: 'item/commandExecution/requestApproval', params: {} });
      serverRequest(h.server, { id: 22, method: 'execCommandApproval', params: {} });
      serverRequest(h.server, { id: 23, method: 'item/permissions/requestApproval', params: {} });
    } finally {
      captured.restore();
    }

    const [cmd, exec, perms] = h.parsed();
    expect(cmd).toEqual({ id: 21, result: { decision: 'decline' } });
    expect(exec).toEqual({ id: 22, result: { decision: 'denied' } });
    expect(perms!.result).toEqual({
      permissions: { fileSystem: { read: [], write: [] }, network: { enabled: false } },
      scope: 'session',
    });
  });
});

describe('startCodexTurn', () => {
  it('applies speed to new and resumed threads and resets it on later turns', async () => {
    const previous = process.env.NANOCLAW_CODEX_SERVICE_TIER;
    const h = harness();
    try {
      process.env.NANOCLAW_CODEX_SERVICE_TIER = 'fast';
      const started = startOrResumeCodexThread(h.server, undefined, { model: 'gpt-native', cwd: '/tmp' });
      deliver(h.server, { id: h.parsed()[0]!.id as number, result: { thread: { id: 't-1' } } });
      await started;
      const resumed = startOrResumeCodexThread(h.server, 't-1', { model: 'gpt-native', cwd: '/tmp' });
      deliver(h.server, { id: h.parsed()[1]!.id as number, result: {} });
      await resumed;
      process.env.NANOCLAW_CODEX_SERVICE_TIER = 'default';
      const turn = startCodexTurn(h.server, { threadId: 't-1', inputText: 'hello' });
      deliver(h.server, { id: h.parsed()[2]!.id as number, result: {} });
      await turn;
      expect(h.parsed().map((r) => (r.params as Record<string, unknown>).serviceTier)).toEqual([
        'fast',
        'fast',
        'default',
      ]);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_CODEX_SERVICE_TIER;
      else process.env.NANOCLAW_CODEX_SERVICE_TIER = previous;
    }
  });
  it('sends outputSchema on turn/start only when one is given', async () => {
    const h = harness();
    const schema = { type: 'object', additionalProperties: false, required: [], properties: {} };

    const constrained = startCodexTurn(h.server, { threadId: 't-1', inputText: 'review', outputSchema: schema });
    deliver(h.server, { id: h.parsed()[0]!.id as number, result: {} });
    await constrained;
    const plain = startCodexTurn(h.server, { threadId: 't-1', inputText: 'chat' });
    deliver(h.server, { id: h.parsed()[1]!.id as number, result: {} });
    await plain;

    const [first, second] = h.parsed();
    expect(first!.method).toBe('turn/start');
    expect((first!.params as Record<string, unknown>).outputSchema).toEqual(schema);
    expect(second!.params as Record<string, unknown>).not.toHaveProperty('outputSchema');
  });
});

describe('approval requests under the shared tool guards', () => {
  function answers(
    requests: Array<{ method: string; params: Record<string, unknown> }>,
    profile?: 'normal' | 'review',
  ) {
    const h = harness();
    attachCodexAutoApproval(h.server, profile);
    const captured = captureConsoleError();
    try {
      requests.forEach((r, i) => serverRequest(h.server, { id: i + 1, ...r }));
    } finally {
      captured.restore();
    }
    return h.parsed().map((p) => p.result);
  }

  it('still approves ordinary commands without asking anyone', () => {
    expect(
      answers([
        {
          method: 'item/commandExecution/requestApproval',
          params: { command: "/bin/zsh -lc 'git status'", cwd: '/workspace/agent' },
        },
        { method: 'execCommandApproval', params: { command: ['ls', '-la'], cwd: '/workspace/agent' } },
        { method: 'applyPatchApproval', params: { fileChanges: { 'src/app.ts': {} } } },
      ]),
    ).toEqual([{ decision: 'accept' }, { decision: 'approved' }, { decision: 'approved' }]);
  });

  it('declines a command that reads a credential file or deletes a protected directory', () => {
    expect(
      answers([
        {
          method: 'item/commandExecution/requestApproval',
          params: { command: "/bin/zsh -lc 'cat .env'", cwd: '/workspace/agent' },
        },
        {
          method: 'item/commandExecution/requestApproval',
          params: { command: "/bin/zsh -lc 'rm -rf /workspace'", cwd: '/workspace/agent' },
        },
        {
          method: 'execCommandApproval',
          params: { command: ['cat', '/home/node/.ssh/id_rsa'], cwd: '/workspace/agent' },
        },
      ]),
    ).toEqual([{ decision: 'decline' }, { decision: 'decline' }, { decision: 'denied' }]);
  });

  it('denies a legacy patch approval that writes a credential file', () => {
    expect(
      answers([{ method: 'applyPatchApproval', params: { fileChanges: { 'a.txt': {}, 'deploy/.env': {} } } }]),
    ).toEqual([{ decision: 'denied' }]);
  });

  it('declines the Codex login file for the agent', () => {
    expect(
      answers([
        {
          method: 'item/commandExecution/requestApproval',
          params: { command: "/bin/zsh -lc 'cat /home/node/.codex-auth/auth.json'", cwd: '/workspace/agent' },
        },
      ]),
    ).toEqual([{ decision: 'decline' }]);
  });
});

describe('verifyCodexGuardHook', () => {
  async function verify(hooks: unknown[]): Promise<void> {
    const h = harness();
    const done = verifyCodexGuardHook(h.server, 'guard-cmd', '/workspace/agent');
    expect(h.parsed()[0]).toMatchObject({ method: 'hooks/list', params: { cwds: ['/workspace/agent'] } });
    deliver(h.server, {
      id: h.parsed()[0]!.id as number,
      result: { data: [{ cwd: '/workspace/agent', hooks, warnings: [], errors: [] }] },
    });
    await done;
  }
  const hook = (over: Record<string, unknown>) => ({
    eventName: 'preToolUse',
    command: 'guard-cmd',
    enabled: true,
    trustStatus: 'trusted',
    ...over,
  });

  it('accepts a trusted, enabled guard hook', async () => {
    await expect(verify([hook({})])).resolves.toBeUndefined();
  });

  it.each([
    ['is missing', []],
    ['is untrusted', [hook({ trustStatus: 'untrusted' })]],
    ['was modified after it was trusted', [hook({ trustStatus: 'modified' })]],
    ['is disabled', [hook({ enabled: false })]],
    ['is a different command', [hook({ command: 'other' })]],
  ])('refuses to run unguarded when the hook %s', async (_name, hooks) => {
    await expect(verify(hooks as unknown[])).rejects.toThrow(/unguarded/);
  });
});

describe('verifyCodexMcpInventory', () => {
  async function check(pages: JsonRpcResponse[], configured: string[]): Promise<void> {
    const h = harness();
    const done = verifyCodexMcpInventory(h.server, 'thread-1', configured);
    for (let i = 0; i < pages.length; i += 1) {
      await Promise.resolve();
      const request = h.parsed()[i];
      expect(request).toMatchObject({ method: 'mcpServerStatus/list', params: { threadId: 'thread-1' } });
      deliver(h.server, { ...pages[i]!, id: request!.id as number });
    }
    await done;
  }
  const page = (names: string[], nextCursor: string | null = null): JsonRpcResponse => ({
    id: 0,
    result: { data: names.map((name) => ({ name, tools: {} })), nextCursor },
  });

  it('accepts a thread that mounts only configured servers', async () => {
    await expect(
      check([page(['nanoclaw', 'nowledge-mem'])], ['nanoclaw', 'nowledge-mem', 'unused']),
    ).resolves.toBeUndefined();
  });

  it('refuses the account-apps server, which no launch configures', async () => {
    await expect(check([page(['codex_apps', 'nanoclaw'])], ['nanoclaw'])).rejects.toThrow(
      'Codex mounted MCP servers this launch did not configure: codex_apps',
    );
  });

  it('reads every page before deciding', async () => {
    await expect(check([page(['nanoclaw'], 'next'), page(['codex_apps'])], ['nanoclaw'])).rejects.toThrow(/codex_apps/);
  });

  it('refuses when a review turn, which configures nothing, mounts any server', async () => {
    await expect(check([page(['nanoclaw'])], [])).rejects.toThrow(/nanoclaw/);
  });

  it.each([
    ['Codex answers with an error', { id: 0, error: { code: -32601, message: 'method not found' } }],
    ['the answer has no server list', { id: 0, result: {} }],
    ['a server has no name', { id: 0, result: { data: [{ tools: {} }] } }],
  ])('refuses when %s, since an unchecked thread must not run', async (_name, resp) => {
    await expect(check([resp as JsonRpcResponse], ['nanoclaw'])).rejects.toThrow(/mcpServerStatus\/list/);
  });
});
