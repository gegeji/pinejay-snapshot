import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { clampInt } from '../../core/util/clamp.js';
import { deriveHostUrl } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { defineTool, err, ok } from './types.js';

const DEFAULT_HOST_VIDEO_TRANSCRIPTION_URL = 'http://host.docker.internal:3001/video-transcription';

function videoBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL', DEFAULT_HOST_VIDEO_TRANSCRIPTION_URL, (url) => {
    url.pathname = '/video-transcription';
    url.search = '';
    url.hash = '';
  });
}

function videoUrl(path: string, params: Record<string, string | number> = {}): string {
  const base = videoBaseUrl().replace(/\/+$/, '');
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.toString();
}

function hostAuthorization(): Record<string, string> {
  const bearer = process.env.NANOCLAW_VIDEO_TRANSCRIPTION_BEARER;
  if (!bearer) throw new Error('Host video transcription authentication is unavailable');
  return { authorization: `Bearer ${bearer}` };
}

async function postJson(path: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(videoUrl(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...hostAuthorization() },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`host video transcription endpoint returned HTTP ${res.status} for ${path}`);
  return res.json();
}

async function getJson(path: string, params: Record<string, string | number> = {}): Promise<unknown> {
  const res = await fetch(videoUrl(path, params), { headers: hostAuthorization() });
  if (res.status === 404) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (typeof body?.error === 'string') throw new Error(body.error);
  }
  if (!res.ok) throw new Error(`host video transcription endpoint returned HTTP ${res.status} for ${path}`);
  return res.json();
}

async function runRead(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation();
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}

const transcribeVideoInput = z.object({
  url: z
    .string()
    .describe(
      'Bilibili BV id, Bilibili video URL, Bilibili bangumi episode URL (/bangumi/play/ep...), b23.tv share link, or YouTube video URL (long form youtube.com/watch?v=… or short form youtu.be/…).',
    ),
  language: z.enum(['ja', 'zh', 'en', 'auto']).optional().describe('Speech language; default auto'),
  return_text_if_small: z.boolean().optional().describe('Return transcript text directly when short; default true'),
});

const getVideoTranscriptionJobInput = z.object({
  job_id: z.string().describe('Job id returned by transcribe_video'),
});

const readVideoTranscriptInput = z.object({
  transcript_id: z.string(),
  offset: z.number().optional().describe('Character offset; default 0'),
  limit: z.number().optional().describe('Max characters to return; default/max 12000'),
  format: z.enum(['text', 'srt', 'json']).optional().describe('Transcript file format; default text'),
});

export type TranscribeVideoInput = z.infer<typeof transcribeVideoInput>;
export type GetVideoTranscriptionJobInput = z.infer<typeof getVideoTranscriptionJobInput>;
export type ReadVideoTranscriptInput = z.infer<typeof readVideoTranscriptInput>;

export async function handleTranscribeVideo(args: TranscribeVideoInput): Promise<CallToolResult> {
  if (!args.url) return err('url is required and must be a string');
  const body: Record<string, unknown> = { url: args.url };
  if (args.language) body.language = args.language;
  if (args.return_text_if_small !== undefined) body.return_text_if_small = args.return_text_if_small;
  return runRead(async () => ok(JSON.stringify(await postJson('/transcribe', body))));
}

export async function handleGetVideoTranscriptionJob(args: GetVideoTranscriptionJobInput): Promise<CallToolResult> {
  if (!args.job_id) return err('job_id is required and must be a string');
  const jobId = args.job_id;
  return runRead(async () => ok(JSON.stringify(await getJson(`/jobs/${encodeURIComponent(jobId)}`))));
}

export async function handleReadVideoTranscript(args: ReadVideoTranscriptInput): Promise<CallToolResult> {
  if (!args.transcript_id) return err('transcript_id is required and must be a string');
  const transcriptId = args.transcript_id;
  const params = {
    format: args.format ?? 'text',
    offset: clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    limit: clampInt(args.limit, 12000, 1, 12000),
  };
  return runRead(async () =>
    ok(JSON.stringify(await getJson(`/transcripts/${encodeURIComponent(transcriptId)}`, params))),
  );
}

const transcribeVideo = defineTool({
  name: 'transcribe_video',
  description:
    'Start or reuse a host-side video transcription job. Supports Bilibili (BV id, www.bilibili.com/video, www.bilibili.com/bangumi/play/ep..., b23.tv share links) and YouTube (youtube.com/watch, youtu.be share links, /shorts, /embed, /live). The Host transcribes with Gemini; paid Bilibili episodes need a cookie file configured on the Host. Try this tool before anonymous page research when the user asks for a transcript. If the response is queued or running, wait and poll get_video_transcription_job; do not claim to have analyzed the video until a ready transcript is returned. Do not spawn subagents for transcription.',
  input: transcribeVideoInput,
  handler: handleTranscribeVideo,
});

const getVideoTranscriptionJob = defineTool({
  name: 'get_video_transcription_job',
  description:
    'Poll a host-side video transcription job until it returns ready or failed. Wait poll_after_sec between polls.',
  input: getVideoTranscriptionJobInput,
  handler: handleGetVideoTranscriptionJob,
});

const readVideoTranscript = defineTool({
  name: 'read_video_transcript',
  description:
    'Read a ready transcript by transcript_id. For long transcripts, read chunks progressively and summarize from the transcript, not from assumptions about the video.',
  input: readVideoTranscriptInput,
  handler: handleReadVideoTranscript,
});

registerModuleTools('video-transcription', 'video-transcription', [
  transcribeVideo,
  getVideoTranscriptionJob,
  readVideoTranscript,
]);
