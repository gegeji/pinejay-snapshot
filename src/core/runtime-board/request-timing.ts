import type { IncomingMessage, ServerResponse } from 'node:http';

import { recordPerfSample } from '../../shared/runtime-board/perf-metrics.js';
import {
  createTimingScope,
  runWithTimingScope,
  type RequestTimingScope,
} from '../../shared/runtime-board/request-timing.js';
import { matchRuntimeBoardRoute, type RuntimeBoardRoute } from './routes.js';

const CORE_PREFIX = '/api/runtime-board/';

const CORE_TEMPLATES: Record<RuntimeBoardRoute['kind'], string> = {
  snapshot: 'snapshot',
  modules: 'modules',
  'api-index': 'api-index',
  now: 'now',
  events: 'events',
  issues: 'issues',
  'issue-detail': 'issues/:id',
  'event-chain': 'events/:id/chain',
  'session-drawer': 'sessions/:id',
  'session-conversation': 'sessions/:id/conversation',
  'session-transcript': 'sessions/:id/transcript',
  'session-turns': 'sessions/:id/turns',
  'session-logs': 'sessions/:id/logs',
  'session-usage': 'sessions/:id/usage',
  'session-attachment': 'sessions/:id/attachments/:area/:id/:name',
  'usage-series': 'usage/series',
  'usage-summary': 'usage/summary',
  'task-series': 'tasks',
  'agent-runs': 'agent-groups/:id/runs',
  viewpoints: 'viewpoints',
  'group-configs': 'group-configs',
  'group-config': 'group-configs/:id',
  'groups-list': 'groups',
  'handbook-list': 'handbook',
  'handbook-chapter': 'handbook/:slug',
  'handbook-versions': 'handbook/:slug/versions',
  'handbook-diff': 'handbook/:slug/diff',
  'handbook-document': 'handbook/documents/:collection/:slug',
  'handbook-document-versions': 'handbook/documents/:collection/:slug/versions',
  'handbook-document-diff': 'handbook/documents/:collection/:slug/diff',
  'perf-summary': 'perf/summary',
  deployments: 'deployments',
};

const ID_AFTER = new Set(['sessions', 'issues', 'events', 'group-configs', 'groups']);
const MAX_TEMPLATE_SEGMENTS = 6;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksLikeIdentifier(segment: string): boolean {
  if (/^\d+$/.test(segment)) return true;
  if (UUID.test(segment)) return true;
  if (/^[0-9a-f]{8,}$/i.test(segment)) return true;
  if (/^[A-Za-z]+[-_][0-9a-f]{6,}$/i.test(segment)) return true;
  if (/\d{6,}/.test(segment)) return true;
  return segment.length >= 20 && /^[A-Za-z0-9_-]+$/.test(segment) && /\d/.test(segment);
}

function normalizeSegments(segments: readonly string[], afterIdCollection: boolean): string[] {
  const out: string[] = [];
  let previous = '';
  for (const segment of segments.slice(0, MAX_TEMPLATE_SEGMENTS)) {
    const isId = (afterIdCollection && ID_AFTER.has(previous)) || looksLikeIdentifier(segment);
    out.push(isId ? ':id' : segment);
    previous = segment;
  }
  if (segments.length > MAX_TEMPLATE_SEGMENTS) out.push('*');
  return out;
}

export function routeTemplate(pathname: string, extensionPrefixes: readonly string[] = []): string {
  if (pathname.startsWith(CORE_PREFIX)) {
    let route: RuntimeBoardRoute | null = null;
    try {
      route = matchRuntimeBoardRoute(pathname);
    } catch {}
    if (route) return `${CORE_PREFIX}${CORE_TEMPLATES[route.kind]}`;
  }
  const prefix = extensionPrefixes
    .filter((candidate) => candidate.length > 1 && pathname.startsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
  if (prefix) {
    const head = prefix.replace(/\/+$/, '');
    const rest = pathname.slice(prefix.length).split('/').filter(Boolean);
    const tail = normalizeSegments(rest, false);
    return tail.length ? `${head}/${tail.join('/')}` : head;
  }
  const segments = pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api') {
    if (segments.length === 0) return '/';
    return segments[0] === 'runtime' ? (segments.length > 1 ? '/runtime/*' : '/runtime') : '(other)';
  }
  return `/${normalizeSegments(segments, true).join('/')}`;
}

function statusClass(status: number, completed: boolean): string {
  if (!completed) return 'aborted';
  return `${Math.floor(status / 100)}xx`;
}

function fmt(ms: number): string {
  return (Math.round(ms * 10) / 10).toString();
}

export function serverTimingHeader(scope: RequestTimingScope, startedAt: number): string {
  const parts = [`total;dur=${fmt(performance.now() - startedAt)}`];
  for (const [name, stage] of scope.stages) {
    parts.push(`${name};dur=${fmt(stage.durationMs)}${stage.calls > 1 ? `;desc="x${stage.calls}"` : ''}`);
  }
  for (const [name, result] of scope.caches) parts.push(`cache-${name};desc="${result}"`);
  return parts.join(', ');
}

function pathOf(target: string | undefined): string {
  try {
    return new URL(target ?? '/', 'http://localhost').pathname;
  } catch {
    return '(other)';
  }
}

function chunkBytes(chunk: unknown, encoding: unknown): number {
  if (typeof chunk === 'string')
    return Buffer.byteLength(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  return 0;
}

export interface RequestTimingOptions {
  extensionPrefixes: () => readonly string[];
}

export function instrumentRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: RequestTimingOptions,
  run: () => void,
): void {
  const startedAt = performance.now();
  const scope = createTimingScope();
  let bytes = 0;

  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;

  res.writeHead = ((...args: unknown[]) => {
    if (!res.headersSent) {
      try {
        res.setHeader('Server-Timing', serverTimingHeader(scope, startedAt));
      } catch {}
    }
    return writeHead(...args);
  }) as typeof res.writeHead;
  res.write = ((chunk: unknown, encoding?: unknown, ...rest: unknown[]) => {
    bytes += chunkBytes(chunk, encoding);
    return write(chunk, encoding, ...rest);
  }) as typeof res.write;
  res.end = ((chunk?: unknown, encoding?: unknown, ...rest: unknown[]) => {
    bytes += chunkBytes(chunk, encoding);
    return end(chunk, encoding, ...rest);
  }) as typeof res.end;

  res.once('close', () => {
    const contentType = String(res.getHeader('content-type') ?? '');
    if (/^text\/event-stream\b/i.test(contentType)) return;
    recordPerfSample({
      kind: 'request',
      name: `${req.method ?? 'GET'} ${routeTemplate(pathOf(req.url), options.extensionPrefixes())}`,
      durationMs: performance.now() - startedAt,
      outcome: statusClass(res.statusCode, res.writableFinished),
      bytes,
    });
  });

  runWithTimingScope(scope, run);
}
