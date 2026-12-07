import { materializeCodexHome } from './codex-home.js';
import { registerProviderContainerConfig } from './provider-container-registry.js';

registerProviderContainerConfig('codex', (ctx) => {
  const mode = ctx.route.auth.mode === 'oauth' ? 'oauth' : 'proxy';

  const env: Record<string, string> = {};
  const groupModel = ctx.route.model;
  if (typeof groupModel !== 'string' || groupModel.trim() === '') {
    throw new Error(`Codex runtime route for ${ctx.agentGroupId} requires an explicit model`);
  }
  env.CODEX_MODEL = groupModel.trim();
  const mounts = materializeCodexHome(ctx.sessionDir, {
    mode,
    model: mode === 'proxy' ? env.CODEX_MODEL : undefined,
  });

  return { mounts, env };
});
