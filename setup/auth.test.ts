import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  credentialEnvVarForValue,
  credentialStatusFromEnvContent,
  parseArgs,
  setEnvValue,
  writeCredentialEnvFile,
} from './auth.js';

describe('credentialStatusFromEnvContent', () => {
  it('accepts Anthropic API keys', () => {
    expect(credentialStatusFromEnvContent('ANTHROPIC_API_KEY=sk-ant-api123')).toEqual({
      status: 'configured',
      envVar: 'ANTHROPIC_API_KEY',
    });
  });

  it('accepts provider-specific API keys', () => {
    expect(credentialStatusFromEnvContent('ZENMUX_API_KEY=zenmux-key')).toEqual({
      status: 'configured',
      envVar: 'ZENMUX_API_KEY',
    });
  });

  it('accepts legacy compatible provider configs expressed as base URL plus Anthropic API key', () => {
    expect(
      credentialStatusFromEnvContent(
        'ANTHROPIC_BASE_URL=https://zenmux.ai/api/anthropic\nANTHROPIC_API_KEY=legacy-key',
      ),
    ).toEqual({
      status: 'configured',
      envVar: 'ANTHROPIC_API_KEY',
    });
  });

  it('accepts a Claude setup-token as configured OAuth', () => {
    expect(credentialStatusFromEnvContent('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat123')).toEqual({
      status: 'configured',
      envVar: 'CLAUDE_CODE_OAUTH_TOKEN',
    });
  });

  it('reports missing when no LLM provider API key exists', () => {
    expect(credentialStatusFromEnvContent('TELEGRAM_BOT_TOKEN=abc')).toEqual({
      status: 'missing',
    });
  });
});

describe('setEnvValue', () => {
  it('adds a new env var with a trailing newline', () => {
    expect(setEnvValue('', 'ANTHROPIC_API_KEY', 'sk-ant-api123')).toBe('ANTHROPIC_API_KEY=sk-ant-api123\n');
  });

  it('replaces an existing env var without touching neighboring lines', () => {
    const result = setEnvValue('ASSISTANT_NAME=Andy\nANTHROPIC_API_KEY=old\nTZ=UTC\n', 'ANTHROPIC_API_KEY', 'new');

    expect(result).toBe('ASSISTANT_NAME=Andy\nANTHROPIC_API_KEY=new\nTZ=UTC\n');
  });
});

describe('credentialEnvVarForValue', () => {
  it('stores a Claude setup-token under the dedicated host-only env var', () => {
    expect(credentialEnvVarForValue('sk-ant-oat01-test', 'ANTHROPIC_API_KEY')).toBe('CLAUDE_CODE_OAUTH_TOKEN');
  });

  it('keeps API keys on the selected provider env var', () => {
    expect(credentialEnvVarForValue('sk-ant-api03-test', 'ANTHROPIC_API_KEY')).toBe('ANTHROPIC_API_KEY');
  });
});

describe('parseArgs', () => {
  it('supports stdin provisioning so secrets do not enter argv', () => {
    expect(parseArgs(['--create', '--stdin'])).toEqual({ mode: 'create', readStdin: true });
  });
});

describe('writeCredentialEnvFile', () => {
  it('forces 0600 even when replacing a legacy world-readable file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-auth-env-'));
    const file = path.join(dir, '.env');
    try {
      fs.writeFileSync(file, 'OLD=value\n', { mode: 0o644 });
      fs.chmodSync(file, 0o644);

      writeCredentialEnvFile(file, 'CLAUDE_CODE_OAUTH_TOKEN=secret\n');

      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
