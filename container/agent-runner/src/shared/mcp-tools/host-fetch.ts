export function deriveHostUrl(
  overrideEnvVar: string,
  defaultUrl: string,
  configure: (url: URL) => void,
  postProcess?: (resolved: string) => string,
): string {
  const override = process.env[overrideEnvVar];
  if (override) return override;
  if (process.env.ANTHROPIC_BASE_URL) {
    try {
      const url = new URL(process.env.ANTHROPIC_BASE_URL);
      configure(url);
      const resolved = url.toString();
      return postProcess ? postProcess(resolved) : resolved;
    } catch {
      return defaultUrl;
    }
  }
  return defaultUrl;
}

const DEFAULT_HOST_FEED_URL = 'http://host.docker.internal:3001/feed';

export function feedBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_FEED_URL', DEFAULT_HOST_FEED_URL, (url) => {
    url.pathname = '/feed';
    url.search = '';
    url.hash = '';
  });
}

export function feedUrl(path: string, params: Record<string, string | number>): string {
  const base = feedBaseUrl().replace(/\/+$/, '');
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function hostServiceAuthorization(): Record<string, string> {
  const bearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
  return bearer ? { authorization: `Bearer ${bearer}` } : {};
}

export async function getJson(path: string, params: Record<string, string | number>): Promise<unknown> {
  const url = feedUrl(path, params);
  const res = await fetch(url, { headers: hostServiceAuthorization() });
  if (!res.ok) {
    throw new Error(`host feed endpoint returned HTTP ${res.status} for ${path}`);
  }
  return res.json();
}
export async function getEmailJson(params: Record<string, string | number>): Promise<unknown> {
  if (!process.env.NANOCLAW_HOST_EMAIL_URL) return getJson('/email-items', params);
  const url = new URL(process.env.NANOCLAW_HOST_EMAIL_URL.replace(/\/+$/, '') + '/items');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetch(url, { headers: hostServiceAuthorization() });
  if (!response.ok) throw new Error(`Email source HTTP ${response.status}`);
  return response.json();
}

export async function getEmailServiceJson(
  path: string,
  params: Record<string, string | number>,
): Promise<{ status: number; body: unknown }> {
  const base = process.env.NANOCLAW_HOST_EMAIL_URL;
  if (!base) throw new Error('Email is not available to this agent group');
  const url = new URL(base.replace(/\/+$/, '') + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetch(url, { headers: hostServiceAuthorization() });
  return { status: response.status, body: await response.json().catch(() => null) };
}

export type EmailDigestCheckResult =
  { ok: true } | { ok: false; error: string; issues: string[]; alreadyDisposed: boolean };

export async function checkEmailDigest(payload: Record<string, unknown>): Promise<EmailDigestCheckResult | null> {
  if (!process.env.NANOCLAW_HOST_EMAIL_URL) return null;
  const response = await fetch(process.env.NANOCLAW_HOST_EMAIL_URL.replace(/\/+$/, '') + '/digest/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...hostServiceAuthorization() },
    body: JSON.stringify(payload),
  });
  const body = (await response.json()) as { ok?: boolean; error?: string; issues?: unknown; alreadyDisposed?: unknown };
  if (!response.ok) throw new Error(`Email digest check HTTP ${response.status}: ${body.error ?? ''}`);
  if (body.ok === true) return { ok: true };
  return {
    ok: false,
    error: String(body.error ?? 'rejected'),
    issues: Array.isArray(body.issues) ? body.issues.map(String) : [],
    alreadyDisposed: body.alreadyDisposed === true,
  };
}

const DEFAULT_HOST_CHRONICLE_URL = 'http://host.docker.internal:3001/chronicle';

export function chronicleBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_CHRONICLE_URL', DEFAULT_HOST_CHRONICLE_URL, (url) => {
    url.pathname = '/chronicle';
    url.search = '';
    url.hash = '';
  });
}

export async function postJson(
  baseUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const base = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return res.json();
}
