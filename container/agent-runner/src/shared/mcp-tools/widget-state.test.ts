import { describe, test, expect, afterEach } from 'bun:test';
import { handleGetWidgetState, handleUpdateWidgetState, updateWidgetStateTool } from './widget-state.js';
import { asFetch, resultText } from './test-helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
});

const ID = 'widget_' + '0'.repeat(32);

describe('widget-state MCP tools — input validation', () => {
  test('get rejects a bad widget id', async () => {
    const r = await handleGetWidgetState({ widgetId: 'nope' });
    expect(r.isError).toBe(true);
  });
  test('update rejects a bad widget id', async () => {
    const r = await handleUpdateWidgetState({ widgetId: 'nope', state: {} });
    expect(r.isError).toBe(true);
  });
  test('update rejects missing state', async () => {
    const r = await updateWidgetStateTool.handler({ widgetId: ID });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain('Invalid arguments for update_widget_state: state');
  });
});

describe('widget-state MCP tools — host calls', () => {
  test('get returns the host {state,version} payload', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
    let seen: { url: string; method: string } | null = null;
    globalThis.fetch = (async (url: any, init: any) => {
      seen = { url: String(url), method: init?.method ?? 'GET' };
      return new Response(JSON.stringify({ state: { xRange: 12 }, version: 3 }), { status: 200 });
    }) as typeof fetch;
    const r = await handleGetWidgetState({ widgetId: ID });
    expect(r.isError).toBeUndefined();
    expect(resultText(r)).toContain('"xRange":12');
    expect(seen!.url).toBe(`http://host:3200/api/widgets/${ID}/state`);
    expect(seen!.method).toBe('GET');
  });

  test('update PUTs {state} and reports the new version', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
    let body: any = null;
    let method = '';
    globalThis.fetch = (async (_url: any, init: any) => {
      method = init?.method;
      body = JSON.parse(init?.body ?? '{}');
      return new Response(JSON.stringify({ version: 8 }), { status: 200 });
    }) as typeof fetch;
    const r = await handleUpdateWidgetState({ widgetId: ID, state: { xRange: 30 } });
    expect(r.isError).toBeUndefined();
    expect(method).toBe('PUT');
    expect(body).toEqual({ state: { xRange: 30 } });
    expect(resultText(r)).toContain('version 8');
  });

  test('update surfaces a 404 as an error', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
    globalThis.fetch = asFetch(async () => new Response('', { status: 404 }));
    const r = await handleUpdateWidgetState({ widgetId: ID, state: {} });
    expect(r.isError).toBe(true);
  });
});
