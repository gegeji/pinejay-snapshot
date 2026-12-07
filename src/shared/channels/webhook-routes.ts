/**
 * Route config for the generic inbound webhook channel (src/core/channels/webhook.ts).
 *
 * Loaded from WEBHOOK_ROUTES_PATH (~/.config/nanoclaw/webhook-routes.json —
 * outside the project root, same convention as mount-allowlist.json /
 * sender-allowlist.json in src/shared/mount-security, so per-route HMAC
 * secrets never land in the git-tracked repo or a container mount).
 *
 * Shape:
 * {
 *   "routes": {
 *     "<route-name>": {
 *       "secret": "<hmac secret, required>",
 *       "events": ["push", "deploy"],        // optional allow-list; omit/empty = accept all
 *       "prompt": "New {event}: {__raw__}",  // optional template, see webhook.ts renderWebhookPrompt
 *       "target": {
 *         "channelType": "telegram",
 *         "platformId": "-100123456",
 *         "threadId": null                    // optional
 *       },
 *       "enabled": true                        // optional, default true
 *     }
 *   }
 * }
 *
 * `target` names an EXISTING messaging group (already wired to an agent via
 * the normal channel-wiring flow) that receives the webhook-triggered agent
 * turn — it does not have to be another webhook route; it is typically a
 * real chat channel (Telegram, WeChat, …) the operator already talks to the
 * agent through. See webhook.ts's dispatchWebhookEvent for how this maps to
 * a session write.
 */
import fs from 'fs';

import { WEBHOOK_ROUTES_PATH } from '../config.js';
import { log } from '../log.js';

export interface WebhookRouteTarget {
  channelType: string;
  platformId: string;
  threadId?: string | null;
}

export interface WebhookRoute {
  secret: string;
  events?: string[];
  prompt?: string;
  target: WebhookRouteTarget;
  enabled?: boolean;
}

export const WEBHOOK_SECRET_PLACEHOLDER = 'REPLACE_ME_WITH_A_RANDOM_SECRET';

const ROUTE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export function loadWebhookRoutes(path: string = WEBHOOK_ROUTES_PATH): Map<string, WebhookRoute> | null {
  if (!fs.existsSync(path)) {
    log.info('Webhook routes config not found — webhook channel disabled', { path });
    return null;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(path, 'utf-8');
  } catch (err) {
    log.error('Failed to read webhook routes config — webhook channel disabled', { path, err });
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.error('Webhook routes config is not valid JSON — webhook channel disabled', { path, err });
    return null;
  }

  return validateWebhookRoutes(parsed, path);
}

export function validateWebhookRoutes(parsed: unknown, sourcePath = WEBHOOK_ROUTES_PATH): Map<string, WebhookRoute> {
  const result = new Map<string, WebhookRoute>();
  if (!parsed || typeof parsed !== 'object' || !('routes' in parsed)) {
    log.error('Webhook routes config missing top-level "routes" object', { path: sourcePath });
    return result;
  }
  const routesRaw = (parsed as { routes: unknown }).routes;
  if (!routesRaw || typeof routesRaw !== 'object' || Array.isArray(routesRaw)) {
    log.error('Webhook routes config "routes" must be an object', { path: sourcePath });
    return result;
  }

  for (const [name, value] of Object.entries(routesRaw as Record<string, unknown>)) {
    const issue = validateOneRoute(name, value);
    if (issue) {
      log.error('Webhook route rejected at startup validation', { route: name, reason: issue, path: sourcePath });
      continue;
    }
    result.set(name, value as WebhookRoute);
  }
  return result;
}

function validateOneRoute(name: string, value: unknown): string | null {
  if (!ROUTE_NAME_PATTERN.test(name)) {
    return `invalid route name — must match ${ROUTE_NAME_PATTERN} (used verbatim in the /webhook/<name> URL)`;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'route config must be an object';
  const route = value as Record<string, unknown>;

  const secret = route.secret;
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    return 'secret is required and must be a non-empty string';
  }
  if (secret === WEBHOOK_SECRET_PLACEHOLDER) {
    return 'secret is still the documentation placeholder — generate a real secret';
  }

  const target = route.target;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return 'target is required';
  const t = target as Record<string, unknown>;
  if (typeof t.channelType !== 'string' || t.channelType.trim().length === 0) {
    return 'target.channelType is required';
  }
  if (typeof t.platformId !== 'string' || t.platformId.trim().length === 0) {
    return 'target.platformId is required';
  }
  if (t.threadId !== undefined && t.threadId !== null && typeof t.threadId !== 'string') {
    return 'target.threadId must be a string or null';
  }

  if (route.events !== undefined) {
    if (!Array.isArray(route.events) || !route.events.every((e) => typeof e === 'string')) {
      return 'events must be an array of strings';
    }
  }
  if (route.prompt !== undefined && typeof route.prompt !== 'string') {
    return 'prompt must be a string';
  }
  if (route.enabled !== undefined && typeof route.enabled !== 'boolean') {
    return 'enabled must be a boolean';
  }

  return null;
}
