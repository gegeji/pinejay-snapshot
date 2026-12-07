import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import './codex.js';
import type { ContainerConfig } from '../../core/container/container-config.js';
import { getProviderContainerConfig, type ProviderContainerContext } from './provider-container-registry.js';

const tmpRoots: string[] = [];
const originalCwd = process.cwd();
const originalHome = process.env.HOME;

function mkTestDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

let stateDir: string;
beforeEach(() => {
  process.env.HOME = mkTestDir('nanoclaw-codex-env-home-');
  stateDir = mkTestDir('nanoclaw-codex-state-');
});

const storeAuthPath = () => path.join(stateDir, 'codex-auth', 'auth.json');

const codexConfig: ContainerConfig = {
  mcpServers: {},
  packages: { apt: [], npm: [] },
  additionalMounts: [],
  skills: 'all',
  provider: 'codex',
};

type RouteCfg = Pick<ProviderContainerContext, 'containerConfig' | 'route'>;

function proxyCfg(model = 'gpt-5.5'): RouteCfg {
  return { containerConfig: codexConfig, route: { model, auth: { mode: 'api-key' } } };
}

function oauthCfg(model = 'gpt-5.5'): RouteCfg {
  return { containerConfig: codexConfig, route: { model, auth: { mode: 'oauth' } } };
}

function writeStoreLogin(): void {
  fs.mkdirSync(path.dirname(storeAuthPath()), { recursive: true });
  fs.writeFileSync(
    storeAuthPath(),
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { id_token: 'id-real', access_token: 'at-real', refresh_token: 'rt-real', account_id: 'acct-real' },
    }),
  );
}

function plantLeftoverCredential(codexDir: string, kind: 'link' | 'file'): void {
  fs.mkdirSync(codexDir, { recursive: true });
  if (kind === 'link') fs.symlinkSync('/home/node/.codex-auth/auth.json', path.join(codexDir, 'auth.json'));
  else fs.writeFileSync(path.join(codexDir, 'auth.json'), '{"tokens":{"refresh_token":"rt-leftover"}}');
}

function treeText(dir: string): string {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return entry.isFile() ? `${file}\n${fs.readFileSync(file, 'utf8')}` : file;
    })
    .join('\n');
}

afterEach(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('codex provider container config', () => {
  it('mounts a writable per-session Codex home and never copies host auth.json or OpenAI credentials', () => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');
    const hostCodexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(hostCodexDir, { recursive: true });
    fs.writeFileSync(path.join(hostCodexDir, 'auth.json'), '{"mode":"subscription"}\n');

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();

    const contribution = provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: {
        HOME: homeDir,
        OPENAI_API_KEY: 'sk-openai',
        OPENAI_BASE_URL: 'https://codex.example.test',
        CODEX_MODEL: 'gpt-5.5',
        UNRELATED_SECRET: 'sk-do-not-copy',
      },
      ...proxyCfg(),
    });

    expect(contribution.mounts).toEqual([
      {
        hostPath: path.join(sessionDir, 'codex'),
        containerPath: '/home/node/.codex',
        readonly: false,
      },
    ]);
    expect(fs.existsSync(path.join(sessionDir, 'codex', 'auth.json'))).toBe(false);
    expect(fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8')).toContain('model = "gpt-5.5"');
    expect(contribution.env).toEqual({
      CODEX_MODEL: 'gpt-5.5',
    });
    expect(contribution.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(contribution.env).not.toHaveProperty('OPENAI_BASE_URL');
    expect(contribution.env).not.toHaveProperty('CODEX_API_KEY');
    expect(contribution.env).not.toHaveProperty('CODEX_BASE_URL');
    expect(Object.values(contribution.env ?? {})).not.toContain('sk-do-not-copy');
  });

  it('generates NanoClaw-owned config.toml instead of copying host config.toml', () => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');
    const hostCodexDir = path.join(homeDir, '.codex');
    const config = [
      'model_provider = "custom"',
      'model = "gpt-5.5"',
      '',
      '[model_providers.custom]',
      'base_url = "https://example.test/v1"',
      '',
    ].join('\n');
    fs.mkdirSync(hostCodexDir, { recursive: true });
    fs.writeFileSync(path.join(hostCodexDir, 'config.toml'), config);

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();

    provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: { HOME: homeDir, CODEX_MODEL: 'gpt-nanoclaw' },
      ...proxyCfg('gpt-nanoclaw'),
    });

    const generated = fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8');
    expect(generated).toContain('Managed by NanoClaw');
    expect(generated).toContain('model = "gpt-nanoclaw"');
    expect(generated).toContain('NanoClaw auth mode: proxy');
    expect(generated).not.toContain('model_provider');
    expect(generated).not.toContain('[model_providers.custom]');
    expect(generated).not.toContain('example.test');
  });

  it.each([
    ['proxy', proxyCfg],
    ['oauth', oauthCfg],
  ])('disables the codex plugin marketplace in %s mode', (_mode, cfg) => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();
    provider!({ sessionDir, stateDir, agentGroupId: 'ag-1', hostEnv: { HOME: homeDir }, ...cfg() });

    const generated = fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8');
    expect(generated).toContain('[features]');
    expect(generated).toContain('plugins = false');
    expect(generated).toContain('remote_plugin = false');
    expect(generated).not.toContain('apps = false');
  });

  it('keeps the pinned model out of the [features] table', () => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');

    const provider = getProviderContainerConfig('codex');
    provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: { HOME: homeDir, CODEX_MODEL: 'gpt-nanoclaw' },
      ...proxyCfg('gpt-nanoclaw'),
    });

    const generated = fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8');
    expect(generated.indexOf('model = "gpt-nanoclaw"')).toBeLessThan(generated.indexOf('[features]'));
  });

  it('keeps host config.toml and host auth.json out of Codex OAuth mode', () => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');
    const hostCodexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(hostCodexDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostCodexDir, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: 'sk-third-party',
        tokens: { access_token: 'access', refresh_token: 'refresh' },
      }),
    );
    fs.writeFileSync(
      path.join(hostCodexDir, 'config.toml'),
      [
        'model_provider = "zenmux"',
        'model = "gpt-5.5"',
        'service_tier = "default"',
        '',
        '[model_providers]',
        '',
        '[model_providers.zenmux]',
        'base_url = "https://zenmux.ai/api/v1"',
        'env_key = "ZENMUX_AUTH_TOKEN"',
        '',
        '[projects."/Users/example/Downloads/NanoClaw"]',
        'trust_level = "trusted"',
        '',
      ].join('\n'),
    );

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();

    provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'feed_intel',
      hostEnv: { HOME: homeDir },
      ...oauthCfg('gpt-5.6-luna'),
    });

    const config = fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8');
    expect(fs.existsSync(storeAuthPath())).toBe(false);
    expect(config).toContain('Managed by NanoClaw');
    expect(config).toContain('NanoClaw auth mode: oauth');
    expect(config).not.toContain('model = "gpt-5.5"');
    expect(config).not.toContain('service_tier');
    expect(config).not.toContain('[projects."/Users/example/Downloads/NanoClaw"]');
    expect(config).not.toContain('model_provider =');
    expect(config).not.toContain('[model_providers');
    expect(config).not.toContain('zenmux.ai');
    expect(config).not.toContain('ZENMUX_AUTH_TOKEN');
  });

  it.each(['link', 'file'] as const)(
    'runs OAuth mode with no login store mount, no login in the config and no leftover auth.json %s',
    (kind) => {
      writeStoreLogin();
      const sessionDir = mkTestDir('nanoclaw-codex-session-');
      plantLeftoverCredential(path.join(sessionDir, 'codex'), kind);

      const contribution = getProviderContainerConfig('codex')!({
        sessionDir,
        stateDir,
        agentGroupId: 'ag-1',
        hostEnv: { HOME: mkTestDir('nanoclaw-codex-home-') },
        ...oauthCfg(),
      });

      expect(contribution.mounts).toEqual([
        { hostPath: path.join(sessionDir, 'codex'), containerPath: '/home/node/.codex', readonly: false },
      ]);
      expect(fs.existsSync(path.join(sessionDir, 'codex', 'auth.json'))).toBe(false);
      expect(contribution.env).toEqual({ CODEX_MODEL: 'gpt-5.5' });
      const config = fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8');
      expect(config).toContain('NanoClaw auth mode: oauth');
      expect(config).not.toContain('model_provider');
      const sessionText = treeText(sessionDir);
      for (const secret of ['at-real', 'rt-real', 'id-real', 'acct-real', 'rt-leftover', 'codex-auth']) {
        expect(sessionText).not.toContain(secret);
        expect(JSON.stringify(contribution)).not.toContain(secret);
      }
    },
  );

  it.each(['link', 'file'] as const)(
    'never gives API key mode the Host account auth.json and removes a leftover auth.json %s',
    (kind) => {
      const sessionDir = mkTestDir('nanoclaw-codex-session-');
      const homeDir = mkTestDir('nanoclaw-codex-home-');
      fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.codex', 'auth.json'), '{"tokens":{"refresh_token":"rt-host"}}');
      plantLeftoverCredential(path.join(sessionDir, 'codex'), kind);

      const contribution = getProviderContainerConfig('codex')!({
        sessionDir,
        stateDir,
        agentGroupId: 'ag-1',
        hostEnv: { HOME: homeDir },
        ...proxyCfg(),
      });

      expect(contribution.mounts).toHaveLength(1);
      expect(fs.existsSync(path.join(sessionDir, 'codex', 'auth.json'))).toBe(false);
      const sessionText = treeText(sessionDir);
      expect(sessionText).not.toContain('rt-host');
      expect(sessionText).not.toContain('rt-leftover');
      expect(sessionText).not.toContain('model_provider');
    },
  );

  it('creates the per-session Codex dir without auth.json and only passes env vars that exist', () => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();

    const contribution = provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: {
        HOME: homeDir,
        CODEX_MODEL: 'gpt-5.5',
      },
      ...proxyCfg(),
    });

    expect(fs.statSync(path.join(sessionDir, 'codex')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(sessionDir, 'codex', 'auth.json'))).toBe(false);
    expect(fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8')).toContain('model = "gpt-5.5"');
    expect(contribution.env).toEqual({ CODEX_MODEL: 'gpt-5.5' });
  });

  it('pins no model in config.toml for an OAuth route', () => {
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();

    const contribution = provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: { HOME: homeDir, CODEX_MODEL: 'ignored-host-model' },
      ...oauthCfg('gpt-5.6-luna'),
    });

    const config = fs.readFileSync(path.join(sessionDir, 'codex', 'config.toml'), 'utf8');
    expect(config).toContain('NanoClaw auth mode: oauth');
    expect(config).not.toContain('model = "gpt-5.6-luna"');
    expect(contribution.env).toEqual({ CODEX_MODEL: 'gpt-5.6-luna' });
  });

  it('ignores installation CODEX_MODEL values in favor of the Runtime Route model', () => {
    const projectDir = mkTestDir('nanoclaw-codex-project-');
    const sessionDir = mkTestDir('nanoclaw-codex-session-');
    const homeDir = mkTestDir('nanoclaw-codex-home-');
    fs.writeFileSync(
      path.join(projectDir, '.env'),
      [
        'OPENAI_API_KEY=sk-from-env-file',
        'OPENAI_BASE_URL=https://env-file.example.test',
        'CODEX_MODEL=gpt-env-file',
        'UNRELATED_SECRET=sk-do-not-copy',
        '',
      ].join('\n'),
    );
    process.chdir(projectDir);

    const provider = getProviderContainerConfig('codex');
    expect(provider).toBeDefined();

    const fromEnvFile = provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: { HOME: homeDir },
      ...oauthCfg('gpt-explicit-route'),
    });
    expect(fromEnvFile.env).toEqual({
      CODEX_MODEL: 'gpt-explicit-route',
    });
    expect(Object.values(fromEnvFile.env ?? {})).not.toContain('sk-do-not-copy');

    const withHostOverride = provider!({
      sessionDir,
      stateDir,
      agentGroupId: 'ag-1',
      hostEnv: {
        HOME: homeDir,
        OPENAI_API_KEY: 'sk-from-host-env',
        OPENAI_BASE_URL: 'https://host-env.example.test',
        CODEX_MODEL: 'gpt-host-env',
      },
      ...oauthCfg('gpt-explicit-route'),
    });
    expect(withHostOverride.env).toEqual({
      CODEX_MODEL: 'gpt-explicit-route',
    });
  });

  describe('per-group model override', () => {
    function contribution(codexModel: string | undefined, hostModel = 'gpt-fleet-default') {
      const sessionDir = mkTestDir('nanoclaw-codex-session-');
      const homeDir = mkTestDir('nanoclaw-codex-home-');
      return getProviderContainerConfig('codex')!({
        sessionDir,
        stateDir,
        agentGroupId: 'ag-1',
        hostEnv: { HOME: homeDir, CODEX_MODEL: hostModel },
        containerConfig: codexConfig,
        route: { model: codexModel ?? '', auth: { mode: 'oauth' } },
      });
    }

    it('overrides the fleet default with the group codex model', () => {
      expect(contribution('gpt-5.6-terra').env).toEqual({ CODEX_MODEL: 'gpt-5.6-terra' });
    });

    it('rejects the Anthropic-family `model` slot as a Codex model substitute', () => {
      const sessionDir = mkTestDir('nanoclaw-codex-session-');
      const homeDir = mkTestDir('nanoclaw-codex-home-');
      expect(() =>
        getProviderContainerConfig('codex')!({
          sessionDir,
          stateDir,
          agentGroupId: 'ag-1',
          hostEnv: { HOME: homeDir, CODEX_MODEL: 'gpt-fleet-default' },
          containerConfig: { ...codexConfig, model: 'claude-sonnet-4-6' },
          route: { model: '', auth: { mode: 'oauth' } },
        }),
      ).toThrow(/explicit model/);
    });

    it('rejects a missing codex model instead of inheriting the fleet default', () => {
      expect(() => contribution(undefined)).toThrow(/explicit model/);
    });

    it('rejects a blank codex model instead of inheriting the fleet default', () => {
      expect(() => contribution('   ')).toThrow(/explicit model/);
    });
  });
});
