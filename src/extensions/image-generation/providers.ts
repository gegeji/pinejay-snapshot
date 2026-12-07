export class ImageProviderError extends Error {}

export interface ImageGenerateRequest {
  prompt: string;
  size?: string;
  aspectRatio?: string;
}

export interface ImageGenerateResult {
  bytes: Buffer;
  contentType: string;
}

export type ImageFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<Response>;

export interface ImageProvider {
  id: string;
  label: string;
  envVar: string;
  generate(req: ImageGenerateRequest, apiKey: string, aiFetch?: ImageFetch): Promise<ImageGenerateResult>;
}

const OPENAI_IMAGES_URL = 'https://api.openai.com/v1/images/generations';

async function generateOpenAi(
  req: ImageGenerateRequest,
  apiKey: string,
  aiFetch: ImageFetch = fetch,
): Promise<ImageGenerateResult> {
  const body = {
    model: 'gpt-image-1',
    prompt: req.prompt,
    size: req.size ?? '1024x1024',
    n: 1,
  };
  const res = await aiFetch(OPENAI_IMAGES_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new ImageProviderError(`openai images API returned HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  let parsed: { data?: Array<{ b64_json?: string }> };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ImageProviderError('openai images API returned non-JSON response');
  }
  const b64 = parsed.data?.[0]?.b64_json;
  if (!b64) throw new ImageProviderError('openai images API response missing data[0].b64_json');
  return { bytes: Buffer.from(b64, 'base64'), contentType: 'image/png' };
}

const STABILITY_CORE_URL = 'https://api.stability.ai/v2beta/stable-image/generate/core';

async function generateStability(req: ImageGenerateRequest, apiKey: string): Promise<ImageGenerateResult> {
  const form = new FormData();
  form.set('prompt', req.prompt);
  form.set('output_format', 'png');
  if (req.aspectRatio) form.set('aspect_ratio', req.aspectRatio);

  const res = await fetch(STABILITY_CORE_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'image/*' },
    body: form,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new ImageProviderError(`stability images API returned HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  if (arrayBuffer.byteLength === 0) throw new ImageProviderError('stability images API returned an empty image');
  return { bytes: Buffer.from(arrayBuffer), contentType: 'image/png' };
}

export const DEFAULT_IMAGE_PROVIDER = 'openai';

export const imageProviders: Record<string, ImageProvider> = {
  openai: {
    id: 'openai',
    label: 'OpenAI (gpt-image-1)',
    envVar: 'OPENAI_IMAGE_API_KEY',
    generate: generateOpenAi,
  },
  stability: {
    id: 'stability',
    label: 'Stability AI (Stable Image Core)',
    envVar: 'STABILITY_API_KEY',
    generate: generateStability,
  },
};
