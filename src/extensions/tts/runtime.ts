import path from 'node:path';

import { aiEgressFetch } from '../../shared/credentials/ai-egress.js';
import type { TtsAudioCache } from './cache.js';
import type { TelegramTtsConfig } from './config.js';
import { GoogleTokenSource } from '../../shared/credentials/google-service-account.js';
import { fetchWithTimeout, GoogleTtsClient, type TtsFetch } from './google-tts.js';
import { ttsHost } from './host-context.js';
import { GoogleTtsSynthesizer } from './synthesizer.js';
import { TtsUsageLedger } from './usage.js';

export function usageLedger(): TtsUsageLedger {
  const install = ttsHost.get().install;
  return new TtsUsageLedger(path.join(install.dataDir, 'tts'), install.timezone);
}

const tokenSources = new Map<string, GoogleTokenSource>();

export function createSynthesizer(config: TelegramTtsConfig, cache: TtsAudioCache): GoogleTtsSynthesizer {
  const proxy = config.egressProxy;
  const fetchFn: TtsFetch = fetchWithTimeout((url, init) => aiEgressFetch(url, init, proxy), config.timeoutMs);
  const route = `${proxy ?? ''}\n${config.timeoutMs}`;
  let tokens = tokenSources.get(route);
  if (!tokens) {
    tokens = new GoogleTokenSource(fetchFn);
    tokenSources.set(route, tokens);
  }
  return new GoogleTtsSynthesizer(config, {
    client: new GoogleTtsClient({ fetch: fetchFn, tokens }),
    ledger: usageLedger(),
    cache,
  });
}
