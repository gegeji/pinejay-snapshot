import path from 'node:path';

import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { log } from '../../shared/log.js';
import { TtsAudioCache } from './cache.js';
import { loadTelegramTtsConfig, ttsUnavailableReason } from './config.js';
import { ttsHost } from './host-context.js';
import { createRereadCallback, RereadStateStore } from './reread.js';
import { createSynthesizer, usageLedger } from './runtime.js';
import { telegramVoiceSendMethod } from './send-method.js';

export const TTS_UNAVAILABLE_ENV = 'NANOCLAW_TTS_UNAVAILABLE';

export const ttsHostExtension = defineHostExtension({
  id: 'tts',
  capabilities: ['messages'],
  setup(api) {
    ttsHost.set({ settings: api.settings, install: api.install });
    const declared = (api.settings.get('NANOCLAW_UNAVAILABLE_CAPABILITIES') ?? '').split(',').map((n) => n.trim());
    if (declared.includes('local_tts')) {
      log.info(
        'Ignoring local_tts in NANOCLAW_UNAVAILABLE_CAPABILITIES; voice replies depend on Google TTS credentials',
      );
    }
    api.registerChannelSendMethod(telegramVoiceSendMethod);
    api.registerChannelCallback(
      createRereadCallback({
        config: () => loadTelegramTtsConfig(api.settings),
        cache: (config) => new TtsAudioCache(config.cacheDir),
        synthesizer: (config) => createSynthesizer(config, new TtsAudioCache(config.cacheDir)),
        expressiveSpentUsd: () => usageLedger().current().expressive.usd,
        states: new RereadStateStore(path.join(api.install.dataDir, 'tts', 'reread')),
        send: (agentGroupId, sessionId, message) => {
          api.messages.send(agentGroupId, sessionId, message);
        },
      }),
    );
    api.contributeContainerConfig({
      name: 'voice availability',
      env: () => {
        const reason = ttsUnavailableReason(loadTelegramTtsConfig(api.settings));
        return reason ? [{ name: TTS_UNAVAILABLE_ENV, value: reason, forward: true }] : [];
      },
    });
  },
});
