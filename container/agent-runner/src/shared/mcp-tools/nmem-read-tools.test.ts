import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { dispatchToolCall } from './server.js';
import { capabilityFromEnv, nmemToolsForCapability } from './nmem-read-tools.js';

describe('nMem read tools', () => {
  afterEach(() => {
    delete process.env.NANOCLAW_NMEM_CAPABILITY;
  });

  it('rejects an inherited Object.prototype key as a capability', () => {
    process.env.NANOCLAW_NMEM_CAPABILITY = 'toString';
    expect(capabilityFromEnv()).toBeNull();
    process.env.NANOCLAW_NMEM_CAPABILITY = 'constructor';
    expect(capabilityFromEnv()).toBeNull();
    process.env.NANOCLAW_NMEM_CAPABILITY = 'curate';
    expect(capabilityFromEnv()).toBe('curate');
  });

  it('gives every tier the same two read tools and no governance tools', () => {
    for (const capability of ['observe', 'contribute', 'curate', 'admin'] as const) {
      expect(nmemToolsForCapability(capability).map((definition) => definition.tool.name)).toEqual([
        'nmem_feed_query',
        'nmem_evolves_query',
      ]);
    }
  });

  it('answers a retired governance tool as not enabled instead of unknown', async () => {
    for (const name of ['nmem_cleanup_plan', 'submit_memory_audit_result', 'publish_memory_audit_case']) {
      const result = await dispatchToolCall(name, {});
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text', text: `Tool is not enabled for this agent: ${name}` });
    }
  });
});

describe('nMem read-tool request construction', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.NMEM_API_KEY = 'test-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.NMEM_API_URL;
    delete process.env.NMEM_API_KEY;
  });

  it('preserves a path prefix on NMEM_API_URL instead of discarding it', async () => {
    process.env.NMEM_API_URL = 'https://nmem.internal/api';
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = nmemToolsForCapability('observe').find((definition) => definition.tool.name === 'nmem_feed_query')!;
    await tool.handler({ limit: 5 });

    expect(requestedUrl.startsWith('https://nmem.internal/api/agent/feed/events')).toBe(true);
  });

  it('keeps the default origin-only NMEM_API_URL working unchanged', async () => {
    process.env.NMEM_API_URL = 'http://127.0.0.1:14242';
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = nmemToolsForCapability('observe').find((definition) => definition.tool.name === 'nmem_evolves_query')!;
    await tool.handler({ relation_type: 'supersedes' });

    expect(requestedUrl).toBe('http://127.0.0.1:14242/agent/evolves?relation_type=supersedes');
  });

  it('clamps nmem_evolves_query limit above 200 down to 200 instead of forwarding it verbatim', async () => {
    process.env.NMEM_API_URL = 'http://127.0.0.1:14242';
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = nmemToolsForCapability('observe').find((definition) => definition.tool.name === 'nmem_evolves_query')!;
    await tool.handler({ limit: 2000 });

    expect(new URL(requestedUrl).searchParams.get('limit')).toBe('200');
  });

  it('clamps nmem_evolves_query limit below 1 up to 1 instead of forwarding it verbatim', async () => {
    process.env.NMEM_API_URL = 'http://127.0.0.1:14242';
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = nmemToolsForCapability('observe').find((definition) => definition.tool.name === 'nmem_evolves_query')!;
    await tool.handler({ limit: 0 });

    expect(new URL(requestedUrl).searchParams.get('limit')).toBe('1');
  });

  it('passes an in-range nmem_evolves_query limit through unchanged', async () => {
    process.env.NMEM_API_URL = 'http://127.0.0.1:14242';
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = nmemToolsForCapability('observe').find((definition) => definition.tool.name === 'nmem_evolves_query')!;
    await tool.handler({ limit: 50 });

    expect(new URL(requestedUrl).searchParams.get('limit')).toBe('50');
  });

  it('forwards only the keys the tool schema declares, not arbitrary agent-supplied args', async () => {
    process.env.NMEM_API_URL = 'http://127.0.0.1:14242';
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = nmemToolsForCapability('observe').find((definition) => definition.tool.name === 'nmem_feed_query')!;
    await tool.handler({ limit: 1, apply: 'true', dry_run: 'false', space: '*' });

    const requestedParams = new URL(requestedUrl).searchParams;
    expect(requestedParams.get('limit')).toBe('1');
    expect(requestedParams.has('apply')).toBe(false);
    expect(requestedParams.has('dry_run')).toBe(false);
    expect(requestedParams.has('space')).toBe(false);
  });
});
