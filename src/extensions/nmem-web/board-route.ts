import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { readBoardJsonBody, sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { NmemWebClient } from './client.js';
import { NmemPolicyWriteRouter } from './policy.js';
import { handleNmemReadRoute } from './read-routes.js';

export function createNmemWebBoardRoute(
  settings: HostExtensionSettings,
  policyWriteRouter: NmemPolicyWriteRouter = new NmemPolicyWriteRouter(),
): BoardRoute {
  return {
    name: 'nmem web',
    pathPrefix: '/api/nmem/',
    endpoints: [
      {
        method: 'GET',
        path: '/api/nmem/status',
        access: 'read',
        purpose: 'Whether the memory service answers.',
      },
      {
        method: 'GET',
        path: '/api/nmem/spaces',
        access: 'read',
        purpose: 'Memory spaces.',
      },
      {
        method: 'GET',
        path: '/api/nmem/memories',
        access: 'read',
        purpose: 'Memories, paged and filtered.',
        request: 'limit, cursor, state, importanceMin, spaceId, unitType',
        response: 'NmemWebResponse<NmemMemoryView[]> (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'POST',
        path: '/api/nmem/memories/search',
        access: 'read',
        purpose: 'Search memories.',
        request: 'query, limit, mode (fast or deep), spaceId, unitType, filterLabels',
        response: 'NmemWebResponse<NmemMemoryView[]> (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/nmem/memories/:id',
        access: 'read',
        purpose: 'One memory.',
        request: 'spaceId, state',
        response: 'NmemMemoryView (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/nmem/memories/:id/evolves',
        access: 'read',
        purpose: 'How a memory evolved.',
        response: 'NmemEvolvesView (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/nmem/threads/:id',
        access: 'read',
        purpose: 'One conversation thread a memory came from.',
        request: 'limit',
        response: 'NmemThreadView (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/nmem/policy',
        access: 'read',
        purpose: 'Memory scope policy of the agent groups.',
        response: 'NmemPolicyView (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'POST',
        path: '/api/nmem/policy/scopes/update',
        access: 'write',
        purpose: 'Set the memory scope of an agent group.',
        request: 'opId and the scope',
        response: 'NmemPolicyView (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'POST',
        path: '/api/nmem/policy/scopes/unset',
        access: 'write',
        purpose: 'Clear the memory scope of an agent group.',
        request: 'opId and the scope',
        response: 'NmemPolicyView (shared/contracts/shared/nmem-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/nmem/audits',
        access: 'read',
        purpose: 'Retired memory audits; answers 410.',
      },
      {
        method: 'GET',
        path: '/api/nmem/audits/*',
        access: 'read',
        purpose: 'Retired memory audits; answers 410.',
      },
      {
        method: 'POST',
        path: '/api/nmem/audits/*',
        access: 'write',
        purpose: 'Retired memory audits; answers 410.',
      },
    ],
    async handle(method, pathname, req, res, context) {
      let body: Record<string, unknown> = {};
      if (method === 'POST') {
        try {
          const parsed = await readBoardJsonBody(req);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          sendBoardJson(res, 400, { error: 'invalid JSON body' });
          return true;
        }
      }
      try {
        const policyWrite = await policyWriteRouter.handle({ method, pathname, body, actorId: context.actorId });
        if (policyWrite) {
          sendBoardJson(res, policyWrite.status, policyWrite.body);
          return true;
        }
        const searchParams = new URL(req.url ?? pathname, 'http://board').searchParams;
        const readResult = await handleNmemReadRoute(
          { method, pathname, searchParams, body },
          new NmemWebClient({ settings }),
        );
        if (!readResult) return false;
        sendBoardJson(res, readResult.status, readResult.body);
      } catch (err) {
        sendBoardJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    },
  };
}
