import crypto from 'node:crypto';

import type { WebhookRoute } from '../../shared/channels/webhook-routes.js';

/**
 * Verify an inbound webhook's HMAC-SHA256 signature against `secret`.
 *
 * Two header conventions are recognized, checked in this order:
 *   - `X-Hub-Signature-256: sha256=<hex>` — GitHub's convention, widely
 *     mimicked by other providers (GitLab, many SaaS webhook senders).
 *   - `X-Webhook-Signature: <hex>` — a generic fallback for providers that
 *     don't follow GitHub's header name but still do plain HMAC-SHA256 hex.
 *
 * Returns `{ ok: false, method: null }` when NEITHER header is present —
 * callers must treat this as a rejection (401), never as "no signature
 * required". A secret is always required per route (see webhook-routes.ts
 * validation), so there is no legitimate unsigned-request case.
 *
 * Timing-safe comparison via crypto.timingSafeEqual, guarded against length
 * mismatch (which timingSafeEqual throws on rather than returning false).
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  headers: Headers,
): { ok: boolean; method: 'x-hub-signature-256' | 'x-webhook-signature' | null } {
  const hubSig = headers.get('x-hub-signature-256');
  if (hubSig) {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    return { ok: timingSafeEqualStrings(hubSig, expected), method: 'x-hub-signature-256' };
  }
  const genericSig = headers.get('x-webhook-signature');
  if (genericSig) {
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    return { ok: timingSafeEqualStrings(genericSig, expected), method: 'x-webhook-signature' };
  }
  return { ok: false, method: null };
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function resolveWebhookEventType(headers: Headers, payload: unknown): string {
  const headerEvent = headers.get('x-webhook-event') || headers.get('x-github-event') || headers.get('x-event-type');
  if (headerEvent) return headerEvent;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const p = payload as Record<string, unknown>;
    if (typeof p.event === 'string' && p.event) return p.event;
    if (typeof p.type === 'string' && p.type) return p.type;
  }
  return 'unknown';
}

export function isEventAllowed(route: Pick<WebhookRoute, 'events'>, eventType: string): boolean {
  if (!route.events || route.events.length === 0) return true;
  return route.events.includes(eventType);
}

const TEMPLATE_TOKEN_PATTERN = /\{([a-zA-Z0-9_.]+)\}/g;
const RAW_TOKEN = '__raw__';
const MAX_RENDERED_FIELD_CHARS = 4000;
const MAX_RENDERED_NESTED_CHARS = 2000;

/**
 * Render a prompt template against the webhook payload.
 *
 * Supports dot-notation access into nested objects (`{pull_request.title}`)
 * and the special `{__raw__}` token, which dumps the entire payload as
 * indented JSON (truncated). An unresolvable token is left verbatim
 * (`{unknown.path}`) rather than silently becoming an empty string, so a
 * misconfigured template is visible in the agent's prompt instead of quietly
 * losing information.
 *
 * When `template` is empty, falls back to a generic "Webhook event 'X' on
 * route 'Y'" wrapper around the full JSON payload — the same shape
 * container/agent-runner's formatWebhookMessage already renders for a
 * route with no prompt configured.
 */
export function renderWebhookPrompt(template: string, payload: unknown, eventType: string, routeName: string): string {
  if (!template) {
    return `Webhook event '${eventType}' on route '${routeName}':\n\n\`\`\`json\n${safeJsonSlice(payload, MAX_RENDERED_FIELD_CHARS)}\n\`\`\``;
  }
  return template.replace(TEMPLATE_TOKEN_PATTERN, (_match, key: string) => {
    if (key === RAW_TOKEN) return safeJsonSlice(payload, MAX_RENDERED_FIELD_CHARS);
    const value = resolveDottedPath(payload, key);
    if (value === undefined) return `{${key}}`;
    if (value !== null && typeof value === 'object') return safeJsonSlice(value, MAX_RENDERED_NESTED_CHARS);
    return String(value);
  });
}

function resolveDottedPath(obj: unknown, dottedPath: string): unknown {
  let current: unknown = obj;
  for (const part of dottedPath.split('.')) {
    if (current !== null && typeof current === 'object' && !Array.isArray(current) && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

function safeJsonSlice(value: unknown, limit: number): string {
  try {
    return JSON.stringify(value, null, 2).slice(0, limit);
  } catch {
    return String(value).slice(0, limit);
  }
}
