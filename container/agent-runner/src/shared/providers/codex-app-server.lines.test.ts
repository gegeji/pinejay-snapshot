import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';

import { describe, it, expect } from 'bun:test';

import { killCodexAppServer, readJsonLines, sendCodexRequest, spawnCodexAppServer } from './codex-app-server.js';

const SEPARATED = 'before middle after';

function collect(chunks: Array<string | Buffer>): Promise<string[]> {
  const input = new PassThrough();
  const lines: string[] = [];
  readJsonLines(input, (line) => lines.push(line));
  return new Promise((resolve) => {
    input.on('end', () => resolve(lines));
    for (const chunk of chunks) input.write(chunk);
    input.end();
  });
}

describe('readJsonLines', () => {
  it('keeps U+2028 and U+2029 inside a message', async () => {
    const message = JSON.stringify({ id: 1, result: { text: SEPARATED } });
    const lines = await collect([`${message}\n`]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).result.text).toBe(SEPARATED);
  });

  it('joins a message split across chunks, including inside a multi-byte character', async () => {
    const bytes = Buffer.from(`${JSON.stringify({ id: 2, result: { text: SEPARATED } })}\n{"id":3}\n`, 'utf8');
    const cut = bytes.indexOf(Buffer.from(' ', 'utf8')) + 1;
    const lines = await collect([bytes.subarray(0, cut), bytes.subarray(cut)]);
    expect(lines.map((line) => JSON.parse(line).id)).toEqual([2, 3]);
    expect(JSON.parse(lines[0]).result.text).toBe(SEPARATED);
  });

  it('drops a trailing carriage return and delivers an unterminated last line at end', async () => {
    expect(await collect(['{"id":4}\r\n{"id":5}'])).toEqual(['{"id":4}', '{"id":5}']);
  });

  it('stops delivering after close', async () => {
    const input = new PassThrough();
    const lines: string[] = [];
    const reader = readJsonLines(input, (line) => lines.push(line));
    input.write('{"id":6}\n');
    await new Promise((resolve) => setImmediate(resolve));
    reader.close();
    input.write('{"id":7}\n');
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toEqual(['{"id":6}']);
  });
});

describe('spawnCodexAppServer', () => {
  it('resolves a request whose response text holds U+2028 and U+2029', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-lines-'));
    const bin = path.join(dir, 'codex');
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env bun
for await (const chunk of process.stdin) {
  for (const line of chunk.toString().split('\\n')) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    process.stdout.write(JSON.stringify({ id: m.id, result: { text: ${JSON.stringify(SEPARATED)} } }) + '\\n');
  }
}
`,
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
    const server = spawnCodexAppServer();
    try {
      const response = await sendCodexRequest(server, 'thread/resume', { threadId: 't' }, 5_000);
      expect((response.result as { text: string }).text).toBe(SEPARATED);
    } finally {
      killCodexAppServer(server);
      process.env.PATH = savedPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
