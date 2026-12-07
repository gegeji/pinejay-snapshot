import type { BoardRoute, BoardRouteContext } from '../../../shared/contracts/host-service.js';
import type { ChronicleApplyInput, ChronicleApplyResult } from '../chronicle-writer.js';

export interface CheckWriteDeps {
  apply: (input: ChronicleApplyInput) => Promise<ChronicleApplyResult>;
  assistant?: {
    say: (id: number, text: string, typed?: string) => Promise<unknown>;
    end: (id: number) => Promise<void>;
  };
  recheck: (fragmentIds: number[]) => number;
}
interface Result {
  status: number;
  body: Record<string, unknown>;
}

export function chronicleCheckWriteRoute(deps: CheckWriteDeps): BoardRoute {
  const inFlight = new Map<string, { signature: string; result?: Promise<Result> }>();
  return {
    name: 'chronicle-check-actions',
    pathPrefix: '/api/chronicle/check-actions',
    endpoints: [
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/issues/:id/choose',
        access: 'write',
        purpose:
          'Answer a check request on the view the page shows (check_view; source generated or template). The Host turns the choice into a change plan, dry-runs it and returns a preview to confirm with apply-draft. A written answer, another reading or a pick without a target goes to the check assistant of the request instead (state assistant), which hands in a new view. The panel never sends a plan.',
        request:
          'opId (8-80 letters, digits, dashes), revision (64 hex = answer_revision), choice: {kind:"option", source, option} | {kind:"rows", source, block, picks:{<statementId>: <profileId> | "newN" | "unknown" | "retract"}} | {kind:"pick", source, block, picks:[{id} | {new:{name,type}}]} | {kind:"merge", source:"template", keep, picks:{<attribute or name>: <profileId>}} | {kind:"rewrite", text, about?: the follow-up question it answers}',
        response:
          '{ok, id, answerId, state} | {ok, id, state:"assistant"}; 503 when the check assistant is unavailable',
      },
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/issues/:id/apply-draft',
        access: 'write',
        purpose:
          'Write the changes of an answer the user has looked at. A request settled this way ends its check assistant: the conversation is kept with the request and the session closes.',
        request: 'opId (8-80 letters, digits, dashes), answerId',
        response: '{ok, id, answerId, state}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/issues/:id/undo-answer',
        access: 'write',
        purpose:
          'Undo everything the latest answer on a check request wrote and open the request again; undoing a system correction leaves the request closed instead. Refused when a row it wrote has changed since. With answerId, drop that unwritten draft instead.',
        request: 'opId (8-80 letters, digits, dashes), answerId (optional: a draft to drop)',
        response: '{ok, id, answerId, state}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/issues/:id/reopen',
        access: 'write',
        purpose:
          'Ask a check request again after the user undid its system correction; the undo itself leaves the request closed. Refused for any other request.',
        request: 'opId (8-80 letters, digits, dashes)',
        response: '{ok, id, state}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/issues/:id/side-finding',
        access: 'write',
        purpose:
          'Settle a side finding of the generated view: open a separate check request for it, or set it aside. Never part of the answer.',
        request:
          'opId (8-80 letters, digits, dashes), index (side finding of the view, from 0), action (open or ignore)',
        response: '{ok, id, index, action, requestId}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/categories',
        access: 'write',
        purpose:
          'Settle a custom category the generated views gave: promote makes it a category of its own in the list, merge files its requests under a fixed category. Later views follow the rule.',
        request:
          'opId (8-80 letters, digits, dashes), label (the custom category), action (promote or merge), category (a fixed category, with merge)',
        response: '{ok, label, action, category, views, changed}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/check-actions/recheck',
        access: 'write',
        purpose: 'Screen these fragments first in the system check.',
        request: 'opId (8-80 letters, digits, dashes), fragmentIds (1-20 ids)',
        response: '{ok, queued}',
      },
    ],
    async handle(method, pathname, req, res, context) {
      const categories = pathname === '/api/chronicle/check-actions/categories';
      const recheck = pathname === '/api/chronicle/check-actions/recheck';
      const answerMatch =
        /^\/api\/chronicle\/check-actions\/issues\/(\d+)\/(choose|apply-draft|undo-answer|reopen|side-finding)$/.exec(
          pathname,
        );
      if (!recheck && !answerMatch && !categories) return false;
      const send = (r: Result) => {
        res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(r.body));
      };
      if (method !== 'POST') {
        send({ status: 405, body: { error: 'POST required' } });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        let raw = '';
        let size = 0;
        for await (const chunk of req) {
          size += Buffer.byteLength(chunk);
          if (size > 1_048_576) throw new Error('too large');
          raw += chunk;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
        body = parsed as Record<string, unknown>;
      } catch {
        send({ status: 400, body: { error: 'invalid JSON body' } });
        return true;
      }
      const operationId = body.opId;
      if (typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(operationId)) {
        send({ status: 400, body: { error: 'opId required' } });
        return true;
      }
      if (answerMatch || categories) {
        const id = answerMatch ? Number(answerMatch[1]) : 0;
        const action = answerMatch ? (answerMatch[2] as AnswerAction) : 'category';
        const key = `${context.actorId}:${operationId}`;
        const signature = JSON.stringify([
          pathname,
          body.revision,
          body.choice,
          body.answerId,
          body.index,
          body.action,
          body.label,
          body.category,
        ]);
        const prior = inFlight.get(key);
        if (prior && prior.signature !== signature) {
          send({ status: 409, body: { error: 'operation_id_reused' } });
          return true;
        }
        let pending = prior?.result;
        if (!pending) {
          if (inFlight.size >= 1000) inFlight.delete(inFlight.keys().next().value!);
          pending = executeAnswer(deps, context, action, id, operationId, body);
          inFlight.set(key, { signature, result: pending });
        }
        const result = await pending;
        const entry = inFlight.get(key);
        if (result.status >= 400 && entry?.result === pending) inFlight.delete(key);
        send(result);
        return true;
      }
      const ids = Array.isArray(body.fragmentIds) ? body.fragmentIds.map(Number) : [];
      if (ids.length === 0 || ids.length > 20 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        send({ status: 400, body: { error: 'fragmentIds (1-20 ids) required' } });
        return true;
      }
      context.recordAudit({
        actorKind: 'user',
        actorId: context.actorId,
        action: 'chronicle_check_recheck',
        status: 'succeeded',
        operationId,
        targetKind: 'fragment',
        targetId: ids.join(','),
        summary: `Chronicle system check asked to screen ${ids.length} fragments first`,
        redactionLevel: 'sensitive',
        metadata: {},
      });
      send({ status: 200, body: { ok: true, queued: deps.recheck(ids) } });
      return true;
    },
  };
}

function refusalStatus(result: { code?: string; error: string }): number {
  return result.code === 'CHRONICLE_NOT_FOUND' || / not found/.test(result.error)
    ? 404
    : result.error.startsWith('CHECK_')
      ? 409
      : result.code === 'CHRONICLE_INVALID_INPUT'
        ? 400
        : 500;
}

type AnswerAction = 'choose' | 'apply-draft' | 'undo-answer' | 'reopen' | 'side-finding' | 'category';

async function executeAnswer(
  deps: CheckWriteDeps,
  context: BoardRouteContext,
  action: AnswerAction,
  id: number,
  operationId: string,
  body: Record<string, unknown>,
): Promise<Result> {
  const audit = (status: 'requested' | 'succeeded' | 'failed', error?: string) =>
    context.recordAudit({
      actorKind: 'user',
      actorId: context.actorId,
      action: `chronicle_check_${action.replace('-', '_')}`,
      status,
      operationId,
      targetKind: action === 'category' ? 'check_category' : 'clarification_request',
      targetId: action === 'category' ? String(body.label ?? '') : String(id),
      summary:
        action === 'category' ? `Chronicle check category ${String(body.action)}` : `Chronicle check ${action} #${id}`,
      redactionLevel: 'sensitive',
      metadata: { error: error ?? null },
    });
  let argv: string[];
  let op: string;
  if (action === 'choose') {
    const choice = body.choice;
    if (
      typeof body.revision !== 'string' ||
      !/^[0-9a-f]{64}$/.test(body.revision) ||
      !choice ||
      typeof choice !== 'object' ||
      Array.isArray(choice)
    )
      return { status: 400, body: { error: 'revision and choice required' } };
    op = 'answer-check-issue';
    argv = [String(id), body.revision, JSON.stringify(choice), operationId];
  } else if (action === 'apply-draft') {
    const answerId = Number(body.answerId);
    if (!Number.isSafeInteger(answerId) || answerId <= 0) return { status: 400, body: { error: 'answerId required' } };
    op = 'apply-check-answer-draft';
    argv = [String(id), String(answerId)];
  } else if (action === 'reopen') {
    op = 'reopen-check-issue';
    argv = [String(id)];
  } else if (action === 'side-finding') {
    const index = Number(body.index);
    if (!Number.isSafeInteger(index) || index < 0 || (body.action !== 'open' && body.action !== 'ignore'))
      return { status: 400, body: { error: 'index and action (open or ignore) required' } };
    op = 'settle-check-side-finding';
    argv = [String(id), String(index), body.action];
  } else if (action === 'category') {
    if (
      typeof body.label !== 'string' ||
      !body.label.trim() ||
      body.label.length > 20 ||
      (body.action !== 'promote' && body.action !== 'merge') ||
      (body.action === 'merge' && typeof body.category !== 'string')
    )
      return { status: 400, body: { error: 'label, action (promote or merge) and, to merge, category required' } };
    op = 'settle-check-category';
    argv = [body.label.trim(), body.action, body.action === 'merge' ? String(body.category) : ''];
  } else {
    const answerId = body.answerId === undefined ? null : Number(body.answerId);
    if (answerId !== null && (!Number.isSafeInteger(answerId) || answerId <= 0))
      return { status: 400, body: { error: 'answerId must be a draft ID' } };
    op = 'undo-check-answer';
    argv = answerId === null ? [String(id)] : [String(id), String(answerId)];
  }
  audit('requested');
  try {
    const result = await deps.apply({ op, actor: `panel:${context.actorId}`, argv });
    if (!result.ok) {
      audit('failed', result.error);
      return { status: refusalStatus(result), body: { ok: false, error: result.error } };
    }
    const payload = JSON.parse(result.stdout) as {
      id: number;
      answerId?: number;
      state?: string;
      say?: string;
      typed?: string;
    };
    if (action === 'choose' && payload.state === 'assistant') {
      const error = !deps.assistant
        ? 'CHECK_ASSISTANT_UNAVAILABLE'
        : await deps.assistant.say(id, payload.say ?? '', payload.typed).then(
            () => null,
            (err: unknown) => (err instanceof Error ? err.message : String(err)),
          );
      if (error) {
        audit('failed', error);
        return { status: 503, body: { ok: false, error, id, state: 'assistant' } };
      }
      audit('succeeded');
      return { status: 200, body: { ok: true, id, state: 'assistant' } };
    }
    if (action === 'apply-draft' && payload.state === 'applied') await deps.assistant?.end(id).catch(() => undefined);
    audit('succeeded');
    return { status: 200, body: { ok: true, ...payload } };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    audit('failed', error);
    return { status: 500, body: { ok: false, error } };
  }
}
