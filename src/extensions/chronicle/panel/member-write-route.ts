import type { BoardRoute } from '../../../shared/contracts/host-service.js';

export interface MemberWriteDeps {
  request: (
    request: { groupIds?: number[]; excludeGroupIds?: number[]; dryRun?: boolean },
    operationId: string,
  ) => { groups: Array<{ id: number; name: string }>; batches: number; queued: number };
}

const MAX_IDS = 1000;
const REVIEW_PATH = '/api/chronicle/member-actions/review';

function idList(raw: unknown): number[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_IDS) return null;
  return raw.every((id) => Number.isSafeInteger(id) && id > 0) ? (raw as number[]) : null;
}

export function chronicleMemberWriteRoute(deps: MemberWriteDeps): BoardRoute {
  return {
    name: 'chronicle-member-actions',
    pathPrefix: '/api/chronicle/member-actions',
    endpoints: [
      {
        method: 'POST',
        path: REVIEW_PATH,
        access: 'write',
        purpose: 'Queue a membership review of groups.',
        request: 'opId, groupIds, excludeGroupIds, dryRun',
        response: '{ok, dry_run, groups, batches, queued}',
      },
    ],
    async handle(method, pathname, req, res, context) {
      if (pathname !== REVIEW_PATH) return false;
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
      const operationId = body.opId;
      const groupIds = idList(body.groupIds);
      const excludeGroupIds = idList(body.excludeGroupIds);
      if (
        typeof operationId !== 'string' ||
        !/^[a-zA-Z0-9-]{8,80}$/.test(operationId) ||
        groupIds === null ||
        excludeGroupIds === null ||
        (body.dryRun !== undefined && typeof body.dryRun !== 'boolean')
      ) {
        send(400, {
          error: 'opId required; groupIds and excludeGroupIds must be lists of ids; dryRun must be boolean',
        });
        return true;
      }
      const dryRun = body.dryRun === true;
      const audit = (status: 'requested' | 'succeeded' | 'failed', metadata: Record<string, unknown>) =>
        context.recordAudit({
          actorKind: 'user',
          actorId: context.actorId,
          action: 'chronicle_member_review',
          status,
          operationId,
          targetKind: 'entity',
          targetId: 'group',
          summary: `Chronicle collective member review${dryRun ? ' (dry run)' : ''}`,
          redactionLevel: 'sensitive',
          metadata,
        });
      audit('requested', { dryRun });
      try {
        const result = deps.request({ groupIds, excludeGroupIds, dryRun }, operationId);
        audit('succeeded', { dryRun, groups: result.groups.length, queued: result.queued });
        send(200, { ok: true, dry_run: dryRun, groups: result.groups, batches: result.batches, queued: result.queued });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        audit('failed', { dryRun, error });
        send(500, { ok: false, error });
      }
      return true;
    },
  };
}
