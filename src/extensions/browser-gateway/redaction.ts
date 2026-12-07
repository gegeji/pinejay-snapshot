import { redactValue as redactSecretValuesByContent } from '../../shared/contracts/shared/secret-redact.js';

const SECRET_KEY_RE =
  /^(cookie|set[-_]?cookie|authorization|proxy[-_]?authorization|token|access[-_]?token|refresh[-_]?token|api[-_]?key|localstorage|sessionstorage)$/i;

const NETWORK_SHAPE_KEEP = new Set([
  'method',
  'url',
  'status',
  'statusText',
  'requestedAt',
  'duration',
  'resourceType',
]);

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n[truncated ${value.length - maxChars} chars]`;
}

export function redactForBrowserGateway(value: unknown, maxStringChars = 12_000): unknown {
  if (typeof value === 'string') return truncateText(redactSecretValuesByContent(value), maxStringChars);
  if (Array.isArray(value)) return value.map((item) => redactForBrowserGateway(item, maxStringChars));
  if (!value || typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY_RE.test(key) ? '[redacted]' : redactForBrowserGateway(child, maxStringChars);
  }
  return out;
}

export function redactNetworkShapeOnly(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactNetworkShapeOnly(item));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (NETWORK_SHAPE_KEEP.has(key)) {
      out[key] =
        typeof child === 'string'
          ? redactSecretValuesByContent(child)
          : typeof child === 'number' || typeof child === 'boolean'
            ? child
            : null;
    }
  }
  return out;
}
