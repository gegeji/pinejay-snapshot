import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { handleWidgetTool, resetWidgetToolStateForTests, widgetToolDef } from './widget.js';

const originalFetch = globalThis.fetch;

function installFetch(handlers: Array<(url: string, init?: RequestInit) => { status: number; body: unknown }>) {
  let call = 0;
  globalThis.fetch = mock(async (url: string | URL, requestInit?: RequestInit) => {
    const handler = handlers[call++] ?? handlers[handlers.length - 1];
    const { status, body } = handler(String(url), requestInit);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  initTestSessionDb();
  resetWidgetToolStateForTests();
  process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
  process.env.NANOCLAW_SESSION_ID = 'sess_test';
  process.env.NANOCLAW_AGENT_GROUP_ID = 'chronicle_agent';
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionDb();
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
});

describe('widgetRenderer handle', () => {
  test('first call (isStreaming=true, fresh tool_use_id) POSTs create', async () => {
    let postedUrl = '';
    let postedBody: any;
    installFetch([
      (url, init) => {
        postedUrl = url;
        postedBody = JSON.parse(String(init?.body));
        return {
          status: 201,
          body: { id: 'widget_abc', url: 'http://host:3200/widget/widget_abc', isStreaming: true, createdAt: 1 },
        };
      },
    ]);
    const r = await handleWidgetTool(
      {
        artifactKind: 'interactive',
        html: '<h1>',
        isStreaming: true,
        title: 'T',
        initialState: { view: 'island' },
        description: 'd',
      },
      { toolUseId: 'tu_1' },
    );
    expect(postedUrl).toBe('http://host:3200/api/widgets');
    expect(postedBody.initialState).toEqual({ view: 'island' });
    expect(postedBody.html).toContain('data-nanoclaw-contract="1"');
    expect(postedBody.html).toContain('data-nanoclaw-kind="interactive"');
    expect(postedBody.html).toContain('data-nanoclaw-style="interactive-control"');
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain('widget_abc');
  });

  test('continuing call (same tool_use_id, isStreaming=true) PATCHes', async () => {
    let patched = '';
    installFetch([
      () => ({
        status: 201,
        body: { id: 'widget_abc', url: 'http://host:3200/widget/widget_abc', isStreaming: true, createdAt: 1 },
      }),
      (url) => {
        patched = url;
        return { status: 200, body: { id: 'widget_abc', isStreaming: true } };
      },
    ]);
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_1' },
    );
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>x</h1>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_1' },
    );
    expect(patched).toBe('http://host:3200/api/widgets/widget_abc');
  });

  test('final draft call PATCHes but does not finalize or emit before screenshot review', async () => {
    let patched = '';
    installFetch([
      () => ({ status: 201, body: { id: 'widget_abc', url: '...', isStreaming: true, createdAt: 1 } }),
      (url) => {
        patched = url;
        return { status: 200, body: { id: 'widget_abc', isStreaming: true, htmlRevision: 2 } };
      },
    ]);
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>', isStreaming: true, title: 'Greeting', description: 'd' },
      { toolUseId: 'tu_1' },
    );
    const r = await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>Hi</h1>', isStreaming: false, title: 'Greeting', description: 'd' },
      { toolUseId: 'tu_1' },
    );
    expect(patched).toBe('http://host:3200/api/widgets/widget_abc');
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain('NOT published');
    const rows = getOutboundDb()
      .prepare("SELECT id, kind, content FROM messages_out WHERE kind = 'widget_attachment'")
      .all() as Array<{ id: string; kind: string; content: string }>;
    expect(rows.length).toBe(0);
  });

  test('completed draft does not leak authoring description into an attachment before review', async () => {
    installFetch([
      () => ({ status: 201, body: { id: 'widget_abc', url: '...', isStreaming: true, createdAt: 1 } }),
      () => ({ status: 200, body: { id: 'widget_abc', isStreaming: true, htmlRevision: 2 } }),
    ]);
    const desc = 'Side-by-side Chinese visualization comparing the original AI Ladder and the new AI Ladder';
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>', isStreaming: true, title: 'T', description: desc },
      { toolUseId: 'tu_1' },
    );
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>Hi</h1>', isStreaming: false, title: 'T', description: desc },
      { toolUseId: 'tu_1' },
    );
    const rows = getOutboundDb()
      .prepare("SELECT content FROM messages_out WHERE kind = 'widget_attachment'")
      .all() as Array<{ content: string }>;
    expect(rows.length).toBe(0);
  });

  test('host POST failure → isError tool result', async () => {
    installFetch([() => ({ status: 500, body: { error: { code: 'INTERNAL', message: 'boom' } } })]);
    const r = await handleWidgetTool(
      { artifactKind: 'interactive', html: '<h1>', isStreaming: false, description: 'd' },
      { toolUseId: 'tu_1' },
    );
    expect(r.isError).toBe(true);
  });

  test('surfaces the host token-repair instruction to the authoring agent', async () => {
    installFetch([
      () => ({
        status: 400,
        body: { error: { code: 'THEME_TOKEN_REQUIRED', message: 'Widget HTML must use theme tokens.' } },
      }),
    ]);
    const r = await handleWidgetTool(
      {
        artifactKind: 'interactive',
        html: '<div style="background:#fff">x</div>',
        isStreaming: false,
        description: 'd',
      },
      { toolUseId: 'tu_1' },
    );
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain('must use theme tokens');
  });

  test('surfaces a visual-contract rejection on a streamed PATCH as a soft prompt, not a tool fault', async () => {
    installFetch([
      () => ({ status: 201, body: { id: 'widget_abc', url: '...', isStreaming: true, createdAt: 1 } }),
      () => ({
        status: 400,
        body: { error: { code: 'VISUAL_CONTRACT_INVALID', message: 'infographic must declare a dominant visual.' } },
      }),
    ]);
    await handleWidgetTool(
      { artifactKind: 'infographic', html: '<div/>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_1' },
    );
    const r = await handleWidgetTool(
      { artifactKind: 'infographic', html: '<div/>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_1' },
    );
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain('dominant visual');
  });

  test('two concurrent tool_use_ids stay isolated', async () => {
    installFetch([
      () => ({ status: 201, body: { id: 'widget_a', url: 'x', isStreaming: true, createdAt: 1 } }),
      () => ({ status: 201, body: { id: 'widget_b', url: 'y', isStreaming: true, createdAt: 2 } }),
      () => ({ status: 200, body: { id: 'widget_a', isStreaming: true } }),
      () => ({ status: 200, body: { id: 'widget_b', isStreaming: true } }),
    ]);
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<a>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_a' },
    );
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<b>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_b' },
    );
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<a><a/>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_a' },
    );
    await handleWidgetTool(
      { artifactKind: 'interactive', html: '<b><b/>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_b' },
    );
  });

  test('streaming cannot change artifact kind after create', async () => {
    installFetch([() => ({ status: 201, body: { id: 'widget_a', url: 'x', isStreaming: true, createdAt: 1 } })]);
    await handleWidgetTool(
      { artifactKind: 'infographic', html: '<div/>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_a' },
    );
    const result = await handleWidgetTool(
      { artifactKind: 'interactive', html: '<div/>', isStreaming: true, description: 'd' },
      { toolUseId: 'tu_a' },
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('cannot change');
  });

  test('schema requires a gallery caption description', () => {
    const required = (widgetToolDef.tool.inputSchema as { required?: string[] }).required ?? [];
    expect(required).toContain('description');
    expect(required).toContain('html');
    expect(required).toContain('isStreaming');
    expect(required).toContain('artifactKind');
  });

  test('tool description requires LaTeX rendering for mathematical notation', () => {
    const description = widgetToolDef.tool.description;
    expect(description).toMatch(/from TeX\s+with MathJax/);
    expect(description).toContain('never approximate math with HTML <sup>/<sub>');
    expect(description).toMatch(/Unicode\s+superscript\/subscript glyphs/);
  });

  test('tool description reserves publication claims for the independent review panel', () => {
    const description = widgetToolDef.tool.description;
    expect(description).toContain('Do not write "self-review"');
    expect(description).toContain('only the host-owned review');
  });

  test('a directed infographic declares the directed style on every chunk', async () => {
    const bodies: any[] = [];
    installFetch([
      (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return { status: 201, body: { id: 'widget_dir', url: 'http://host:3200/widget/widget_dir' } };
      },
      (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return { status: 200, body: { id: 'widget_dir' } };
      },
    ]);
    await handleWidgetTool(
      {
        artifactKind: 'infographic',
        html: '<p>a</p>',
        isStreaming: true,
        description: 'd',
        directionId: 'direction_1',
      },
      { toolUseId: 'tu_dir' },
    );
    await handleWidgetTool(
      { artifactKind: 'infographic', html: '<p>ab</p>', isStreaming: false, description: 'd' },
      { toolUseId: 'tu_dir' },
    );
    expect(bodies[0].directionId).toBe('direction_1');
    expect(bodies[0].html).toContain('data-nanoclaw-style="directed"');
    expect(bodies[1].html).toContain('data-nanoclaw-style="directed"');
  });

  test('a new infographic without a directionId is still sent directed, so the Host names the missing direction', async () => {
    const bodies: any[] = [];
    installFetch([
      (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return {
          status: 400,
          body: { error: { code: 'DIRECTION_REQUIRED', message: 'a new infographic widget needs a visual direction' } },
        };
      },
    ]);
    const result = await handleWidgetTool(
      { artifactKind: 'infographic', html: '<p>a</p>', isStreaming: false, description: 'd' },
      { toolUseId: 'tu_nodir' },
    );
    expect(bodies[0].directionId).toBeUndefined();
    expect(bodies[0].html).toContain('data-nanoclaw-style="directed"');
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('needs a visual direction');
  });
});
