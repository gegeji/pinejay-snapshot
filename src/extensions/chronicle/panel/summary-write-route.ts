import type { BoardRoute } from '../../../shared/contracts/host-service.js';

export interface SummaryWriteDeps {
  request: (
    entityId: number,
    operationId: string,
    actor: string,
  ) => Promise<{ requestedAt: string; queued: boolean } | { error: string; notFound?: boolean }>;
}

export function chronicleSummaryWriteRoute(deps: SummaryWriteDeps): BoardRoute {
  return {
    name: 'chronicle-summary-actions',
    pathPrefix: '/api/chronicle/summary-actions',
    endpoints: [
      {
        method: 'POST',
        path: '/api/chronicle/summary-actions/regenerate',
        access: 'write',
        purpose: 'Ask for a new summary of an entity.',
        request: 'entityId, opId',
        response: '{ok, requested_at, queued}',
      },
    ],
    async handle(method, pathname, req, res, context) {
      if (pathname !== '/api/chronicle/summary-actions/regenerate') return false;
      const send = (status: number, body: Record<string, unknown>) => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (method !== 'POST') {
        send(405, { error: 'POST required' });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        let raw = '';
        let size = 0;
        for await (const chunk of req) {
          size += Buffer.byteLength(chunk);
          if (size > 65_536) throw new Error('too large');
          raw += chunk;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
        body = parsed as Record<string, unknown>;
      } catch {
        send(400, { error: 'invalid JSON body' });
        return true;
      }
      const entityId = Number(body.entityId);
      const operationId = body.opId;
      if (
        !Number.isSafeInteger(entityId) ||
        entityId <= 0 ||
        typeof operationId !== 'string' ||
        !/^[a-zA-Z0-9-]{8,80}$/.test(operationId)
      ) {
        send(400, { error: 'entityId and opId required' });
        return true;
      }
      const audit = (status: 'requested' | 'succeeded' | 'failed', error?: string) =>
        context.recordAudit({
          actorKind: 'user',
          actorId: context.actorId,
          action: 'chronicle_summary_regenerate',
          status,
          operationId,
          targetKind: 'entity',
          targetId: String(entityId),
          summary: `Chronicle entity summary regenerate #${entityId}`,
          redactionLevel: 'sensitive',
          metadata: { error: error ?? null },
        });
      audit('requested');
      try {
        const result = await deps.request(entityId, operationId, context.actorId);
        if ('error' in result) {
          audit('failed', result.error);
          send(result.notFound ? 404 : 500, { ok: false, error: result.error });
          return true;
        }
        audit('succeeded');
        send(200, { ok: true, requested_at: result.requestedAt, queued: result.queued });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        audit('failed', error);
        send(500, { ok: false, error });
      }
      return true;
    },
  };
}
