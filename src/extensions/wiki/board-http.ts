import type http from 'node:http';

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';

export const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WRITE_BODY = 64 * 1024;

export function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_WRITE_BODY,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        resolve(
          value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null,
        );
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

export function writerOf(context: BoardRouteContext): string | null {
  if (context.listener === 'local') return context.actorId || 'local-operator';
  return context.websiteSession?.humanSession ? context.websiteSession.username : null;
}
