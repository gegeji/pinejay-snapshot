import { afterEach, describe, expect, it, vi } from 'vitest';

const envFileState = vi.hoisted(() => ({ view: {} as Record<string, string> }));

vi.mock('./env.js', async () => {
  const actual = await vi.importActual<typeof import('./env.js')>('./env.js');
  return {
    ...actual,
    readEnvFile: (keys: string[]) =>
      Object.fromEntries(Object.entries(envFileState.view).filter(([key]) => keys.includes(key))),
  };
});

const envBackup = { ...process.env };

afterEach(() => {
  process.env = { ...envBackup };
  envFileState.view = {};
  vi.resetModules();
});

async function importConfig() {
  vi.resetModules();
  return import('./config.js');
}

describe('credential proxy config', () => {
  it('uses native proxy defaults', async () => {
    delete process.env.CREDENTIAL_PROXY_PORT;
    delete process.env.CREDENTIAL_PROXY_BIND_HOST;
    delete process.env.CREDENTIAL_PROXY_CONTAINER_HOST;

    const config = await importConfig();

    expect(config.CREDENTIAL_PROXY_PORT).toBe(3001);
    expect(config.CREDENTIAL_PROXY_BIND_HOST).toBeUndefined();
    expect(config.CREDENTIAL_PROXY_CONTAINER_HOST).toBeUndefined();
  });

  it('reads native proxy overrides from process env', async () => {
    process.env.CREDENTIAL_PROXY_PORT = '4567';
    process.env.CREDENTIAL_PROXY_BIND_HOST = '0.0.0.0';
    process.env.CREDENTIAL_PROXY_CONTAINER_HOST = 'gateway.internal';

    const config = await importConfig();

    expect(config.CREDENTIAL_PROXY_PORT).toBe(4567);
    expect(config.CREDENTIAL_PROXY_BIND_HOST).toBe('0.0.0.0');
    expect(config.CREDENTIAL_PROXY_CONTAINER_HOST).toBe('gateway.internal');
  });

  it('does not export legacy gateway config values', async () => {
    const config = await importConfig();
    const legacyUrlKey = ['ONE', 'CLI_URL'].join('');
    const legacyApiKey = ['ONE', 'CLI_API_KEY'].join('');

    expect(legacyUrlKey in config).toBe(false);
    expect(legacyApiKey in config).toBe(false);
  });
});

describe('unavailable capabilities config', () => {
  it('treats every capability as available when unset', async () => {
    delete process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;

    const config = await importConfig();

    expect([...config.UNAVAILABLE_CAPABILITIES]).toEqual([]);
  });

  it('parses a comma list with whitespace and empty entries', async () => {
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = ' retrospective, browser,,x_scrape ';

    const config = await importConfig();

    expect([...config.UNAVAILABLE_CAPABILITIES].sort()).toEqual(['browser', 'retrospective', 'x_scrape']);
    expect(Object.isFrozen(config.UNAVAILABLE_CAPABILITIES)).toBe(true);
  });

  it('fails at load on an unknown capability name', async () => {
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'browser,local-whisper';

    await expect(importConfig()).rejects.toThrow(/unknown capability "local-whisper"/);
  });

  it('skips the retired local_tts and local_whisper names instead of failing startup', async () => {
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'local_tts,local_whisper,browser';

    const config = await importConfig();

    expect([...config.UNAVAILABLE_CAPABILITIES]).toEqual(['browser']);
  });
});

describe('runtime board config', () => {
  it('defaults to localhost-only runtime board on port 3010', async () => {
    delete process.env.NANOCLAW_RUNTIME_BOARD;
    delete process.env.NANOCLAW_RUNTIME_BOARD_PORT;
    delete process.env.NANOCLAW_RUNTIME_BOARD_BIND_HOST;

    const config = await importConfig();

    expect(config.RUNTIME_BOARD_ENABLED).toBe(true);
    expect(config.RUNTIME_BOARD_PORT).toBe(3010);
    expect(config.RUNTIME_BOARD_BIND_HOST).toBe('127.0.0.1');
  });

  it('can disable runtime board and override bind address', async () => {
    process.env.NANOCLAW_RUNTIME_BOARD = '0';
    process.env.NANOCLAW_RUNTIME_BOARD_PORT = '4568';
    process.env.NANOCLAW_RUNTIME_BOARD_BIND_HOST = 'localhost';

    const config = await importConfig();

    expect(config.RUNTIME_BOARD_ENABLED).toBe(false);
    expect(config.RUNTIME_BOARD_PORT).toBe(4568);
    expect(config.RUNTIME_BOARD_BIND_HOST).toBe('localhost');
  });
});

describe('knowledge-base mount scope', () => {
  it('defaults to full and accepts epub-language', async () => {
    delete process.env.NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE;
    const config = await importConfig();
    expect(config.getKnowledgeBaseMountScope()).toBe('full');
    process.env.NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE = 'epub-language';
    expect(config.getKnowledgeBaseMountScope()).toBe('epub-language');
  });

  it('refuses an unknown scope instead of falling back to the full mounts', async () => {
    const config = await importConfig();
    process.env.NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE = 'epub_language';
    expect(() => config.getKnowledgeBaseMountScope()).toThrow(/must be "full" or "epub-language"/);
  });
});

describe('MyKnowledgeBase path resolution', () => {
  async function importConfigWithEnvFile(file: Record<string, string>) {
    envFileState.view = file;
    return importConfig();
  }

  it('takes the path from the credential file when the process environment has none', async () => {
    delete process.env.MYKNOWLEDGEBASE_PATH;
    process.env.HOME = '/home/someone';
    const config = await importConfigWithEnvFile({ MYKNOWLEDGEBASE_PATH: '/data/nanoclaw/knowledge-base' });
    expect(config.getMyKnowledgeBasePath()).toBe('/data/nanoclaw/knowledge-base');
  });

  it('lets the process environment override the credential file', async () => {
    process.env.MYKNOWLEDGEBASE_PATH = '/tmp/override-kb';
    const config = await importConfigWithEnvFile({ MYKNOWLEDGEBASE_PATH: '/data/nanoclaw/knowledge-base' });
    expect(config.getMyKnowledgeBasePath()).toBe('/tmp/override-kb');
  });

  it('keeps an explicit empty process value as "disabled" rather than falling through to the file', async () => {
    process.env.MYKNOWLEDGEBASE_PATH = '';
    const config = await importConfigWithEnvFile({ MYKNOWLEDGEBASE_PATH: '/data/nanoclaw/knowledge-base' });
    expect(config.getMyKnowledgeBasePath()).toBe('');
  });

  it('falls back to the home-relative default when neither source has the key', async () => {
    delete process.env.MYKNOWLEDGEBASE_PATH;
    process.env.HOME = '/home/someone';
    const config = await importConfigWithEnvFile({});
    expect(config.getMyKnowledgeBasePath()).toBe('/home/someone/MyKnowledgeBase');
  });
});
