import { randomUUID } from 'node:crypto';

import { AI_EGRESS_PROXY, CREDENTIAL_PROXY_BIND_HOST, CREDENTIAL_PROXY_PORT } from '../../shared/config.js';
import type { HostModelCapabilities } from '../../shared/contracts/host-capabilities.js';
import { runStructuredTurn, structuredTurnEnv, TurnActivity } from '../../shared/model-turn/structured-turn.js';
import { runCodexStructuredTurn } from '../../shared/model-turn/codex-structured-turn.js';
import { CODEX_OAUTH_OUTLET } from '../../shared/providers/codex-home.js';
import { registerHostTurnBearer } from '../container/container-bearers.js';
import { resolveCredentialProxyBindHost } from '../container/container-runtime.js';

export function hostOutletUrl(bindHost: string | undefined, port: number, outlet: string): string {
  const host = !bindHost || bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}/${outlet}`;
}

export interface HostModelOptions {
  baseUrl?: string;
  codexBaseUrl?: string;
  env?: () => Record<string, string | undefined>;
  registerBearer?: typeof registerHostTurnBearer;
  run?: typeof runStructuredTurn;
  egressProxy?: string;
  runCodex?: typeof runCodexStructuredTurn;
}

export function createHostModelCapabilities(options: HostModelOptions = {}): HostModelCapabilities {
  const bindHost = resolveCredentialProxyBindHost(CREDENTIAL_PROXY_BIND_HOST);
  const baseUrl = options.baseUrl ?? hostOutletUrl(bindHost, CREDENTIAL_PROXY_PORT, 'claude-oauth');
  const codexBaseUrl = options.codexBaseUrl ?? hostOutletUrl(bindHost, CREDENTIAL_PROXY_PORT, CODEX_OAUTH_OUTLET);
  const registerBearer = options.registerBearer ?? registerHostTurnBearer;
  const run = options.run ?? runStructuredTurn;
  const runCodex = options.runCodex ?? runCodexStructuredTurn;
  const egressProxy = 'egressProxy' in options ? options.egressProxy : AI_EGRESS_PROXY;
  return {
    async structuredTurn(agentGroupId, request) {
      const activity = new TurnActivity();
      const { bearer, release } = registerBearer(
        { agentGroupId, sessionId: `host-turn:${randomUUID()}` },
        activity.mark,
      );
      try {
        if (request.runtime === 'codex') {
          return await runCodex({
            label: request.label,
            model: request.model,
            reasoningEffort: request.reasoningEffort ?? 'low',
            prompt: request.prompt,
            images: [],
            schema: request.schema,
            credential: { baseUrl: codexBaseUrl, bearer },
            env: options.env?.() ?? process.env,
            egressProxy,
            timeoutMs: request.timeoutMs,
            idleTimeoutMs: request.idleTimeoutMs,
            activity,
            scratchPrefix: 'nanoclaw-host-turn-codex-',
            signal: request.signal,
            onUsage: request.onUsage,
          });
        }
        return await run({
          label: request.label,
          model: request.model,
          content: request.prompt,
          reasoningEffort: request.reasoningEffort,
          onUsage: request.onUsage,
          schema: request.schema,
          timeoutMs: request.timeoutMs,
          idleTimeoutMs: request.idleTimeoutMs,
          activity,
          signal: request.signal,
          scratchPrefix: 'nanoclaw-host-turn-',
          env: (directory) => {
            const env = structuredTurnEnv({ baseUrl, bearer }, directory, options.env?.() ?? process.env);
            if (!env) throw new Error(`${request.label} has no Claude credential`);
            return env;
          },
        });
      } finally {
        release();
        request.onMaxIdleMs?.(activity.maxIdleMs);
      }
    },
  };
}
