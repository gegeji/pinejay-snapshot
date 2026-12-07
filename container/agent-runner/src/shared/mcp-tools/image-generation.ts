import fs from 'node:fs';
import path from 'node:path';

import { newId } from '@shared/ids.js';
import { sendFile } from './core.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err } from './types.js';

const DEFAULT_HOST_IMAGE_GENERATION_URL = 'http://host.docker.internal:3001/image-generation';

const KNOWN_PROVIDERS = ['openai', 'stability'] as const;
type KnownProvider = (typeof KNOWN_PROVIDERS)[number];

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|webp|gif)$/i;

export function sanitizeFilename(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const base = path.basename(raw);
  return SAFE_FILENAME_RE.test(base) ? base : fallback;
}

function imageGenerationUrl(): string {
  const base = process.env.NANOCLAW_HOST_IMAGE_GENERATION_URL || DEFAULT_HOST_IMAGE_GENERATION_URL;
  return `${base.replace(/\/+$/, '')}/generate`;
}

interface GenerateResponseError {
  ok: false;
  error: string;
}

async function requestImage(
  provider: KnownProvider,
  prompt: string,
  size: string | undefined,
  aspectRatio: string | undefined,
): Promise<{ bytes: Buffer; contentType: string } | { error: string }> {
  const body: Record<string, unknown> = { provider, prompt };
  if (size) body.size = size;
  if (aspectRatio) body.aspect_ratio = aspectRatio;

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const bearer = process.env.NANOCLAW_IMAGE_GENERATION_BEARER;
  if (bearer) headers.authorization = `Bearer ${bearer}`;

  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(imageGenerationUrl(), { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (e) {
    return { error: `host image generation service unreachable: ${(e as Error).message}` };
  }

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const parsed = (await res.json()) as GenerateResponseError;
      if (parsed?.error) message = parsed.error;
    } catch {}
    return { error: message };
  }

  const contentType = res.headers.get('content-type') || 'image/png';
  const arrayBuffer = await res.arrayBuffer();
  if (arrayBuffer.byteLength === 0) return { error: 'image generation returned an empty response' };
  return { bytes: Buffer.from(arrayBuffer), contentType };
}

export const imageGenerate = defineTool({
  name: 'image_generate',
  description:
    'Generate an image from a text prompt and deliver it to the user in one step (no separate send_file call ' +
    'needed). Host-owned: the real provider API key never enters the container. Default provider is OpenAI ' +
    '(gpt-image-1); pass provider="stability" to use Stability AI (Stable Image Core) instead. If the requested ' +
    'provider is not configured on the host, the error names the .env key to ask the operator to set.',
  input: z.object({
    prompt: z.string().describe('Text description of the desired image.'),
    provider: z.enum(KNOWN_PROVIDERS).optional().describe('Image provider. Default: openai.'),
    size: z
      .string()
      .optional()
      .describe(
        'OpenAI only: one of 1024x1024, 1536x1024 (landscape), 1024x1536 (portrait), auto. Default 1024x1024. Ignored by stability — use aspect_ratio instead.',
      ),
    aspect_ratio: z
      .string()
      .optional()
      .describe('Stability only: e.g. "1:1", "16:9", "9:16". Default 1:1. Ignored by openai.'),
    to: z.string().optional().describe('Destination name. Optional if you have only one destination.'),
    text: z.string().optional().describe('Optional accompanying message.'),
    filename: z.string().optional().describe('Display filename (default: generated-image-<id>.png).'),
  }),
  async handler(args) {
    const prompt = args.prompt.trim();
    if (!prompt) return err('prompt is required');

    const providerArg = args.provider ?? 'openai';
    const size = args.size || undefined;
    const aspectRatio = args.aspect_ratio || undefined;

    const result = await requestImage(providerArg, prompt, size, aspectRatio);
    if ('error' in result) return err(`image generation failed (${providerArg}): ${result.error}`);

    const id = newId('img');
    const ext = result.contentType.includes('jpeg') ? 'jpg' : result.contentType.includes('webp') ? 'webp' : 'png';
    const filename = sanitizeFilename(args.filename, `generated-image-${id}.${ext}`);
    const dir = path.resolve('/workspace/agent/generated-images');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, filename);
    if (path.dirname(filePath) !== dir) return err(`invalid filename: ${String(args.filename)}`);
    fs.writeFileSync(filePath, result.bytes);

    log(`image_generate: ${providerArg} → ${filePath} (${result.bytes.length} bytes)`);

    return sendFile.handler({ path: filePath, to: args.to, text: args.text, filename });
  },
});

registerModuleTools('image-generation', 'image-generation', [imageGenerate]);
