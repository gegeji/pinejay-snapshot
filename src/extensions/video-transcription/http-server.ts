import http from 'node:http';

import { assertPublicHost, SafeFetchError } from '../../shared/util/safe-fetch.js';
import { isBareBilibiliVideoId } from './bilibili.js';
import { VideoTranscriptUnavailableError } from './job-manager.js';
import { VIDEO_TRANSCRIPTION_DEFAULT_READ_LIMIT, type VideoTranscriptFormat } from './types.js';

export interface VideoTranscriptionHttpManager {
  submit(url: string, options: Record<string, unknown>, agentGroupId: string): Promise<unknown>;
  getJob(jobId: string, agentGroupId: string): unknown;
  readTranscript(
    transcriptId: string,
    input: { format?: VideoTranscriptFormat; offset?: number; limit?: number },
    agentGroupId: string,
  ): unknown;
}

export function createVideoTranscriptionHttpHandler(
  manager: VideoTranscriptionHttpManager,
  resolveBearerIdentity: (bearer: string) => { readonly agentGroupId: string } | null,
): http.RequestListener {
  return (req, res) => {
    const identity = resolveBearerIdentity(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!identity) {
      endJson(res, 403, { error: 'forbidden' });
      return;
    }
    void handle(req, res, manager, identity.agentGroupId).catch((err) => {
      if (err instanceof VideoTranscriptUnavailableError) {
        endJson(res, 404, { error: err.message });
        return;
      }
      endJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  manager: VideoTranscriptionHttpManager,
  agentGroupId: string,
): Promise<void> {
  if (!req.url) {
    endJson(res, 400, { error: 'missing url' });
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/video-transcription/transcribe') {
    if (req.method !== 'POST') {
      endJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJson(req);
    if (!body || typeof body.url !== 'string') {
      endJson(res, 400, { error: 'url is required' });
      return;
    }
    if (!isBareBilibiliVideoId(body.url)) {
      try {
        await assertPublicHost(body.url);
      } catch (err) {
        if (err instanceof SafeFetchError) {
          endJson(res, 400, { error: 'unsupported_url', reason: err.reason, message: err.message });
          return;
        }
        throw err;
      }
    }
    endJson(res, 200, await manager.submit(body.url, body, agentGroupId));
    return;
  }

  const jobMatch = url.pathname.match(/^\/video-transcription\/jobs\/([^/]+)$/);
  if (jobMatch) {
    if (req.method !== 'GET') {
      endJson(res, 405, { error: 'method not allowed' });
      return;
    }
    endJson(res, 200, manager.getJob(decodeURIComponent(jobMatch[1]), agentGroupId));
    return;
  }

  const transcriptMatch = url.pathname.match(/^\/video-transcription\/transcripts\/([^/]+)$/);
  if (transcriptMatch) {
    if (req.method !== 'GET') {
      endJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const format = parseFormat(url.searchParams.get('format'));
    const offset = parseNonNegativeInt(url.searchParams.get('offset'), 0);
    const limit = parseNonNegativeInt(url.searchParams.get('limit'), VIDEO_TRANSCRIPTION_DEFAULT_READ_LIMIT);
    endJson(
      res,
      200,
      manager.readTranscript(decodeURIComponent(transcriptMatch[1]), { format, offset, limit }, agentGroupId),
    );
    return;
  }

  endJson(res, 404, { error: 'not found' });
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  try {
    const raw = Buffer.concat(chunks).toString('utf8') || '{}';
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseFormat(raw: string | null): VideoTranscriptFormat {
  return raw === 'srt' || raw === 'json' || raw === 'text' ? raw : 'text';
}

function parseNonNegativeInt(raw: string | null, fallback: number): number {
  const value = raw === null ? NaN : Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
