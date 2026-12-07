import crypto from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  isEventAllowed,
  renderWebhookPrompt,
  resolveWebhookEventType,
  verifyWebhookSignature,
} from './webhook-request.js';

function hmacHex(secret: string, body: Buffer): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

describe('verifyWebhookSignature', () => {
  const secret = 'super-secret-value';
  const body = Buffer.from(JSON.stringify({ hello: 'world' }));

  it('accepts a valid X-Hub-Signature-256 (GitHub-style)', () => {
    const headers = new Headers({ 'x-hub-signature-256': `sha256=${hmacHex(secret, body)}` });
    expect(verifyWebhookSignature(secret, body, headers)).toEqual({ ok: true, method: 'x-hub-signature-256' });
  });

  it('accepts a valid X-Webhook-Signature (generic)', () => {
    const headers = new Headers({ 'x-webhook-signature': hmacHex(secret, body) });
    expect(verifyWebhookSignature(secret, body, headers)).toEqual({ ok: true, method: 'x-webhook-signature' });
  });

  it('rejects a wrong signature', () => {
    const headers = new Headers({ 'x-hub-signature-256': 'sha256=deadbeef' });
    expect(verifyWebhookSignature(secret, body, headers).ok).toBe(false);
  });

  it('rejects when neither signature header is present (never silently passes)', () => {
    const headers = new Headers();
    const result = verifyWebhookSignature(secret, body, headers);
    expect(result.ok).toBe(false);
    expect(result.method).toBeNull();
  });

  it('rejects a signature computed with the WRONG secret', () => {
    const headers = new Headers({ 'x-hub-signature-256': `sha256=${hmacHex('wrong-secret', body)}` });
    expect(verifyWebhookSignature(secret, body, headers).ok).toBe(false);
  });

  it('rejects when the body has been tampered with after signing', () => {
    const headers = new Headers({ 'x-hub-signature-256': `sha256=${hmacHex(secret, body)}` });
    const tamperedBody = Buffer.from(JSON.stringify({ hello: 'tampered' }));
    expect(verifyWebhookSignature(secret, tamperedBody, headers).ok).toBe(false);
  });

  it('does not throw on a malformed/short signature header (length-mismatch guard)', () => {
    const headers = new Headers({ 'x-hub-signature-256': 'sha256=abc' });
    expect(() => verifyWebhookSignature(secret, body, headers)).not.toThrow();
    expect(verifyWebhookSignature(secret, body, headers).ok).toBe(false);
  });

  it('prefers X-Hub-Signature-256 over X-Webhook-Signature when both are present', () => {
    const headers = new Headers({
      'x-hub-signature-256': `sha256=${hmacHex(secret, body)}`,
      'x-webhook-signature': 'garbage',
    });
    expect(verifyWebhookSignature(secret, body, headers)).toEqual({ ok: true, method: 'x-hub-signature-256' });
  });
});

describe('resolveWebhookEventType', () => {
  it('reads X-Webhook-Event header first', () => {
    const headers = new Headers({ 'x-webhook-event': 'deploy' });
    expect(resolveWebhookEventType(headers, {})).toBe('deploy');
  });

  it('falls back to X-GitHub-Event', () => {
    const headers = new Headers({ 'x-github-event': 'push' });
    expect(resolveWebhookEventType(headers, {})).toBe('push');
  });

  it('falls back to payload.event', () => {
    expect(resolveWebhookEventType(new Headers(), { event: 'issue_opened' })).toBe('issue_opened');
  });

  it('falls back to payload.type', () => {
    expect(resolveWebhookEventType(new Headers(), { type: 'ping' })).toBe('ping');
  });

  it('falls back to "unknown" when nothing resolves', () => {
    expect(resolveWebhookEventType(new Headers(), {})).toBe('unknown');
    expect(resolveWebhookEventType(new Headers(), null)).toBe('unknown');
    expect(resolveWebhookEventType(new Headers(), 'not an object')).toBe('unknown');
  });
});

describe('isEventAllowed', () => {
  it('allows everything when events is absent', () => {
    expect(isEventAllowed({}, 'anything')).toBe(true);
  });

  it('allows everything when events is an empty array', () => {
    expect(isEventAllowed({ events: [] }, 'anything')).toBe(true);
  });

  it('allows only listed events', () => {
    expect(isEventAllowed({ events: ['push', 'deploy'] }, 'push')).toBe(true);
    expect(isEventAllowed({ events: ['push', 'deploy'] }, 'delete')).toBe(false);
  });
});

describe('renderWebhookPrompt', () => {
  it('substitutes a top-level field', () => {
    expect(renderWebhookPrompt('Event: {event}', { event: 'push' }, 'push', 'r')).toBe('Event: push');
  });

  it('substitutes a dotted nested field', () => {
    expect(renderWebhookPrompt('PR: {pull_request.title}', { pull_request: { title: 'Fix bug' } }, 'pr', 'r')).toBe(
      'PR: Fix bug',
    );
  });

  it('leaves an unresolvable token verbatim (visible misconfiguration, not silent data loss)', () => {
    expect(renderWebhookPrompt('Missing: {nope.nope}', {}, 'e', 'r')).toBe('Missing: {nope.nope}');
  });

  it('__raw__ dumps the full payload as JSON', () => {
    const rendered = renderWebhookPrompt('Payload: {__raw__}', { a: 1, b: 'x' }, 'e', 'r');
    expect(rendered).toContain('"a": 1');
    expect(rendered).toContain('"b": "x"');
  });

  it('dumps a nested object value as JSON when substituted directly', () => {
    const rendered = renderWebhookPrompt('Nested: {obj}', { obj: { a: 1 } }, 'e', 'r');
    expect(rendered).toContain('"a": 1');
  });

  it('falls back to a generic JSON dump when template is empty', () => {
    const rendered = renderWebhookPrompt('', { ref: 'main' }, 'push', 'my-route');
    expect(rendered).toContain("Webhook event 'push' on route 'my-route'");
    expect(rendered).toContain('"ref": "main"');
  });
});
