import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { wordbankTools, wordbankToolsForEnv } from './wordbank.js';

describe('wordbank tools', () => {
  it('are offered only where the Host gave the service address', () => {
    expect(wordbankToolsForEnv({})).toEqual([]);
    expect(
      wordbankToolsForEnv({ NANOCLAW_HOST_WORDBANK_URL: 'http://gw:3001/wordbank' }).map((tool) => tool.tool.name),
    ).toEqual([
      'wordbank_lookup',
      'wordbank_find_source',
      'wordbank_note',
      'wordbank_read_discussion',
      'wordbank_backfill_done',
    ]);
  });

  it('forwards a batch to the Host as it is and returns the Host refusal', async () => {
    const seen: { url: string; auth: string; body: unknown }[] = [];
    const host = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', auth: String(req.headers.authorization), body: JSON.parse(raw) });
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ ok: false, error: 'The basis message was not sent by the owner', code: 'basis-rejected' }),
        );
      });
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    const previous = { url: process.env.NANOCLAW_HOST_WORDBANK_URL, bearer: process.env.NANOCLAW_HOST_SERVICE_BEARER };
    process.env.NANOCLAW_HOST_WORDBANK_URL = `http://127.0.0.1:${(host.address() as AddressInfo).port}/wordbank`;
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'bearer-1';
    try {
      const note = wordbankTools.find((tool) => tool.tool.name === 'wordbank_note')!;
      const args = {
        basis: { messageId: 4, kind: 'agreed' },
        entries: [
          {
            expression: 'fall through',
            language: 'en',
            topic: 'general',
            meaning: '落空',
            source: { kind: 'conversation', seq: 4 },
            askedSeq: 4,
          },
        ],
      };
      const result = await note.handler(args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('not sent by the owner (basis-rejected)');
      expect(seen).toEqual([{ url: '/wordbank/note', auth: 'Bearer bearer-1', body: args }]);
    } finally {
      for (const [key, value] of [
        ['NANOCLAW_HOST_WORDBANK_URL', previous.url],
        ['NANOCLAW_HOST_SERVICE_BEARER', previous.bearer],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await new Promise<void>((resolve) => host.close(() => resolve()));
    }
  });
});
