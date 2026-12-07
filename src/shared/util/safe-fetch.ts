import dnsPromises from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_ALLOWED_SCHEMES = ['http:', 'https:'] as const;

export interface SafeFetchOptions extends RequestInit {
  timeoutMs?: number;
  allowedSchemes?: readonly string[];
  maxRedirects?: number;
}

export class SafeFetchError extends Error {
  constructor(
    message: string,
    public readonly reason:
      | 'invalid_url'
      | 'scheme_blocked'
      | 'host_required'
      | 'private_ip'
      | 'dns_failure'
      | 'too_many_redirects'
      | 'missing_redirect_location',
  ) {
    super(message);
    this.name = 'SafeFetchError';
  }
}

export async function assertPublicHost(
  urlStr: string,
  opts: { allowedSchemes?: readonly string[] } = {},
): Promise<URL> {
  const url = parseUrl(urlStr);
  enforceScheme(url, opts.allowedSchemes ?? DEFAULT_ALLOWED_SCHEMES);
  if (!url.hostname) {
    throw new SafeFetchError(`URL has no hostname: ${urlStr}`, 'host_required');
  }
  await assertHostnameResolvesPublic(url.hostname);
  return url;
}

export async function safeFetch(urlStr: string, options: SafeFetchOptions = {}): Promise<Response> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    allowedSchemes = DEFAULT_ALLOWED_SCHEMES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    redirect: _ignored,
    signal: callerSignal,
    ...rest
  } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`safeFetch timeout after ${timeoutMs}ms`)), timeoutMs);
  const onCallerAbort = () => controller.abort((callerSignal as AbortSignal)?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    let currentUrl = await assertPublicHost(urlStr, { allowedSchemes });
    let hops = 0;
    let method = (rest.method ?? 'GET').toUpperCase();
    let body = rest.body;

    while (true) {
      const res = await fetch(currentUrl, {
        ...rest,
        method,
        body,
        redirect: 'manual',
        signal: controller.signal,
      });

      const isRedirect = res.status >= 300 && res.status < 400 && res.headers.has('location');
      if (!isRedirect) return res;

      if (hops >= maxRedirects) {
        throw new SafeFetchError(
          `safeFetch: exceeded ${maxRedirects} redirect hops starting at ${urlStr}`,
          'too_many_redirects',
        );
      }
      const location = res.headers.get('location');
      if (!location) {
        throw new SafeFetchError(
          `safeFetch: redirect ${res.status} without Location header`,
          'missing_redirect_location',
        );
      }
      const nextUrl = new URL(location, currentUrl);
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        if (method !== 'GET' && method !== 'HEAD') method = 'GET';
        body = undefined;
      }
      currentUrl = await assertPublicHost(nextUrl.toString(), { allowedSchemes });
      hops += 1;
    }
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

function parseUrl(urlStr: string): URL {
  try {
    return new URL(urlStr);
  } catch {
    throw new SafeFetchError(`safeFetch: invalid URL: ${urlStr}`, 'invalid_url');
  }
}

function enforceScheme(url: URL, allowed: readonly string[]): void {
  const normalized = allowed.map((s) => (s.endsWith(':') ? s : `${s}:`).toLowerCase());
  if (!normalized.includes(url.protocol.toLowerCase())) {
    throw new SafeFetchError(
      `safeFetch: scheme ${url.protocol} not in allowlist [${normalized.join(',')}]`,
      'scheme_blocked',
    );
  }
}

async function assertHostnameResolvesPublic(hostname: string): Promise<void> {
  const stripped = stripIpv6Brackets(hostname);
  if (looksLikeIp(stripped)) {
    if (isPrivateAddress(stripped)) {
      throw new SafeFetchError(
        `safeFetch: host ${stripped} resolves to private/loopback/link-local range`,
        'private_ip',
      );
    }
    return;
  }

  let addrs: LookupAddress[];
  try {
    addrs = await dnsPromises.lookup(stripped, { all: true });
  } catch (err) {
    throw new SafeFetchError(
      `safeFetch: DNS lookup failed for ${stripped}: ${err instanceof Error ? err.message : String(err)}`,
      'dns_failure',
    );
  }

  if (addrs.length === 0) {
    throw new SafeFetchError(`safeFetch: DNS returned no addresses for ${stripped}`, 'dns_failure');
  }

  for (const addr of addrs) {
    if (isPrivateAddress(addr.address)) {
      throw new SafeFetchError(`safeFetch: host ${stripped} resolves to private address ${addr.address}`, 'private_ip');
    }
  }
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

function looksLikeIp(host: string): boolean {
  if (host.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) return isPrivateIpv6(ip);
  return isPrivateIpv4(ip);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets as [number, number, number, number];

  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseIpv6Words(ip: string): number[] | null {
  let text = stripIpv6Brackets(ip.trim());
  const zoneIndex = text.indexOf('%');
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex);
  if (!text.includes(':')) return null;

  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.');
    if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)) return null;
    const [a, b, c, d] = octets.map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
    return groups.map((g) => Number.parseInt(g, 16));
  };
  const head = parseGroups(halves[0]!);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = parseGroups(halves[1]!);
  if (!rest) return null;
  const missing = 8 - head.length - rest.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...rest];
}

function embeddedIpv4(words: readonly number[]): string {
  const [, , , , , , high, low] = words as [number, number, number, number, number, number, number, number];
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function isPrivateIpv6(ip: string): boolean {
  const words = parseIpv6Words(ip);
  if (!words) return true;
  const [w0, w1, w2, w3, w4, w5] = words as [number, number, number, number, number, number, number, number];

  const upperZero = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0;
  if (upperZero && w4 === 0 && (w5 === 0 || w5 === 0xffff)) return isPrivateIpv4(embeddedIpv4(words));
  if (upperZero && w4 === 0xffff && w5 === 0) return isPrivateIpv4(embeddedIpv4(words));
  if (w0 === 0x64 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isPrivateIpv4(embeddedIpv4(words));
  }

  if ((w0 & 0xfe00) === 0xfc00) return true;
  if ((w0 & 0xffc0) === 0xfe80) return true;
  return false;
}

export const _internals = { isPrivateIpv4, isPrivateIpv6, looksLikeIp };
