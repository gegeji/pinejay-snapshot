import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { CODEX_TURN_DISABLED_FEATURES, runCodexStructuredTurn } from './codex-structured-turn.js';

function fakeCodex(mode: string, recordFile: string): string {
  return `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
let stdin = '';
process.stdin.on('data', (chunk) => (stdin += chunk));
process.stdin.on('end', () => {
  const images = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--image') images.push(fs.readFileSync(args[i + 1], 'utf8'));
  fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
    args, stdin, images, env: process.env,
    home: fs.readdirSync(process.env.CODEX_HOME),
    schema: JSON.parse(fs.readFileSync(flag('--output-schema'), 'utf8')),
  }));
  const mode = ${JSON.stringify(mode)};
  if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); return; }
  if (mode === 'quota') {
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
    process.exit(1);
  }
  if (mode === 'tool') console.log(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 40, reasoning_output_tokens: 12 } }));
  fs.writeFileSync(flag('--output-last-message'), mode === 'garbage' ? 'not json' : JSON.stringify({ ok: true }));
  process.exit(0);
});
`;
}

let root: string;
let recordFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-turn-test-'));
  recordFile = join(root, 'record.json');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(mode: string, overrides: Partial<Parameters<typeof runCodexStructuredTurn>[0]> = {}): Promise<unknown> {
  const launcher = join(root, `fake-codex-${mode}.cjs`);
  writeFileSync(launcher, fakeCodex(mode, recordFile));
  return runCodexStructuredTurn({
    label: 'independent reviewer',
    model: 'gpt-6.1-sol',
    reasoningEffort: 'high',
    prompt: 'Review the attached images.',
    images: [Buffer.from('light'), Buffer.from('dark')],
    schema: { type: 'object' },
    credential: { baseUrl: 'http://192.0.2.10:3001/codex-oauth', bearer: 'host-turn-bearer' },
    env: { PATH: process.env.PATH, SECRET_TOKEN: 'must-not-pass', OPENAI_API_KEY: 'sk-must-not-pass' },
    egressProxy: 'http://127.0.0.1:7890',
    timeoutMs: 5000,
    scratchPrefix: 'codex-turn-test-scratch-',
    launcher,
    ...overrides,
  });
}

function recorded(): any {
  return JSON.parse(readFileSync(recordFile, 'utf8'));
}

describe('Codex structured turn', () => {
  test('answers from the output file, with every tool feature off and only the codex-oauth outlet as provider', async () => {
    expect(await run('answer')).toEqual({ ok: true });
    const seen = recorded();
    expect(seen.args.slice(0, 2)).toEqual(['exec', '--json']);
    for (const feature of CODEX_TURN_DISABLED_FEATURES) {
      expect(seen.args[seen.args.indexOf(feature) - 1]).toBe('--disable');
    }
    for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) {
      expect(seen.args).toContain(flag);
    }
    expect(seen.args[seen.args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe('gpt-6.1-sol');
    expect(seen.args).toContain('web_search="disabled"');
    expect(seen.images).toEqual(['light', 'dark']);
    expect(seen.stdin).toBe('Review the attached images.');
    expect(seen.schema).toEqual({ type: 'object' });
    expect(seen.home).toEqual([]);
    expect(seen.args[seen.args.indexOf('openai_base_url="http://192.0.2.10:3001/codex-oauth"') - 1]).toBe('-c');
    expect(seen.env.CODEX_API_KEY).toBe('host-turn-bearer');
    expect(seen.env.CODEX_HOME).toBe(seen.env.HOME);
    expect(seen.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(seen.env.NO_PROXY.split(',')).toContain('192.0.2.10');
    expect(seen.env.SECRET_TOKEN).toBeUndefined();
    expect(seen.env.OPENAI_API_KEY).toBeUndefined();
    expect(existsSync(seen.env.CODEX_HOME)).toBe(false);
  });

  test('refuses to start without an outlet address or bearer', async () => {
    for (const credential of [
      { baseUrl: undefined, bearer: 'host-turn-bearer' },
      { baseUrl: 'http://127.0.0.1:3001/codex-oauth', bearer: ' ' },
    ]) {
      await expect(run('answer', { credential })).rejects.toThrow(/has no ChatGPT credential/);
    }
    expect(existsSync(recordFile)).toBe(false);
  });

  test('a quota failure throws with the upstream message', async () => {
    await expect(run('quota')).rejects.toThrow(/failed \(exit 1\): You have hit your usage limit/);
  });

  test('a run that reports a tool item is discarded', async () => {
    await expect(run('tool')).rejects.toThrow(/ran a tool \(command_execution\)/);
  });

  test('reports the token counts of the turn, also when the answer is then discarded', async () => {
    const usage = { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 40, reasoningOutputTokens: 12 };
    const seen: unknown[] = [];
    await run('answer', { onUsage: (u) => seen.push(u) });
    await expect(run('tool', { onUsage: (u) => seen.push(u) })).rejects.toThrow(/ran a tool/);
    expect(seen).toEqual([usage, usage]);
  });

  test('an answer that is not JSON fails', async () => {
    await expect(run('garbage')).rejects.toThrow(/not JSON/);
  });

  test('the time bound kills a hung Codex that ignores SIGTERM', async () => {
    const started = Date.now();
    await expect(run('hang', { timeoutMs: 400 })).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test('kills a silent Codex process at the idle deadline and deletes its scratch directory', async () => {
    await expect(run('hang', { idleTimeoutMs: 600, timeoutMs: 5000 })).rejects.toThrow('stalled (no output for 0.6s)');
    expect(existsSync(recorded().env.CODEX_HOME)).toBe(false);
  });

  test('a stop signal ends a running turn', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    await expect(run('hang', { signal: controller.signal })).rejects.toThrow(/was stopped/);
  });

  test('an already stopped request starts nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    let spawned = false;
    await expect(
      run('answer', {
        signal: controller.signal,
        spawnImpl: (() => {
          spawned = true;
          throw new Error('must not spawn');
        }) as never,
      }),
    ).rejects.toThrow(/was stopped/);
    expect(spawned).toBe(false);
  });
});

describe('pinned Codex CLI', () => {
  test('the Host runs the same Codex version as the container image', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    const dockerfile = readFileSync(join(process.cwd(), 'container', 'Dockerfile'), 'utf8');
    const imageVersion = /^ARG CODEX_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    expect(imageVersion).toBeTruthy();
    expect(pkg.dependencies['@openai/codex']).toBe(imageVersion);
  });
});
