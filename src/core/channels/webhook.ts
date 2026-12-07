import type { ChannelAdapter, ChannelSetup } from '../../shared/channels/adapter.js';
import { registerChannelAdapter } from '../../shared/channels/channel-registry.js';
import { registerRawWebhookRoute, unregisterWebhookRoute } from '../../shared/host-ops/webhook-server.js';
import { loadWebhookRoutes, type WebhookRoute } from '../../shared/channels/webhook-routes.js';
import {
  isEventAllowed,
  renderWebhookPrompt,
  resolveWebhookEventType,
  verifyWebhookSignature,
} from './webhook-request.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getMessagingGroupAgents, getMessagingGroupWithAgentCount } from '../../shared/db/messaging-groups.js';
import { resolveSession, writeSessionMessage } from '../session/session-manager.js';
import { requestWake } from '../container/request-wake.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { log } from '../../shared/log.js';

export const WEBHOOK_CHANNEL_TYPE = 'webhook';

const MAX_BODY_BYTES = 1_048_576;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function createWebhookAdapter(): ChannelAdapter | null {
  const routes = loadWebhookRoutes();
  if (!routes) return null;
  if (routes.size === 0) {
    log.warn('Webhook routes config present but has no valid routes — webhook channel disabled');
    return null;
  }

  const registeredRoutes = new Set<string>();

  const adapter: ChannelAdapter = {
    name: 'webhook',
    channelType: WEBHOOK_CHANNEL_TYPE,
    supportsThreads: false,

    async setup(config: ChannelSetup): Promise<void> {
      for (const [routeName, route] of routes) {
        await registerRawWebhookRoute(routeName, (req) =>
          handleWebhookRequest(routeName, route, req, config.waitForHostReady),
        );
        registeredRoutes.add(routeName);
      }
      log.info('Webhook channel ready', { routes: [...routes.keys()] });
    },

    async stopAccepting(): Promise<void> {
      await Promise.all([...registeredRoutes].map((routeName) => unregisterWebhookRoute(routeName)));
      registeredRoutes.clear();
    },

    async teardown(): Promise<void> {
      await adapter.stopAccepting?.();
    },

    isConnected(): boolean {
      return registeredRoutes.size > 0;
    },

    async deliver(): Promise<string | undefined> {
      log.error('webhook channel deliver() called — this channel is inbound-only; check messaging_groups wiring');
      throw new Error('webhook channel has no outbound transport (inbound-only)');
    },
  };

  return adapter;
}

export async function handleWebhookRequest(
  routeName: string,
  route: WebhookRoute,
  req: Request,
  waitForHostReady?: ChannelSetup['waitForHostReady'],
): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse(405, { error: 'method not allowed' });
  }
  if (route.enabled === false) {
    return jsonResponse(403, { error: `route disabled: ${routeName}` });
  }
  const contentLength = Number(req.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: 'payload too large' });
  }

  const rawBody = Buffer.from(await req.arrayBuffer());
  if (rawBody.byteLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: 'payload too large' });
  }

  const verified = verifyWebhookSignature(route.secret, rawBody, req.headers);
  if (!verified.ok) {
    log.warn('Webhook signature verification failed — rejecting request', {
      route: routeName,
      signatureHeader: verified.method ?? 'none-present',
    });
    return jsonResponse(401, { error: 'invalid signature' });
  }

  if (waitForHostReady && !(await waitForHostReady())) {
    return jsonResponse(503, { error: 'host stopped before startup completed' });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return jsonResponse(400, { error: 'invalid JSON body' });
  }

  const eventType = resolveWebhookEventType(req.headers, payload);
  if (!isEventAllowed(route, eventType)) {
    log.info('Webhook event filtered out by route config', { route: routeName, event: eventType });
    return jsonResponse(200, { status: 'ignored', event: eventType });
  }

  const renderedPayload: unknown = route.prompt
    ? renderWebhookPrompt(route.prompt, payload, eventType, routeName)
    : payload;

  const dispatchedSessionIds = dispatchWebhookEvent(routeName, route, eventType, renderedPayload);
  if (dispatchedSessionIds.length === 0) {
    log.error('Webhook route has no deliverable target — dropping event', {
      route: routeName,
      targetChannelType: route.target.channelType,
      targetPlatformId: route.target.platformId,
    });
    return jsonResponse(502, { error: 'delivery target not configured' });
  }

  return jsonResponse(202, {
    status: 'accepted',
    route: routeName,
    event: eventType,
    sessions: dispatchedSessionIds.length,
  });
}

function dispatchWebhookEvent(
  routeName: string,
  route: WebhookRoute,
  eventType: string,
  renderedPayload: unknown,
): string[] {
  const found = getMessagingGroupWithAgentCount(route.target.channelType, route.target.platformId);
  if (!found || found.agentCount === 0) return [];

  const threadId = route.target.threadId ?? null;
  const agents = getMessagingGroupAgents(found.mg.id);
  const dispatched: string[] = [];
  for (const agent of agents) {
    const agentGroup = getAgentGroup(agent.agent_group_id);
    if (!agentGroup) continue;

    const { session } = resolveSession(agent.agent_group_id, found.mg.id, threadId, agent.session_mode);
    const messageId = newId('webhook');
    writeSessionMessage(agent.agent_group_id, session.id, {
      id: messageId,
      kind: 'webhook',
      timestamp: new Date().toISOString(),
      channelType: route.target.channelType,
      platformId: route.target.platformId,
      threadId,
      content: JSON.stringify({ source: routeName, event: eventType, payload: renderedPayload }),
      trigger: 1,
    });
    void requestWake(session, 'inbound', { messageId }).catch((err) =>
      log.warn('Webhook wake failed; the sweep retries it', { sessionId: session.id, err }),
    );
    dispatched.push(session.id);
  }
  return dispatched;
}

registerChannelAdapter('webhook', { factory: createWebhookAdapter });
