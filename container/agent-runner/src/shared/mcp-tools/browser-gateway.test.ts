import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { extractBrowserContent, readBrowserState, readSite, searchSite } from './browser-gateway.js';
import { _resetToolOutputTurnStateForTests, DEFAULT_TOOL_OUTPUT_BUDGET } from './large-output-store.js';
import { resultText } from './test-helpers.js';

const gatewayTools = {
  search_site: searchSite,
  read_site: readSite,
  read_browser_state: readBrowserState,
  extract_browser_content: extractBrowserContent,
};

function handleBrowserGatewayTool(name: keyof typeof gatewayTools, args: unknown) {
  return gatewayTools[name].handler(args);
}

const originalFetch = globalThis.fetch;
let tmpDir: string;

function installFetch(
  handler: (url: string, init?: RequestInit) => unknown,
  init: ResponseInit = { status: 200 },
): void {
  globalThis.fetch = mock(async (url: string | URL, requestInit?: RequestInit) => {
    const body = handler(String(url), requestInit);
    return new Response(JSON.stringify(body), init);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  delete process.env.NANOCLAW_HOST_BROWSER_GATEWAY_URL;
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.NANOCLAW_BROWSER_GATEWAY_BEARER;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-browser-gateway-tool-output-'));
  process.env.NANOCLAW_TOOL_OUTPUT_DIR = tmpDir;
  _resetToolOutputTurnStateForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NANOCLAW_HOST_BROWSER_GATEWAY_URL;
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.NANOCLAW_BROWSER_GATEWAY_BEARER;
  delete process.env.NANOCLAW_TOOL_OUTPUT_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  _resetToolOutputTurnStateForTests();
});

describe('browser gateway MCP tools on a deployment without the capability', () => {
  afterEach(() => {
    delete process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
  });

  test('every tool refuses without calling the host when browser is unavailable', async () => {
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'x_scrape,browser';
    installFetch(() => {
      throw new Error('host must not be called');
    });

    for (const [name, args] of [
      ['search_site', { site: 'arxiv', query: 'agents' }],
      ['read_browser_state', { url: 'https://example.com' }],
    ] as const) {
      const result = await handleBrowserGatewayTool(name, args);
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('Browser invocation is not provided by this deployment');
    }
  });

  test('only the twitter site is refused when x_scrape is unavailable', async () => {
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'x_scrape';
    installFetch(() => ({ ok: true, items: [] }));

    const twitter = await handleBrowserGatewayTool('read_site', { site: 'twitter', command: 'timeline' });
    expect(twitter.isError).toBe(true);
    expect(resultText(twitter)).toContain('X (Twitter) scraping is not provided by this deployment');

    const arxiv = await handleBrowserGatewayTool('search_site', { site: 'arxiv', query: 'agents' });
    expect(arxiv.isError).toBeUndefined();
  });

  test('a host 501 CAPABILITY_UNAVAILABLE is not retried', async () => {
    installFetch(() => ({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE' } }), { status: 501 });

    const result = await handleBrowserGatewayTool('search_site', { site: 'arxiv', query: 'agents' });

    expect(result.isError).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('browser gateway MCP tools', () => {
  test('search_site forwards to derived host endpoint', async () => {
    process.env.ANTHROPIC_BASE_URL = 'http://192.0.2.10:3001/anthropic';
    installFetch((url, init) => {
      expect(url).toBe('http://192.0.2.10:3001/browser-gateway/run');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({
        site: 'twitter',
        command: 'search',
        args: { query: 'agents', limit: 10 },
      });
      return { ok: true, items: [] };
    });

    const result = await handleBrowserGatewayTool('search_site', { site: 'twitter', query: 'agents', limit: 10 });
    expect(resultText(result)).toBe(JSON.stringify({ ok: true, items: [] }));
  });

  test('read_site validates required fields and surfaces host failures', async () => {
    const bad = await handleBrowserGatewayTool('read_site', { site: 'twitter' });
    expect(bad.isError).toBe(true);
    expect(resultText(bad)).toContain('Invalid arguments for read_site: command');

    installFetch(() => ({ ok: false, error: { code: 'COMMAND_NOT_ALLOWED' } }), { status: 403 });
    const denied = await handleBrowserGatewayTool('read_site', { site: 'twitter', command: 'post' });
    expect(denied.isError).toBe(true);
    expect(resultText(denied)).toContain('host browser gateway returned HTTP 403');
  });

  test('read_browser_state requires url and forwards to host as browser/<command>', async () => {
    installFetch((url, init) => {
      expect(url).toBe('http://host.docker.internal:3001/browser-gateway/run');
      expect(JSON.parse(String(init?.body))).toEqual({
        site: 'browser',
        command: 'get-title',
        args: { url: 'https://example.com' },
      });
      return { ok: true, items: [{ title: 'Example Domain' }] };
    });

    const result = await handleBrowserGatewayTool('read_browser_state', {
      url: 'https://example.com',
      command: 'get-title',
    });
    expect(result.isError).toBeUndefined();

    const missing = await handleBrowserGatewayTool('read_browser_state', { command: 'get-title' });
    expect(missing.isError).toBe(true);
    expect(resultText(missing)).toContain('Invalid arguments for read_browser_state: url');
  });

  test('read_browser_state translates legacy aliases (network-shape, extract, get-text)', async () => {
    const captured: string[] = [];
    installFetch((_url, init) => {
      captured.push(JSON.parse(String(init?.body)).command);
      return { ok: true };
    });

    await handleBrowserGatewayTool('read_browser_state', { url: 'https://example.com', command: 'network-shape' });
    await handleBrowserGatewayTool('read_browser_state', { url: 'https://example.com', command: 'extract' });
    await handleBrowserGatewayTool('read_browser_state', { url: 'https://example.com', command: 'get-text' });
    expect(captured).toEqual(['network', 'get-html', 'get-html']);
  });

  test('extract_browser_content forwards as browser/get-html and threads foreground_token', async () => {
    installFetch((_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        site: 'browser',
        command: 'get-html',
        args: { url: 'https://example.com', selector: 'main' },
        foreground_token: 'bggrnt-abc',
      });
      return { ok: true, body: 'main text' };
    });

    const result = await handleBrowserGatewayTool('extract_browser_content', {
      url: 'https://example.com',
      selector: 'main',
      foreground_token: 'bggrnt-abc',
    });
    expect(result.isError).toBeUndefined();
  });

  test('attaches Authorization: Bearer header from NANOCLAW_BROWSER_GATEWAY_BEARER', async () => {
    process.env.NANOCLAW_BROWSER_GATEWAY_BEARER = 'bg-bearer-abc';
    installFetch((_url, init) => {
      const headers = new Headers(init?.headers as HeadersInit);
      expect(headers.get('authorization')).toBe('Bearer bg-bearer-abc');
      expect(headers.get('content-type')).toBe('application/json');
      return { ok: true, items: [] };
    });

    await handleBrowserGatewayTool('search_site', { site: 'twitter', query: 'agents' });
  });

  test('omits Authorization header when NANOCLAW_BROWSER_GATEWAY_BEARER is unset', async () => {
    installFetch((_url, init) => {
      const headers = new Headers(init?.headers as HeadersInit);
      expect(headers.get('authorization')).toBeNull();
      return { ok: true, items: [] };
    });

    await handleBrowserGatewayTool('search_site', { site: 'twitter', query: 'agents' });
  });

  test('NEEDS_FOREGROUND_APPROVAL surfaces approval_token in the agent-visible text', async () => {
    installFetch(
      () => ({
        ok: false,
        error: {
          code: 'NEEDS_FOREGROUND_APPROVAL',
          message: 'foreground required',
          approval_token: 'bggrnt-xyz',
          retryable: true,
        },
      }),
      { status: 409 },
    );

    const result = await handleBrowserGatewayTool('read_site', { site: 'twitter', command: 'timeline' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('NEEDS_FOREGROUND_APPROVAL');
    expect(resultText(result)).toContain('bggrnt-xyz');
  });

  test('persists an oversized host response body and returns a preview + file path instead of the raw body', async () => {
    const hugeBody = 'x'.repeat(DEFAULT_TOOL_OUTPUT_BUDGET.singleResultChars + 10_000);
    installFetch(() => ({ ok: true, body: hugeBody }));

    const result = await handleBrowserGatewayTool('extract_browser_content', { url: 'https://example.com/huge' });
    const text = resultText(result);

    expect(result.isError).toBeUndefined();
    expect(text).toContain('<persisted-tool-output>');
    expect(text).not.toContain(hugeBody);
    expect(text.length).toBeLessThan(hugeBody.length);

    const match = text.match(/Full output saved to: (.+\.txt)/);
    expect(match).not.toBeNull();
    const savedPath = match![1];
    expect(fs.existsSync(savedPath)).toBe(true);
    expect(fs.readFileSync(savedPath, 'utf8')).toContain(hugeBody);
  });

  test('small host response bodies pass through unguarded', async () => {
    installFetch(() => ({ ok: true, items: [{ id: 1 }] }));

    const result = await handleBrowserGatewayTool('search_site', { site: 'twitter', query: 'agents' });
    expect(resultText(result)).toBe(JSON.stringify({ ok: true, items: [{ id: 1 }] }));
  });
});
