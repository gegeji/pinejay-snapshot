import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  activateDesiredSettings,
  getInstallationConfigHead,
  setCategoryReaderMode,
  writeDesiredSettings,
} from '../../shared/config-store/installation-config-revisions.js';
import { closeDb, getDb, initDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { TtsAudioCache } from './cache.js';
import { loadTelegramTtsConfig } from './config.js';
import { maybeCreateTelegramTtsDelivery, type TtsSynthesis } from './telegram.js';

const RETIRED = { NANOCLAW_TTS_ENABLED: '1', NANOCLAW_TTS_TELEGRAM_TARGETS: '*' };

let dir: string;
let notices: string[];
let synthesizer: TtsSynthesis;

function activateRevisionWithRetiredKeys(): string {
  const operationId = 'op-older';
  const written = writeDesiredSettings({
    settings: { NANOCLAW_TTS_CACHE_DIR: dir },
    actor: 'test',
    source: 'test',
    operationId,
    expectedDesiredRevisionId: getInstallationConfigHead()?.desired_revision_id ?? null,
  });
  activateDesiredSettings({ expectedDesiredRevisionId: written.revision.id, operationId });
  getDb()
    .prepare(`UPDATE installation_config_revisions SET config_json = ? WHERE id = ?`)
    .run(JSON.stringify({ ...RETIRED, NANOCLAW_TTS_CACHE_DIR: dir }), written.revision.id);
  return written.revision.id;
}

function deliver(content: Record<string, unknown>) {
  return maybeCreateTelegramTtsDelivery(
    { channelType: 'telegram', platformId: 'telegram:-1001', threadId: null, kind: 'chat', content },
    {
      config: loadTelegramTtsConfig(hostExtensionSettings),
      synthesizer,
      cache: new TtsAudioCache(dir),
      notify: async (text) => {
        notices.push(text);
      },
    },
  );
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-retired-settings-'));
  runMigrations(initDb(path.join(dir, 'v2.db')));
  notices = [];
  synthesizer = {
    standard: vi.fn(async () => ({
      audio: Buffer.from('OggS'),
      cacheKey: 'a'.repeat(32),
      cached: false,
      tier: 'standard' as const,
      model: 'm',
      voice: 'v',
    })),
    expressive: vi.fn(),
    dialogue: vi.fn(),
  } as unknown as TtsSynthesis;
  vi.stubEnv('GOOGLE_TTS_API_KEY', 'test-key');
  for (const [key, value] of Object.entries(RETIRED)) vi.stubEnv(key, value);
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each(['legacy', 'revision'] as const)('retired auto-voice keys with the tts reader in %s mode', (mode) => {
  beforeEach(() => {
    const revisionId = activateRevisionWithRetiredKeys();
    if (mode === 'revision') setCategoryReaderMode('tts', 'revision', revisionId);
  });

  it('keeps a plain reply as text although the environment and the active revision name every chat', async () => {
    expect(await deliver({ text: 'plain reply' })).toBeNull();
    expect(synthesizer.standard).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('still speaks an explicit request', async () => {
    const voice = await deliver({ text: 'read this', voice_reply: {} });

    expect(voice?.kind).toBe('telegram_voice');
    expect(synthesizer.standard).toHaveBeenCalledWith('read this');
  });
});
