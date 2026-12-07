import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { composeHostExtensions } from '../../core/extension-runtime/compose.js';
import { videoTranscriptionHostExtension } from './extension.js';

const servers: http.Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    server.close();
    await once(server, 'close');
  }
});

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe('video transcription extension', () => {
  it('binds the bridge before its job manager starts and serves jobs once the service has started', async () => {
    vi.stubEnv(
      'NANOCLAW_VIDEO_TRANSCRIPTION_CACHE_DIR',
      fs.mkdtempSync(path.join(os.tmpdir(), 'video-transcription-extension-')),
    );
    const runtime = composeHostExtensions([videoTranscriptionHostExtension]);
    const [{ service: bridge }] = runtime.containerServices;
    const [{ service: jobs }] = runtime.services;
    const base = await listen(
      bridge.createHandler({
        resolveBearerIdentity: (bearer) => (bearer === 'good' ? { agentGroupId: 'g', sessionId: 's' } : null),
      }),
    );
    const get = (bearer: string) =>
      fetch(`${base}/video-transcription/jobs/missing`, { headers: { authorization: `Bearer ${bearer}` } });

    expect((await get('other')).status).toBe(403);
    const early = await get('good');
    expect(early.status).toBe(500);
    expect(await early.json()).toEqual({ error: 'Video transcription job manager has not started' });

    const handle = await jobs.start({ rehearsal: false });
    expect((await get('good')).status).toBe(200);

    jobs.seal?.(handle);
    await jobs.stop?.(handle);
  });
});
