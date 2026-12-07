import https from 'https';

export const AI_EGRESS_DOMAINS = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
  'openai.com',
  'chatgpt.com',
  'oaistatic.com',
  'oaiusercontent.com',
  'texttospeech.googleapis.com',
  'aiplatform.googleapis.com',
  'oauth2.googleapis.com',
] as const;

export const AI_EGRESS_PINNED_HOSTS = [
  'api.anthropic.com',
  'console.anthropic.com',
  'statsig.anthropic.com',
  'mcp-proxy.anthropic.com',
  'claude.ai',
  'downloads.claude.ai',
  'platform.claude.com',
  'chatgpt.com',
  'ab.chatgpt.com',
  'api.openai.com',
  'auth.openai.com',
] as const;

// Node added the `proxyEnv` agent option in 24.5. An older Node accepts the
// option object and ignores it, which would send traffic direct while the
// operator believes it is proxied, so refuse instead.
const MIN_PROXY_ENV_NODE: readonly [number, number] = [24, 5];

const REGIONAL_AIPLATFORM_HOST = /^[a-z0-9]+(?:-[a-z0-9]+)*-aiplatform\.googleapis\.com$/;

export function isAiEgressHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (REGIONAL_AIPLATFORM_HOST.test(host)) return true;
  return AI_EGRESS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function parseAiEgressProxy(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (err) {
    throw new Error(`NANOCLAW_AI_EGRESS_PROXY is not a URL: ${raw}`, { cause: err });
  }
  if (url.protocol !== 'http:' || !url.port) {
    throw new Error(`NANOCLAW_AI_EGRESS_PROXY must be http://host:port (mihomo mixed port): ${raw}`);
  }
  return url;
}

export function assertNodeSupportsProxyEnv(version: string = process.versions.node): void {
  const [major, minor] = version.split('.').map((part) => parseInt(part, 10));
  const [minMajor, minMinor] = MIN_PROXY_ENV_NODE;
  if (major > minMajor || (major === minMajor && minor >= minMinor)) return;
  throw new Error(
    `NANOCLAW_AI_EGRESS_PROXY needs Node ${minMajor}.${minMinor}+ (https.Agent proxyEnv); running ${version}`,
  );
}

export function validateAiEgressConfig(proxy: string | undefined): void {
  if (!proxy) return;
  parseAiEgressProxy(proxy);
  assertNodeSupportsProxyEnv();
}

const agents = new Map<string, https.Agent>();

export function aiEgressAgentFor(url: URL, proxy: string | undefined): https.Agent | undefined {
  if (!proxy || url.protocol !== 'https:' || !isAiEgressHost(url.hostname)) return undefined;
  let agent = agents.get(proxy);
  if (!agent) {
    assertNodeSupportsProxyEnv();
    agent = new https.Agent({ keepAlive: true, proxyEnv: { HTTPS_PROXY: parseAiEgressProxy(proxy).href } });
    agents.set(proxy, agent);
  }
  return agent;
}

export function aiEgressContainerEnv(proxyHost: string, proxy: string | undefined): string[] {
  if (!proxy) return [];
  const port = parseAiEgressProxy(proxy).port;
  const proxyUrl = `http://${proxyHost}:${port}`;
  const noProxy = [proxyHost, 'localhost', '127.0.0.1', '::1'].join(',');
  return [
    `HTTPS_PROXY=${proxyUrl}`,
    `https_proxy=${proxyUrl}`,
    `HTTP_PROXY=${proxyUrl}`,
    `http_proxy=${proxyUrl}`,
    `NO_PROXY=${noProxy}`,
    `no_proxy=${noProxy}`,
  ];
}

export function aiEgressHostPinArgs(proxy: string | undefined): string[] {
  if (!proxy) return [];
  return AI_EGRESS_PINNED_HOSTS.map((host) => `--add-host=${host}:0.0.0.0`);
}

export interface AiEgressFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export async function aiEgressFetch(
  input: string,
  init: AiEgressFetchInit,
  proxy: string | undefined,
): Promise<Response> {
  const url = new URL(input);
  const agent = aiEgressAgentFor(url, proxy);
  if (!agent) return fetch(input, init);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: init.method ?? 'GET', headers: init.headers, agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
          else if (value !== undefined) headers.set(key, value);
        }
        const status = res.statusCode ?? 502;
        // Response accepts only statuses 200 to 599 and rejects a body on null-body statuses.
        if (status < 200 || status > 599) {
          reject(new Error(`AI egress: ${url.host} answered with unsupported HTTP status ${status}`));
          return;
        }
        const body = [204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
        resolve(new Response(body, { status, headers }));
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
