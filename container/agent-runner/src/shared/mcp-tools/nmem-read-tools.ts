import { z } from 'zod';

import { registerModuleTools } from './server.js';
import { defineTool, err, ok, type McpToolDefinition } from './types.js';

type Capability = 'observe' | 'contribute' | 'curate' | 'admin';

const RANK: Record<Capability, number> = { observe: 0, contribute: 1, curate: 2, admin: 3 };

const RETIRED_TOOL_NAMES = ['nmem_cleanup_plan', 'submit_memory_audit_result', 'publish_memory_audit_case'] as const;

export function capabilityFromEnv(): Capability | null {
  const value = process.env.NANOCLAW_NMEM_CAPABILITY as Capability | undefined;
  return value && Object.prototype.hasOwnProperty.call(RANK, value) ? value : null;
}

function hasCapability(actual: Capability | null, required: Capability): boolean {
  return actual !== null && RANK[actual] >= RANK[required];
}

function clampNmemEvolvesLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Math.min(200, Math.max(1, Math.round(value)));
}

async function fetchNmem(
  path: string,
  args: Record<string, string | number | undefined>,
  timeoutMs = 15_000,
): Promise<ReturnType<typeof ok>> {
  const baseUrl = process.env.NMEM_API_URL;
  const apiKey = process.env.NMEM_API_KEY;
  if (!baseUrl || !apiKey) return err('NMEM_API_URL or NMEM_API_KEY is not configured');
  // `path` is always root-absolute ('/agent/...'), so joining via
  // `new URL(path, base)` discards any path prefix on NMEM_API_URL (WHATWG
  // URL resolution replaces the whole base path for a leading-slash
  // reference). Concatenate directly so a path-prefixed deployment (e.g.
  // NMEM_API_URL=https://nmem.internal/api) still reaches the right route,
  // matching how src/extensions/nmem/nmem-export.ts and src/extensions/nmem/nmem-mcp.ts already concatenate.
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${path}`);
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, 'X-NMEM-API-Key': apiKey },
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) return err(`nMem ${response.status}: ${body.slice(0, 1000)}`);
    return ok(body);
  } catch (error) {
    return err(`nMem request failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

const nmemFeedQuery = defineTool({
  name: 'nmem_feed_query',
  description: 'Inspect nMem Feed lifecycle/conflict events. It is a signal, not evidence by itself.',
  input: z.object({ limit: z.number().optional(), status: z.string().optional(), event_type: z.string().optional() }),
  handler: async (args) => fetchNmem('/agent/feed/events', args),
});

const nmemEvolvesQuery = defineTool({
  name: 'nmem_evolves_query',
  description: 'Inspect EVOLVES relationships to trace which memories update, contradict, or supersede others.',
  input: z.object({
    limit: z.number().optional().describe('Clamped to [1, 200]; nMem rejects anything outside that range.'),
    relation_type: z.string().optional(),
  }),
  handler: async (args) => {
    const clampedLimit = clampNmemEvolvesLimit(args.limit);
    return fetchNmem('/agent/evolves', clampedLimit === undefined ? args : { ...args, limit: clampedLimit });
  },
});

export function nmemToolsForCapability(capability: Capability): McpToolDefinition[] {
  return hasCapability(capability, 'observe') ? [nmemFeedQuery, nmemEvolvesQuery] : [];
}

const configuredCapability = capabilityFromEnv();
registerModuleTools(
  'nmem-read-tools',
  'nmem',
  configuredCapability ? nmemToolsForCapability(configuredCapability) : [],
  [nmemFeedQuery.tool.name, nmemEvolvesQuery.tool.name, ...RETIRED_TOOL_NAMES],
);
