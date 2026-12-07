import http from 'node:http';

import {
  DEFAULT_IMAGE_PROVIDER,
  ImageProviderError,
  imageProviders,
  type ImageFetch,
  type ImageGenerateRequest,
  type ImageProvider,
} from './providers.js';

export const IMAGE_GENERATION_PATH = '/image-generation/generate';

export interface ImageGenerationIdentity {
  agentGroupId: string;
  sessionId: string;
}

export interface ImageGenerationHttpDeps {
  resolveBearerIdentity: (bearer: string) => ImageGenerationIdentity | null;
  readSetting: (key: string) => string | undefined;
  providers?: Record<string, ImageProvider>;
  aiFetch?: ImageFetch;
}

function extractBearer(req: http.IncomingMessage): string | null {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim() || null;
  return null;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function createImageGenerationHttpHandler(deps: ImageGenerationHttpDeps): http.RequestListener {
  const resolveBearerIdentity = deps.resolveBearerIdentity;
  const readSetting = deps.readSetting;
  const providers = deps.providers ?? imageProviders;
  return (req, res) => {
    handle(req, res, resolveBearerIdentity, readSetting, providers, deps.aiFetch).catch((err) => {
      try {
        endJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      } catch {}
    });
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  resolveBearerIdentity: ImageGenerationHttpDeps['resolveBearerIdentity'],
  readSetting: (key: string) => string | undefined,
  providers: Record<string, ImageProvider>,
  aiFetch: ImageFetch | undefined,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method !== 'POST' || url.pathname !== IMAGE_GENERATION_PATH) {
    endJson(res, 404, { ok: false, error: 'not-found' });
    return;
  }

  const bearer = extractBearer(req);
  const identity = bearer ? resolveBearerIdentity(bearer) : null;
  if (!identity) {
    endJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  const raw = await readBody(req);
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? null : JSON.parse(raw);
  } catch (err) {
    endJson(res, 400, { ok: false, error: `body-json-parse: ${err instanceof Error ? err.message : String(err)}` });
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    endJson(res, 400, { ok: false, error: 'body-not-object' });
    return;
  }
  const body = parsed as Record<string, unknown>;

  const providerId = typeof body.provider === 'string' && body.provider ? body.provider : DEFAULT_IMAGE_PROVIDER;
  const provider = providers[providerId];
  if (!provider) {
    endJson(res, 400, {
      ok: false,
      error: `unknown provider '${providerId}'. known: ${Object.keys(providers).join(', ')}`,
    });
    return;
  }

  if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
    endJson(res, 400, { ok: false, error: 'prompt is required' });
    return;
  }

  const apiKey = readSetting(provider.envVar);
  if (!apiKey) {
    endJson(res, 500, {
      ok: false,
      error: `credential not configured for provider '${provider.id}': set ${provider.envVar} in .env`,
    });
    return;
  }

  const request: ImageGenerateRequest = {
    prompt: body.prompt,
    size: typeof body.size === 'string' && body.size ? body.size : undefined,
    aspectRatio: typeof body.aspect_ratio === 'string' && body.aspect_ratio ? body.aspect_ratio : undefined,
  };

  try {
    const result = await provider.generate(request, apiKey, aiFetch);
    res.writeHead(200, { 'content-type': result.contentType, 'x-image-provider': provider.id });
    res.end(result.bytes);
  } catch (err) {
    const message = err instanceof ImageProviderError || err instanceof Error ? err.message : String(err);
    endJson(res, 502, { ok: false, error: message });
  }
}
