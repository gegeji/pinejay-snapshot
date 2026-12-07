import type { ServerResponse } from 'http';

import { realtimeHub, type RealtimeHub, type RtTopic } from './realtime-hub.js';

const SESSION_STREAM_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/stream$/;

export function matchRuntimeBoardStreamTopic(pathname: string): RtTopic | null {
  if (pathname === '/api/runtime-board/stream') return 'board';
  const m = SESSION_STREAM_RE.exec(pathname);
  if (m) return `session:${decodeURIComponent(m[1])}`;
  return null;
}

export function handleRuntimeBoardStreamRoute(
  topic: RtTopic,
  res: ServerResponse,
  hub: RealtimeHub = realtimeHub,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  const unsubscribe = hub.subscribeSse(topic, res);
  res.on('close', unsubscribe);
}
