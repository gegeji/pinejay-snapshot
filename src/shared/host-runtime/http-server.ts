import type { Server } from 'http';

export const DEFAULT_HTTP_CLOSE_TIMEOUT_MS = 5_000;

export function closeHttpServer(server: Server, timeoutMs: number = DEFAULT_HTTP_CLOSE_TIMEOUT_MS): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new Error('HTTP close timeout must be a positive finite number'));
  }
  if (!server.listening) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    };
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      finish(new Error(`HTTP server close timed out after ${timeoutMs} ms; forced remaining connections closed`));
    }, timeoutMs);

    server.close((error) => finish(error));
  });
}
