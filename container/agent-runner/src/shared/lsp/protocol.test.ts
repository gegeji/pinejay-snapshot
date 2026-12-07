import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect } from 'bun:test';

import { drainLspFrames, LspClient } from './protocol.js';
import { resolveServerCommand } from './servers.js';

function frame(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`, 'utf8');
}

describe('drainLspFrames', () => {
  it('parses a single complete frame', () => {
    const buf = frame({ jsonrpc: '2.0', id: 1, result: 'ok' });
    const { messages, rest } = drainLspFrames(buf);
    expect<unknown>(messages).toEqual([{ jsonrpc: '2.0', id: 1, result: 'ok' }]);
    expect(rest.length).toBe(0);
  });

  it('parses multiple frames buffered together', () => {
    const buf = Buffer.concat([frame({ id: 1 }), frame({ id: 2 }), frame({ id: 3 })]);
    const { messages, rest } = drainLspFrames(buf);
    expect(messages.map((m) => (m as { id: number }).id)).toEqual([1, 2, 3]);
    expect(rest.length).toBe(0);
  });

  it('buffers an incomplete trailing frame for the next chunk', () => {
    const full = frame({ id: 1, method: 'textDocument/publishDiagnostics' });
    const cut = full.subarray(0, full.length - 5);
    const { messages, rest } = drainLspFrames(cut);
    expect(messages).toEqual([]);
    expect(rest.length).toBe(cut.length);
    const remainder = full.subarray(full.length - 5);
    const second = drainLspFrames(Buffer.concat([rest, remainder]));
    expect(second.messages).toEqual([{ id: 1, method: 'textDocument/publishDiagnostics' }]);
  });

  it('buffers a header split across chunks', () => {
    const full = frame({ id: 42 });
    const headerEnd = full.indexOf('\r\n\r\n') + 2;
    const { messages, rest } = drainLspFrames(full.subarray(0, headerEnd));
    expect(messages).toEqual([]);
    const second = drainLspFrames(Buffer.concat([rest, full.subarray(headerEnd)]));
    expect(second.messages).toEqual([{ id: 42 }]);
  });

  it('skips a malformed header instead of wedging the parser', () => {
    const bad = Buffer.from('Not-A-Header: nope\r\n\r\n', 'utf8');
    const good = frame({ id: 7 });
    const { messages } = drainLspFrames(Buffer.concat([bad, good]));
    expect(messages).toEqual([{ id: 7 }]);
  });

  it('skips an unparsable JSON body without crashing', () => {
    const brokenJson = '{not valid json';
    const broken = Buffer.from(`Content-Length: ${Buffer.byteLength(brokenJson)}\r\n\r\n${brokenJson}`, 'utf8');
    const good = frame({ id: 9 });
    const { messages } = drainLspFrames(Buffer.concat([broken, good]));
    expect(messages).toEqual([{ id: 9 }]);
  });
});

describe('LspClient (real TypeScript 7 native LSP subprocess)', () => {
  it('initializes and reports diagnostics for a file opened with a type error', async () => {
    const resolved = resolveServerCommand('typescript', import.meta.dir);
    expect(resolved).not.toBeNull();
    if (!resolved) return;
    expect(resolved.diagnosticsTransport).toBe('pull');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-client-test-'));
    const filePath = path.join(root, 'bad.ts');
    fs.writeFileSync(filePath, 'const x: number = "hello";\n');

    const client = new LspClient(resolved.command, resolved.args, root);
    try {
      const rootUri = `file://${root}`;
      await client.request(
        'initialize',
        {
          processId: process.pid,
          rootUri,
          capabilities: {
            textDocument: {
              publishDiagnostics: { relatedInformation: true },
              diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
            },
          },
          workspaceFolders: [{ uri: rootUri, name: 'ws' }],
        },
        10_000,
      );
      client.notify('initialized', {});

      const uri = `file://${filePath}`;
      client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: 'typescript', version: 1, text: fs.readFileSync(filePath, 'utf8') },
      });
      const diagnostics = await client.pullDocumentDiagnostics(uri, 10_000);
      expect(diagnostics).not.toBeNull();
      expect(diagnostics!.length).toBeGreaterThan(0);
      expect(diagnostics![0].message).toContain('not assignable');
    } finally {
      client.kill();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('resolves null when a legacy push diagnostic does not arrive before the timeout', async () => {
    const resolved = resolveServerCommand('typescript', import.meta.dir);
    expect(resolved).not.toBeNull();
    if (!resolved) return;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-client-timeout-'));
    const client = new LspClient(resolved.command, resolved.args, root);
    try {
      const result = await client.waitForNextDiagnostics(`file://${root}/never-opened.ts`, 200);
      expect(result).toBeNull();
    } finally {
      client.kill();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);
});
