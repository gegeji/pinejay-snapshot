import type { ServerResponse } from 'http';

import type { BoardRoute } from '../../../shared/contracts/host-service.js';
import { newId } from '../../../shared/contracts/shared/ids.js';
import { checkAssistantThread } from '../db/access-policy.js';

const BASE = '/api/chronicle/check-assistant';
const MAX_TEXT = 2000;

export interface CheckAssistantRouteDeps {
  assistant: {
    view: (id: number) => unknown;
    open: (id: number) => Promise<unknown>;
    say: (id: number, text: string, typed?: string) => Promise<unknown>;
    retry: (id: number) => Promise<unknown>;
  };
  registerStream: (threadId: string, res: ServerResponse) => void;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload).toString(),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function failure(err: unknown): { status: number; error: string } {
  const error = err instanceof Error ? err.message : String(err);
  if (error.startsWith('CHECK_ASSISTANT_UNAVAILABLE')) return { status: 503, error };
  if (error.startsWith('CHECK_')) return { status: 409, error };
  return { status: / not found/.test(error) ? 404 : 500, error };
}

export function chronicleCheckAssistantRoute(deps: CheckAssistantRouteDeps, closeStreams?: () => void): BoardRoute {
  return {
    name: 'chronicle-check-assistant',
    pathPrefix: BASE,
    endpoints: [
      {
        method: 'GET',
        path: `${BASE}/:id`,
        access: 'read',
        purpose:
          'The check assistant of a check request: its state (none, standby, starting, online, ended, unavailable), whether it is working, the turns of the live session and the kept conversations of ended ones.',
        response: 'CheckAssistantView (extensions/chronicle/check-assistant.ts)',
      },
      {
        method: 'POST',
        path: `${BASE}/:id/open`,
        access: 'write',
        purpose:
          'Bring the assistant of an open request online: start a session with the request material, or wake the container a waiting session left. Windows of one request share the session.',
        response: 'CheckAssistantView',
      },
      {
        method: 'POST',
        path: `${BASE}/:id/say`,
        access: 'write',
        purpose: 'Send one line the user wrote to the assistant; it answers in the panel and may hand in a new view.',
        request: 'text (1-2000 characters)',
        response: 'CheckAssistantView; 503 when the assistant is unavailable',
      },
      {
        method: 'POST',
        path: `${BASE}/:id/retry`,
        access: 'write',
        purpose: 'Send again the message that did not get through, or bring the assistant up again.',
        response: 'CheckAssistantView',
      },
      {
        method: 'GET',
        path: `${BASE}/:id/stream`,
        access: 'read',
        purpose: 'Replies of the assistant, state changes and new views of the request as they happen.',
        stream: 'sse',
      },
    ],
    async handle(method, pathname, req, res, context) {
      const m = /^\/api\/chronicle\/check-assistant\/([1-9][0-9]{0,11})(?:\/(open|say|retry|stream))?$/.exec(pathname);
      if (!m) return false;
      const id = Number(m[1]);
      const action = m[2] ?? null;
      if (action === 'stream') {
        if (method !== 'GET') return false;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        deps.registerStream(checkAssistantThread(id), res);
        return true;
      }
      if (action === null) {
        if (method !== 'GET') return false;
        try {
          sendJson(res, 200, deps.assistant.view(id));
        } catch (err) {
          const f = failure(err);
          sendJson(res, f.status, { ok: false, error: f.error });
        }
        return true;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST required' });
        return true;
      }
      let text = '';
      if (action === 'say') {
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 1_048_576) break;
        }
        try {
          const body = JSON.parse(raw) as { text?: unknown };
          text = typeof body.text === 'string' ? body.text.trim() : '';
        } catch {
          text = '';
        }
        if (!text || text.length > MAX_TEXT) {
          sendJson(res, 400, { ok: false, error: 'text required, at most 2000 characters' });
          return true;
        }
      }
      const operationId = newId('op');
      const audit = (status: 'requested' | 'succeeded' | 'failed', error?: string) =>
        context.recordAudit({
          actorKind: 'user',
          actorId: context.actorId,
          action: `chronicle_check_assistant_${action}`,
          status,
          operationId,
          targetKind: 'clarification_request',
          targetId: String(id),
          summary: `Chronicle check assistant ${action} #${id}`,
          redactionLevel: 'sensitive',
          metadata: { character_count: text.length, error: error ?? null },
        });
      audit('requested');
      try {
        const view =
          action === 'open'
            ? await deps.assistant.open(id)
            : action === 'say'
              ? await deps.assistant.say(id, `补充：${text}`, text)
              : await deps.assistant.retry(id);
        audit('succeeded');
        sendJson(res, 200, view);
      } catch (err) {
        const f = failure(err);
        audit('failed', f.error);
        sendJson(res, f.status, { ok: false, error: f.error });
      }
      return true;
    },
    closeStreams,
  };
}
