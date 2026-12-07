import type http from 'node:http';

import type { BoardRoute, BoardRouteContext } from '../../shared/contracts/host-service.js';
import { sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { log } from '../../shared/log.js';
import { channelRequestsView, connectChannelRequest, ignoreChannelRequest } from './channel-requests.js';

const PREFIX = '/api/access-requests';
const MAX_BODY_BYTES = 16 * 1024;

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(
          value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null,
        );
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function signedInPerson(context: BoardRouteContext): string | null {
  const session = context.websiteSession;
  if (context.listener !== 'public' || !session?.humanSession || session.provider !== 'passkey') return null;
  return session.username;
}

const ERROR_STATUS = { not_pending: 404, agent_unavailable: 409, invalid_request: 400, access_denied: 403 } as const;

export const channelRequestsRoute: BoardRoute = {
  name: 'channel requests',
  pathPrefix: PREFIX,
  endpoints: [
    {
      method: 'GET',
      path: PREFIX,
      access: 'read',
      purpose:
        'Chats waiting to be connected, the last 30 days of channel requests, the guest agent as the only selectable agent and the card count of today.',
      response: 'ChannelRequestsView (extensions/logical-channel-switch/channel-requests.ts)',
    },
    {
      method: 'POST',
      path: `${PREFIX}/connect`,
      access: 'write',
      purpose: 'Connect a waiting chat to the guest agent and replay its first message.',
      request: '{messagingGroupId, agentGroupId}',
      response: '{ok: true}; 403 access_denied for any agent but the guest, 404 not_pending, 409 agent_unavailable',
      auth: 'Public listener with a person signed in by passkey.',
    },
    {
      method: 'POST',
      path: `${PREFIX}/ignore`,
      access: 'write',
      purpose: 'Ignore a waiting chat; its later messages are only counted.',
      request: '{messagingGroupId}',
      response: '{ok: true}; 404 not_pending',
      auth: 'Public listener with a person signed in by passkey.',
    },
  ],
  async handle(method, pathname, req, res, context) {
    if (method === 'GET' && pathname === PREFIX) {
      try {
        sendBoardJson(res, 200, channelRequestsView());
      } catch (error) {
        log.warn('Channel request list failed', { error });
        sendBoardJson(res, 500, { error: 'channel_requests_failed' });
      }
      return true;
    }
    if (method !== 'POST' || (pathname !== `${PREFIX}/connect` && pathname !== `${PREFIX}/ignore`)) return false;
    const actor = signedInPerson(context);
    if (!actor) {
      sendBoardJson(res, 403, { error: 'website_login_required' });
      return true;
    }
    const body = await readBody(req);
    const messagingGroupId = typeof body?.messagingGroupId === 'string' ? body.messagingGroupId : null;
    if (!messagingGroupId) {
      sendBoardJson(res, 400, { error: 'invalid_request' });
      return true;
    }
    const recordActor = `website:${actor}`;
    try {
      let error;
      if (pathname === `${PREFIX}/ignore`) error = ignoreChannelRequest(messagingGroupId, recordActor);
      else {
        const agentGroupId = typeof body?.agentGroupId === 'string' ? body.agentGroupId : null;
        error = agentGroupId
          ? await connectChannelRequest(messagingGroupId, agentGroupId, recordActor)
          : ('invalid_request' as const);
      }
      if (error) sendBoardJson(res, ERROR_STATUS[error], { error });
      else sendBoardJson(res, 200, { ok: true });
    } catch (error) {
      log.warn('Channel request action failed', { error, pathname });
      sendBoardJson(res, 500, { error: 'channel_request_failed' });
    }
    return true;
  },
};
