import { chronicleReadFailure, productFailure } from '../../../shared/i18n/product-errors.js';
import type { IncomingMessage, ServerResponse } from 'http';

import type { BoardRoute } from '../../../shared/contracts/host-service.js';
import type { ChronicleWebConversation } from '../../../shared/db/chronicle-web-conversations.js';
import type { RecordAuditEventInput } from '../../../shared/db/audit-events.js';
import type { HistoryRow } from './history.js';
import { newId } from '../../../shared/contracts/shared/ids.js';
import { decodePathSegment } from '../../../shared/util/url-path.js';

export interface ConversationDeps {
  listConversations: () => ChronicleWebConversation[];
  createConversation: (db: undefined, input: { threadId: string; title: string | null; now: string }) => void;
  touchConversation: (db: undefined, input: { threadId: string; now: string; titleIfEmpty?: string }) => void;
  reconstructConversation: (threadId: string) => HistoryRow[];
  submitWebMessage: (threadId: string, text: string) => Promise<void>;
  registerStream: (threadId: string, res: ServerResponse) => void;
  newThreadId: () => string;
  now: () => string;
}

const CONV_BASE = '/api/chronicle/conversations';

export function chronicleConversationBoardRoute(deps: ConversationDeps, closeStreams?: () => void): BoardRoute {
  return {
    name: 'chronicle-conversations',
    pathPrefix: CONV_BASE,
    endpoints: [
      {
        method: 'GET',
        path: '/api/chronicle/conversations',
        access: 'read',
        purpose: 'Web conversations with the Chronicle agent.',
        response: '{conversations: ChronicleWebConversation[]} (shared/db/chronicle-web-conversations.ts)',
      },
      {
        method: 'POST',
        path: '/api/chronicle/conversations',
        access: 'write',
        purpose: 'Start a web conversation.',
        response: '201 {threadId}',
      },
      {
        method: 'GET',
        path: '/api/chronicle/conversations/:threadId/messages',
        access: 'read',
        purpose: 'Messages of a web conversation.',
        response: '{messages: HistoryRow[]} (extensions/chronicle/panel/history.ts)',
      },
      {
        method: 'POST',
        path: '/api/chronicle/conversations/:threadId/messages',
        access: 'write',
        purpose: 'Send a message in a web conversation.',
        request: 'text',
        response: '202 {ok}',
      },
      {
        method: 'GET',
        path: '/api/chronicle/conversations/:threadId/stream',
        access: 'read',
        purpose: 'Replies of a web conversation as they arrive.',
        stream: 'sse',
      },
    ],
    handle: (method, pathname, req, res, context) => handleConversationRoute(method, pathname, req, res, deps, context),
    closeStreams,
  };
}

export interface ConversationAuditContext {
  actorId: string;
  recordAudit: (input: RecordAuditEventInput) => void;
}

function conversationAudit(
  context: ConversationAuditContext | undefined,
  input: Omit<RecordAuditEventInput, 'actorKind' | 'actorId' | 'redactionLevel'>,
): void {
  context?.recordAudit({
    ...input,
    actorKind: 'user',
    actorId: context.actorId,
    redactionLevel: 'sensitive',
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const failureBody = body as { ok?: boolean; code?: string; error?: string };
  const failure =
    failureBody.ok === false
      ? failureBody.error === 'empty text'
        ? productFailure('chronicle_chat_empty_text', {})
        : failureBody.error === 'web channel not ready'
          ? productFailure('chronicle_chat_unavailable', {})
          : failureBody.error === 'bad thread id'
            ? productFailure('chronicle_invalid_input', {})
            : productFailure('chronicle_not_found', {})
      : null;
  const payload = JSON.stringify(
    failure ? { ...failureBody, errorCode: failure.code, errorMessage: failure.message } : body,
  );
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload).toString(),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 1_048_576) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(c));
    });
    req.on('end', () => resolve());
    req.on('error', reject);
  });
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function handleConversationRoute(
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConversationDeps,
  audit?: ConversationAuditContext,
): Promise<boolean> {
  if (pathname === CONV_BASE) {
    if (method === 'GET') {
      sendJson(res, 200, { conversations: deps.listConversations() });
      return true;
    }
    if (method === 'POST') {
      const threadId = deps.newThreadId();
      const operationId = newId('op');
      const auditBase = {
        action: 'chronicle_web.conversation.create',
        targetKind: 'chronicle_conversation',
        targetId: threadId,
        operationId,
        summary: 'Create Chronicle Web conversation.',
      } as const;
      conversationAudit(audit, { ...auditBase, status: 'requested' });
      try {
        deps.createConversation(undefined, { threadId, title: null, now: deps.now() });
        conversationAudit(audit, { ...auditBase, status: 'succeeded' });
      } catch (err) {
        conversationAudit(audit, {
          ...auditBase,
          status: 'failed',
          summary: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      sendJson(res, 201, { threadId });
      return true;
    }
  }

  if (pathname.startsWith(`${CONV_BASE}/`)) {
    const rest = pathname.slice(CONV_BASE.length + 1);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      sendJson(res, 404, { ok: false, error: 'not-found' });
      return true;
    }
    const threadId = decodePathSegment(rest.slice(0, slash));
    if (threadId === null) {
      sendJson(res, 400, { ok: false, error: 'bad thread id' });
      return true;
    }
    const sub = rest.slice(slash + 1);

    if (sub === 'messages' && method === 'GET') {
      sendJson(res, 200, { messages: deps.reconstructConversation(threadId) });
      return true;
    }
    if (sub === 'messages' && method === 'POST') {
      const body = await readJson(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        sendJson(res, 400, { ok: false, error: 'empty text' });
        return true;
      }
      const operationId = newId('op');
      const auditBase = {
        action: 'chronicle_web.message.submit',
        targetKind: 'chronicle_conversation',
        targetId: threadId,
        operationId,
        summary: `Submit redacted message (${text.length} characters).`,
        metadata: { content_redacted: true, character_count: text.length },
      } as const;
      conversationAudit(audit, { ...auditBase, status: 'requested' });
      try {
        await deps.submitWebMessage(threadId, text);
      } catch (err) {
        conversationAudit(audit, {
          ...auditBase,
          status: 'failed',
          summary: err instanceof Error ? err.message : 'web channel not ready',
        });
        sendJson(res, 503, { ok: false, error: 'web channel not ready' });
        return true;
      }
      try {
        deps.touchConversation(undefined, {
          threadId,
          now: deps.now(),
          titleIfEmpty: text.slice(0, 40),
        });
        conversationAudit(audit, { ...auditBase, status: 'succeeded' });
      } catch (err) {
        conversationAudit(audit, {
          ...auditBase,
          status: 'failed',
          summary: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      sendJson(res, 202, { ok: true });
      return true;
    }
    if (sub === 'stream' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      deps.registerStream(threadId, res);
      return true;
    }
  }

  return false;
}
