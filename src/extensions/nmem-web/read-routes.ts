import { log } from '../../shared/log.js';
import { productFailure } from '../../shared/i18n/product-errors.js';
import type { NmemWebClient } from './client.js';
import { queryNmemPolicyView } from './policy.js';

export interface NmemReadRouteResult {
  status: number;
  body: unknown;
}

export interface NmemReadRouteInput {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  body?: Record<string, unknown>;
}

function int(value: string | null, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function number(value: string | null): number | null {
  const parsed = Number(value);
  return value !== null && Number.isFinite(parsed) ? parsed : null;
}

export async function handleNmemReadRoute(
  input: NmemReadRouteInput,
  client: NmemWebClient,
): Promise<NmemReadRouteResult | null> {
  const { method, pathname, searchParams } = input;
  if (pathname === '/api/nmem/status' && method === 'GET') return { status: 200, body: await client.status() };
  if (pathname === '/api/nmem/spaces' && method === 'GET') return { status: 200, body: await client.spaces() };
  if (pathname === '/api/nmem/memories' && method === 'GET') {
    return {
      status: 200,
      body: await client.listMemories({
        limit: int(searchParams.get('limit'), 50),
        cursor: searchParams.get('cursor'),
        state: searchParams.get('state'),
        importanceMin: number(searchParams.get('importanceMin')),
        spaceId: searchParams.get('spaceId'),
        unitType: searchParams.get('unitType'),
      }),
    };
  }
  if (pathname === '/api/nmem/memories/search' && method === 'POST') {
    const body = input.body ?? {};
    return {
      status: 200,
      body: await client.searchMemories({
        query: typeof body.query === 'string' ? body.query : '',
        limit: typeof body.limit === 'number' ? body.limit : 20,
        mode: body.mode === 'fast' || body.mode === 'deep' ? body.mode : 'deep',
        spaceId: typeof body.spaceId === 'string' ? body.spaceId : null,
        unitType: typeof body.unitType === 'string' ? body.unitType : null,
        filterLabels: Array.isArray(body.filterLabels)
          ? body.filterLabels.filter((item): item is string => typeof item === 'string')
          : undefined,
      }),
    };
  }
  if (pathname === '/api/nmem/audits' || pathname.startsWith('/api/nmem/audits/')) {
    return { status: 410, body: { error: 'nmem_audits_retired' } };
  }
  if (pathname === '/api/nmem/policy' && method === 'GET') {
    try {
      return { status: 200, body: queryNmemPolicyView() };
    } catch (error) {
      log.warn('Unable to read nMem policy', { err: error });
      const failure = productFailure('nmem_policy_read_failed', {});
      return {
        status: 500,
        body: {
          error: error instanceof Error ? error.message : String(error),
          errorCode: failure.code,
          errorMessage: failure.message,
        },
      };
    }
  }

  const evolvesMatch = /^\/api\/nmem\/memories\/([^/]+)\/evolves$/.exec(pathname);
  if (evolvesMatch && method === 'GET') {
    return { status: 200, body: await client.evolves(decodeURIComponent(evolvesMatch[1])) };
  }
  const memoryMatch = /^\/api\/nmem\/memories\/([^/]+)$/.exec(pathname);
  if (memoryMatch && method === 'GET') {
    return {
      status: 200,
      body: await client.memory(
        decodeURIComponent(memoryMatch[1]),
        searchParams.get('spaceId'),
        searchParams.get('state'),
      ),
    };
  }
  const threadMatch = /^\/api\/nmem\/threads\/([^/]+)$/.exec(pathname);
  if (threadMatch && method === 'GET') {
    return {
      status: 200,
      body: await client.thread(decodeURIComponent(threadMatch[1]), int(searchParams.get('limit'), 20)),
    };
  }
  return null;
}
