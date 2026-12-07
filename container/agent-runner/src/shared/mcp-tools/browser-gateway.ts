import type { CallToolResult } from '@modelcontextprotocol/server';

import { capabilityUnavailableMessage } from '@shared/capabilities.js';
import { isCapabilityAvailable } from '../../core/capabilities.js';
import { deriveHostUrl } from './host-fetch.js';
import { maybeSaveLargeToolOutput } from './large-output-store.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

const DEFAULT_HOST_BROWSER_GATEWAY_URL = 'http://host.docker.internal:3001/browser-gateway';

function gatewayBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_BROWSER_GATEWAY_URL', DEFAULT_HOST_BROWSER_GATEWAY_URL, (url) => {
    url.pathname = '/browser-gateway';
    url.search = '';
    url.hash = '';
  });
}

function gatewayUrl(path: string): string {
  return `${gatewayBaseUrl().replace(/\/+$/, '')}${path}`;
}

interface PostRunBody {
  site: string;
  command: string;
  args?: Record<string, unknown>;
  foreground_token?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const POST_RUN_MAX_ATTEMPTS = 3;

async function postRun(body: PostRunBody): Promise<{ status: number; bodyText: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', connection: 'close' };
  const bearer = process.env.NANOCLAW_BROWSER_GATEWAY_BEARER;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const payload = JSON.stringify(body);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= POST_RUN_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(gatewayUrl('/run'), { method: 'POST', headers, body: payload });
      const text = await res.text();
      const transientBody =
        (res.status >= 500 && res.status !== 501) ||
        /BROWSER_BRIDGE_UNAVAILABLE|socket connection was closed/i.test(text);
      if (attempt < POST_RUN_MAX_ATTEMPTS && transientBody) {
        await delay(attempt * 1000);
        continue;
      }
      return { status: res.status, bodyText: text };
    } catch (e) {
      lastErr = e;
      if (attempt < POST_RUN_MAX_ATTEMPTS) {
        await delay(attempt * 1000);
        continue;
      }
    }
  }
  throw lastErr;
}

function callToolResultFromResponse(res: { status: number; bodyText: string }, toolName: string): CallToolResult {
  if (res.status >= 200 && res.status < 300) {
    return ok(maybeSaveLargeToolOutput({ toolName, content: res.bodyText }));
  }
  return err(`host browser gateway returned HTTP ${res.status} ${res.bodyText}`);
}

function unavailable(site?: string): CallToolResult | null {
  if (!isCapabilityAvailable('browser')) return err(capabilityUnavailableMessage('browser'));
  if (site === 'twitter' && !isCapabilityAvailable('x_scrape')) {
    return err(capabilityUnavailableMessage('x_scrape'));
  }
  return null;
}

async function runGateway(toolName: string, body: PostRunBody, foregroundToken?: string): Promise<CallToolResult> {
  if (foregroundToken) body.foreground_token = foregroundToken;
  try {
    return callToolResultFromResponse(await postRun(body), toolName);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

const FOREGROUND_TOKEN_DESCRIPTION = 'Optional foreground approval token';

export const searchSite = defineTool({
  name: 'search_site',
  description:
    'Run an allowlisted read-only site search through the host OpenCLI/AutoCLI gateway. Can use the user browser login state when policy allows it, but never performs writes or arbitrary browser actions.',
  input: z.object({
    site: z.string().describe('Allowlisted site, e.g. twitter, google-scholar, arxiv, pubmed, openalex, dblp'),
    query: z.string().describe('Search query'),
    limit: z.number().optional().describe('Optional result limit; host policy clamps it'),
    foreground_token: z
      .string()
      .optional()
      .describe('Optional foreground approval token from a prior NEEDS_FOREGROUND_APPROVAL response'),
  }),
  async handler({ site, query, limit, foreground_token }) {
    const refused = unavailable(site);
    if (refused) return refused;
    if (!site) return err('site is required');
    if (!query) return err('query is required');
    return runGateway('search_site', { site, command: 'search', args: { query, limit } }, foreground_token);
  },
});

export const readSite = defineTool({
  name: 'read_site',
  description:
    'Run an allowlisted read-only site command through the host OpenCLI/AutoCLI gateway. Use for X timeline/bookmarks/thread/profile, Google Scholar cite/profile, NotebookLM read commands, and public paper metadata. Write actions, DMs, raw network, cookies, and arbitrary click/fill are blocked by host policy.',
  input: z.object({
    site: z.string().describe('Allowlisted site'),
    command: z.string().describe('Allowlisted command for the site'),
    args: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Command arguments. Host policy validates and clamps values.'),
    foreground_token: z
      .string()
      .optional()
      .describe('Optional foreground approval token from a prior NEEDS_FOREGROUND_APPROVAL response'),
  }),
  async handler({ site, command, args, foreground_token }) {
    const refused = unavailable(site);
    if (refused) return refused;
    if (!site) return err('site is required');
    if (!command) return err('command is required');
    return runGateway('read_site', { site, command, args: args ?? {} }, foreground_token);
  },
});

export const readBrowserState = defineTool({
  name: 'read_browser_state',
  description:
    'Read Level-2 browser state for a single allowlisted http(s) URL: state, get-title, get-url, get-html, or network. Returns redacted shape only — never cookies, headers, storage, or raw network bodies. Default command is "state".',
  input: z.object({
    url: z.string().describe('Target http(s) URL'),
    command: z.string().optional().describe('One of: state, get-title, get-url, get-html, network (default: state)'),
    foreground_token: z.string().optional().describe(FOREGROUND_TOKEN_DESCRIPTION),
  }),
  async handler({ url, command, foreground_token }) {
    const refused = unavailable();
    if (refused) return refused;
    if (!url) return err('url is required');
    const raw = command || 'state';
    const mapped =
      raw === 'network-shape' ? 'network' : raw === 'extract' ? 'get-html' : raw === 'get-text' ? 'get-html' : raw;
    return runGateway('read_browser_state', { site: 'browser', command: mapped, args: { url } }, foreground_token);
  },
});

export const extractBrowserContent = defineTool({
  name: 'extract_browser_content',
  description:
    'Extract bounded, redacted page text from an allowlisted http(s) URL via the host browser gateway. Optional CSS selector narrows the extracted region. Never returns DOM HTML, cookies, headers, or storage values.',
  input: z.object({
    url: z.string().describe('Target http(s) URL'),
    selector: z.string().optional().describe('Optional CSS selector to narrow extraction'),
    foreground_token: z.string().optional().describe(FOREGROUND_TOKEN_DESCRIPTION),
  }),
  async handler({ url, selector, foreground_token }) {
    const refused = unavailable();
    if (refused) return refused;
    if (!url) return err('url is required');
    const inner: Record<string, unknown> = { url };
    if (selector) inner.selector = selector;
    return runGateway(
      'extract_browser_content',
      { site: 'browser', command: 'get-html', args: inner },
      foreground_token,
    );
  },
});

registerModuleTools('browser-gateway', 'browser-gateway', [
  searchSite,
  readSite,
  readBrowserState,
  extractBrowserContent,
]);
