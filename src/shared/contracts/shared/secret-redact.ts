const PLACEHOLDER = '[secret-redacted]';
const DEPTH_CAPPED = '[depth-capped]';

const MAX_SCAN_CHARS = 50_000;

const DEFAULT_MAX_DEPTH = 6;

const PROVIDER_KEY_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,120}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,20}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,200}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,45}\b/g,
];

const ENTROPY_CANDIDATE_RE = /[A-Za-z0-9+/=_.-]{24,256}/g;
const MIN_ENTROPY_BITS_PER_CHAR = 4.0;

function shannonEntropyBitsPerChar(sample: string): number {
  if (sample.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of sample) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / sample.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isHexOrDigitsOnly(candidate: string): boolean {
  return /^[0-9a-fA-F-]+$/.test(candidate);
}

function looksLikeSecret(candidate: string): boolean {
  if (isHexOrDigitsOnly(candidate)) return false;
  const hasUpper = /[A-Z]/.test(candidate);
  const hasLower = /[a-z]/.test(candidate);
  const hasDigit = /[0-9]/.test(candidate);
  const classCount = Number(hasUpper) + Number(hasLower) + Number(hasDigit);
  if (classCount < 2) return false;
  return shannonEntropyBitsPerChar(candidate) >= MIN_ENTROPY_BITS_PER_CHAR;
}

function maskProviderPrefixes(text: string): string {
  let out = text;
  for (const pattern of PROVIDER_KEY_PATTERNS) {
    out = out.replace(pattern, PLACEHOLDER);
  }
  return out;
}

function maskHighEntropyRuns(text: string): string {
  return text.replace(ENTROPY_CANDIDATE_RE, (match) => (looksLikeSecret(match) ? PLACEHOLDER : match));
}

function maskSecretsInString(text: string): string {
  if (text.length === 0) return text;
  const scanTarget = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  const masked = maskHighEntropyRuns(maskProviderPrefixes(scanTarget));
  if (text.length <= MAX_SCAN_CHARS) return masked;
  return `${masked}…[scan-truncated ${text.length - MAX_SCAN_CHARS} chars]`;
}

function redactValueAtDepth(input: unknown, depth: number): unknown {
  if (depth > DEFAULT_MAX_DEPTH) return DEPTH_CAPPED;
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') return maskSecretsInString(input);
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) return input.map((item) => redactValueAtDepth(item, depth + 1));
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      out[key] = redactValueAtDepth(value, depth + 1);
    }
    return out;
  }
  return input;
}

export function redactValue(input: string): string;
export function redactValue(input: unknown): unknown;
export function redactValue(input: unknown): unknown {
  try {
    return redactValueAtDepth(input, 0);
  } catch {
    return '[redact-error]';
  }
}
