import { describe, expect, it, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const mockStep = vi.fn();
vi.mock('../logs.js', () => ({
  step: (...args: unknown[]) => mockStep(...args),
}));

import {
  RawStatusLogRedactor,
  StatusStream,
  summariseTerminalFields,
  writeStepEntry,
  dumpTranscriptOnFailure,
  spawnStatusCommand,
  stopFailed,
  type Block,
} from './runner.js';

beforeEach(() => {
  mockStep.mockReset();
});

describe('StatusStream', () => {
  it('parses a single complete block delivered in one write', () => {
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    stream.write('=== NANOCLAW SETUP: CONTAINER ===\nSTATUS: success\nRUNTIME: docker\n=== END ===\n');
    expect(blocks).toEqual([{ type: 'CONTAINER', fields: { STATUS: 'success', RUNTIME: 'docker' } }]);
    expect(stream.blocks).toEqual(blocks);
  });

  it('fires onBlock as soon as each block closes, mid-stream', () => {
    const seen: string[] = [];
    const stream = new StatusStream((b) => seen.push(b.type));
    stream.write('=== NANOCLAW SETUP: FIRST ===\nSTATUS: success\n=== END ===\n');
    expect(seen).toEqual(['FIRST']);
    stream.write('=== NANOCLAW SETUP: SECOND ===\nSTATUS: failed\n=== END ===\n');
    expect(seen).toEqual(['FIRST', 'SECOND']);
  });

  it('reassembles a block whose lines arrive split across multiple writes', () => {
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    stream.write('=== NANOCLAW SETUP: PAIR');
    stream.write('ING ===\nSTATUS: succ');
    stream.write('ess\n=== END ===\n');
    expect(blocks).toEqual([{ type: 'PAIRING', fields: { STATUS: 'success' } }]);
  });

  it('accumulates the full raw text into transcript regardless of block structure', () => {
    const stream = new StatusStream(() => {});
    stream.write('some preamble noise\n');
    stream.write('=== NANOCLAW SETUP: X ===\nSTATUS: success\n=== END ===\n');
    stream.write('trailing noise');
    expect(stream.transcript).toBe(
      'some preamble noise\n=== NANOCLAW SETUP: X ===\nSTATUS: success\n=== END ===\ntrailing noise',
    );
  });

  it('ignores field-shaped lines outside of any open block', () => {
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    stream.write('STATUS: success\n');
    stream.write('=== NANOCLAW SETUP: X ===\nSTATUS: success\n=== END ===\n');
    expect(blocks).toEqual([{ type: 'X', fields: { STATUS: 'success' } }]);
  });

  it('drops an unterminated block if END never arrives', () => {
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    stream.write('=== NANOCLAW SETUP: X ===\nSTATUS: success\n');
    expect(blocks).toEqual([]);
    expect(stream.blocks).toEqual([]);
  });

  it('ignores lines with no colon inside an open block', () => {
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    stream.write('=== NANOCLAW SETUP: X ===\nthis has no colon\nSTATUS: success\n=== END ===\n');
    expect(blocks).toEqual([{ type: 'X', fields: { STATUS: 'success' } }]);
  });

  it('splits only on the first colon so field values may contain colons', () => {
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    stream.write('=== NANOCLAW SETUP: X ===\nURL: https://example.com:8080/path\n=== END ===\n');
    expect(blocks[0].fields.URL).toBe('https://example.com:8080/path');
  });
});

describe('raw setup logging', () => {
  it('keeps descriptor buffers separate and redacts the whole sensitive block', () => {
    const persisted: string[] = [];
    const redactor = new RawStatusLogRedactor((value) => persisted.push(value.toString()));

    redactor.write('=== NANOCLAW SETUP: WHATSAPP_AUTH_PAIR', 'stdout');
    redactor.write('wrapper: CO', 'stderr');
    redactor.write('DE : cross-stream-code\n', 'stderr');
    redactor.write('ING_CODE ===\n', 'stdout');
    redactor.write('diagnostic QR: cross-stream-qr\n', 'stderr');
    redactor.write('=== END ===\n', 'stdout');
    redactor.end();

    const raw = persisted.join('');
    expect(raw).toContain('wrapper: CODE: [REDACTED]');
    expect(raw).toContain('[REDACTED]');
    expect(raw).not.toContain('cross-stream-code');
    expect(raw).not.toContain('cross-stream-qr');
  });

  it('keeps live pairing/QR fields while redacting them from a private raw log', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-raw-log-'));
    const logDirectory = path.join(root, 'logs', 'setup-steps');
    fs.mkdirSync(logDirectory, { recursive: true, mode: 0o755 });
    const rawLog = path.join(logDirectory, '01-whatsapp.log');
    const blocks: Block[] = [];
    const program = [
      `process.stdout.write('=== NANOCLAW SETUP: WHATSAPP_AUTH_PAIR');`,
      `process.stdout.write('ING_CODE ===\\nCODE: 1234-5678\\n=== END ===\\n');`,
      `process.stdout.write('=== NANOCLAW SETUP: WHATSAPP_AUTH_QR ===\\nQR: secret-qr\\n=== END ===\\n');`,
      `process.stdout.write('=== NANOCLAW SETUP: WHATSAPP_AUTH ===\\nSTATUS: success\\n=== END ===\\n');`,
    ].join('');
    try {
      const result = await spawnStatusCommand(
        process.execPath,
        ['-e', program],
        'whatsapp-auth',
        (block) => blocks.push(block),
        rawLog,
      );
      const persisted = fs.readFileSync(rawLog, 'utf8');

      expect(result.ok).toBe(true);
      expect(blocks.find((block) => block.type === 'WHATSAPP_AUTH_PAIRING_CODE')?.fields.CODE).toBe('1234-5678');
      expect(blocks.find((block) => block.type === 'WHATSAPP_AUTH_QR')?.fields.QR).toBe('secret-qr');
      expect(persisted).toContain('[REDACTED]');
      expect(persisted).not.toContain('1234-5678');
      expect(persisted).not.toContain('secret-qr');
      expect(fs.statSync(logDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(rawLog).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts ANSI-wrapped authentication fields split across stdout and stderr chunks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-raw-log-mixed-streams-'));
    const logDirectory = path.join(root, 'logs', 'setup-steps');
    fs.mkdirSync(logDirectory, { recursive: true, mode: 0o755 });
    const rawLog = path.join(logDirectory, '01-whatsapp.log');
    const program = [
      String.raw`process.stdout.write('=== NANOCLAW SETUP: WHATSAPP_AUTH_PAIR');`,
      String.raw`process.stdout.write('ING_CODE ===\n');`,
      String.raw`setTimeout(() => process.stderr.write('\u001b[33mCO'), 5);`,
      String.raw`setTimeout(() => process.stderr.write('DE: 1234-5678\u001b[0m\n=== END ===\n'), 10);`,
      String.raw`setTimeout(() => process.stdout.write('\u001b[32m=== NANOCLAW SETUP: WHATSAPP_AUTH_QR ===\u001b[0m\n'), 15);`,
      String.raw`setTimeout(() => process.stderr.write('\u001b[36mQ'), 20);`,
      String.raw`setTimeout(() => process.stderr.write('R: secret-qr\u001b[0m\n=== END ===\n'), 25);`,
      String.raw`setTimeout(() => process.stdout.write('=== NANOCLAW SETUP: WHATSAPP_AUTH ===\nSTATUS: success\n=== END ===\n'), 30);`,
    ].join('');
    try {
      const result = await spawnStatusCommand(process.execPath, ['-e', program], 'whatsapp-auth', () => {}, rawLog);
      const persisted = fs.readFileSync(rawLog, 'utf8');

      expect(result.ok).toBe(true);
      expect(persisted).toContain('[REDACTED]');
      expect(persisted).not.toContain('1234-5678');
      expect(persisted).not.toContain('secret-qr');
      expect(fs.statSync(logDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(rawLog).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not release redaction for a pseudo END or an unterminated cross-stream secret', () => {
    const persisted: string[] = [];
    const redactor = new RawStatusLogRedactor((value) => persisted.push(value.toString()));

    redactor.write('\u001b[32m=== NANOCLAW SETUP: WHATSAPP_AUTH_PAIRING_CODE ===\u001b[0m\n', 'stdout');
    redactor.write('CO', 'stdout');
    redactor.write('DE: cross-descriptor-secret\n=== END === not-a-terminator\n', 'stderr');
    redactor.write('QR: no-newline-secret', 'stdout');
    redactor.end();

    const raw = persisted.join('');
    expect(raw).not.toContain('cross-descriptor-secret');
    expect(raw).not.toContain('no-newline-secret');
    expect(raw).not.toContain('=== END === not-a-terminator');
    expect(raw).toContain('[REDACTED]');
  });

  it('redacts a buffered descriptor fragment before a real END on another descriptor', () => {
    const persisted: string[] = [];
    const redactor = new RawStatusLogRedactor((value) => persisted.push(value.toString()));

    redactor.write('=== NANOCLAW SETUP: WHATSAPP_AUTH_QR ===\n', 'stdout');
    redactor.write('secret-without-newline', 'stderr');
    redactor.write('=== END ===\n', 'stdout');
    redactor.end();

    const raw = persisted.join('');
    expect(raw).not.toContain('secret-without-newline');
    expect(raw).toContain('[REDACTED]');
    expect(raw).toContain('=== END ===');
  });

  it('rejects a hard-linked raw log before truncating its other name', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-raw-log-hardlink-'));
    const logDirectory = path.join(root, 'logs', 'setup-steps');
    fs.mkdirSync(logDirectory, { recursive: true });
    const outside = path.join(root, 'outside.log');
    const rawLog = path.join(logDirectory, '01-whatsapp.log');
    fs.writeFileSync(outside, 'DO-NOT-CHANGE\n', { mode: 0o640 });
    fs.linkSync(outside, rawLog);
    try {
      await expect(
        spawnStatusCommand(process.execPath, ['-e', ''], 'whatsapp-auth', () => undefined, rawLog),
      ).rejects.toThrow(/ordinary singleton file/);
      expect(fs.readFileSync(outside, 'utf8')).toBe('DO-NOT-CHANGE\n');
      expect(fs.statSync(outside).mode & 0o777).toBe(0o640);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not create raw-log files outside the requested tree during real parent replacement', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-raw-log-parent-race-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-raw-log-parent-race-outside-'));
    const logDirectory = path.join(root, 'logs', 'setup-steps');
    fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
    const signal = new SharedArrayBuffer(8);
    const state = new Int32Array(signal);
    const worker = new Worker(
      String.raw`
        const fs = require('node:fs');
        const path = require('node:path');
        const { workerData } = require('node:worker_threads');
        const state = new Int32Array(workerData.signal);
        const directory = path.join(workerData.root, 'logs', 'setup-steps');
        const saved = path.join(workerData.root, 'logs', 'setup-steps-saved');
        while (Atomics.load(state, 0) === 0) {
          try {
            fs.renameSync(directory, saved);
            fs.symlinkSync(workerData.outside, directory);
            Atomics.add(state, 1, 1);
            fs.unlinkSync(directory);
            fs.renameSync(saved, directory);
          } catch {}
        }
      `,
      { eval: true, workerData: { root, outside, signal } },
    );
    const program = String.raw`process.stdout.write('=== NANOCLAW SETUP: TEST ===\nSTATUS: success\n=== END ===\n');`;

    try {
      while (Atomics.load(state, 1) < 10) Atomics.wait(state, 1, Atomics.load(state, 1), 1);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          await spawnStatusCommand(
            process.execPath,
            ['-e', program],
            'parent-race',
            () => undefined,
            path.join(logDirectory, '01-race.log'),
          );
        } catch {}
      }
    } finally {
      Atomics.store(state, 0, 1);
      await worker.terminate();
    }
    const saved = path.join(root, 'logs', 'setup-steps-saved');
    try {
      if (fs.lstatSync(logDirectory).isSymbolicLink()) fs.unlinkSync(logDirectory);
    } catch {}
    if (fs.existsSync(saved) && !fs.existsSync(logDirectory)) fs.renameSync(saved, logDirectory);
    try {
      expect(Atomics.load(state, 1)).toBeGreaterThan(0);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('summariseTerminalFields', () => {
  it('returns an empty object for a null block', () => {
    expect(summariseTerminalFields(null)).toEqual({});
  });

  it('drops STATUS and LOG but keeps other fields', () => {
    const block: Block = {
      type: 'X',
      fields: { STATUS: 'success', LOG: 'path/to/log', RUNTIME: 'docker' },
    };
    expect(summariseTerminalFields(block)).toEqual({ RUNTIME: 'docker' });
  });

  it('drops values over 120 chars, keeping shorter ones', () => {
    const long = 'a'.repeat(121);
    const short = 'b'.repeat(120);
    const block: Block = { type: 'X', fields: { LONG: long, SHORT: short } };
    expect(summariseTerminalFields(block)).toEqual({ SHORT: short });
  });
});

describe('writeStepEntry', () => {
  const baseResult = (overrides: Partial<Block['fields']> = {}) => ({
    ok: true,
    exitCode: 0,
    blocks: [],
    transcript: '',
    terminal: { type: 'X', fields: { STATUS: 'success', ...overrides } } as Block,
  });

  it('logs "success" when ok and no explicit skip status', () => {
    writeStepEntry('container', baseResult(), 1234, 'logs/setup-steps/01-x.log');
    expect(mockStep).toHaveBeenCalledWith('container', 'success', 1234, {}, 'logs/setup-steps/01-x.log');
  });

  it('logs "skipped" when the terminal block says STATUS: skipped', () => {
    writeStepEntry('container', baseResult({ STATUS: 'skipped' }), 500, 'logs/setup-steps/01-x.log');
    expect(mockStep).toHaveBeenCalledWith('container', 'skipped', 500, {}, 'logs/setup-steps/01-x.log');
  });

  it('logs "failed" whenever ok is false, regardless of the terminal STATUS field', () => {
    const result = {
      ok: false,
      exitCode: 1,
      blocks: [],
      transcript: '',
      terminal: { type: 'X', fields: { STATUS: 'success' } } as Block,
    };
    writeStepEntry('container', result, 10, 'logs/setup-steps/01-x.log');
    expect(mockStep).toHaveBeenCalledWith('container', 'failed', 10, {}, 'logs/setup-steps/01-x.log');
  });

  it('passes through summarised non-status fields', () => {
    writeStepEntry('container', baseResult({ RUNTIME: 'docker' }), 1, 'logs/setup-steps/01-x.log');
    expect(mockStep).toHaveBeenCalledWith(
      'container',
      'success',
      1,
      { RUNTIME: 'docker' },
      'logs/setup-steps/01-x.log',
    );
  });
});

describe('dumpTranscriptOnFailure', () => {
  it('strips the NANOCLAW SETUP block markers before printing', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    dumpTranscriptOnFailure('=== NANOCLAW SETUP: X ===\nreal output line\n=== END ===\n');
    const printed = logSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(printed).toContain('real output line');
    expect(printed).not.toContain('NANOCLAW SETUP');
    expect(printed).not.toContain('=== END ===');
    logSpy.mockRestore();
  });

  it('keeps only the last 40 lines of a long transcript', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}`);
    dumpTranscriptOnFailure(lines.join('\n'));
    const printed = logSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(printed).toContain('line-99');
    expect(printed).toContain('line-60');
    expect(printed).not.toContain('line-59\n');
    logSpy.mockRestore();
  });

  it('prints nothing when the transcript has no real content', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    dumpTranscriptOnFailure('=== NANOCLAW SETUP: X ===\n=== END ===\n');
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});

describe('stopFailed', () => {
  it('prefixes the message with a failure marker', () => {
    const stop = vi.fn();
    stopFailed({ stop }, 'container failed');
    expect(stop).toHaveBeenCalledTimes(1);
    const [msg] = stop.mock.calls[0] as [string];
    expect(msg).toContain('container failed');
    expect(msg).toContain('✖');
  });
});
