import { redactValue as redactSecretValuesByContent } from '@shared/secret-redact.js';

const SECRET_KEY_RE = /(token|password|secret|api[_-]?key|authorization|cookie|credential)/i;
const STRING_LIMIT = 500;
const STRING_HEAD = 200;
const DEPTH_LIMIT = 4;
const TOTAL_LIMIT = 2000;

function redactValue(value: unknown, depth: number): unknown {
  if (depth > DEPTH_LIMIT) return '[depth-capped]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const scanned = redactSecretValuesByContent(value) as string;
    if (scanned.length > STRING_LIMIT) return `${scanned.slice(0, STRING_HEAD)}…[truncated]`;
    return scanned;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '[redacted]';
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return `[${typeof value}]`;
}

export function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  let redacted: Record<string, unknown>;
  try {
    redacted = redactValue(args, 0) as Record<string, unknown>;
  } catch {
    return { _redactError: true };
  }

  let serialised: string;
  try {
    serialised = JSON.stringify(redacted);
  } catch {
    return { _redactError: true };
  }
  if (serialised.length <= TOTAL_LIMIT) return redacted;

  return {
    _truncated: true,
    head: serialised.slice(0, TOTAL_LIMIT - 100),
  };
}
