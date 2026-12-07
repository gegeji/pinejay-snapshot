import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { loadConfig } from './core/config.js';
import { initializeDeploymentCapabilities } from './core/deployment-capabilities.js';
import { buildSystemPromptAddendum } from './core/destinations.js';
import { buildVerificationInstructions, normalizeHarnessPolicy } from './core/harness-policy.js';
import './shared/providers/index.js';
import { createProvider, type ProviderName } from './shared/providers/factory.js';
import {
  buildLookbackInstructions,
  callableNmemTools,
  lookbackRoutes,
  rememberLaunchLookback,
} from './core/lookback-instructions.js';
import { buildDataIndex, dataIndexLines } from './core/data-index.js';
import { DISABLED_EXTENSIONS_ENV, parseDisabledExtensionsEnv } from '@shared/extension-features.js';
import { effectiveMcpServers, unmountedMcpServers } from './shared/providers/mcp-tool-filter.js';
import { runPollLoop } from './core/poll-loop.js';
import { buildHostBridgeEnv, codexToolNamingNote } from './core/runtime-bridge.js';
import type { McpServerConfig } from './shared/providers/types.js';

function log(msg: string): void {
  console.error(`[agent-runner] ${msg}`);
}

const CWD = '/workspace/agent';

async function main(): Promise<void> {
  const deploymentInstructions = initializeDeploymentCapabilities();
  const config = loadConfig();
  const providerName = config.provider.toLowerCase() as ProviderName;

  log(`Starting v2 agent-runner (provider: ${providerName})`);

  const harnessPolicy = normalizeHarnessPolicy(config.harnessPolicy);

  const instructions = [
    deploymentInstructions,
    buildSystemPromptAddendum(config.assistantName || undefined),
    buildVerificationInstructions(harnessPolicy),
    codexToolNamingNote(providerName),
  ]
    .filter(Boolean)
    .join('\n\n');

  const additionalDirectories: string[] = [];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        additionalDirectories.push(fullPath);
      }
    }
    if (additionalDirectories.length > 0) {
      log(`Additional directories: ${additionalDirectories.join(', ')}`);
    }
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'shared', 'mcp-tools', 'index.ts');

  const mcpServers: Record<string, McpServerConfig> = {
    nanoclaw: {
      command: 'bun',
      args: ['run', mcpServerPath],
      env: {
        ...buildHostBridgeEnv(process.env),
        ...(config.mcpTools === undefined ? {} : { NANOCLAW_MCP_TOOL_ALLOW: JSON.stringify(config.mcpTools) }),
      },
    },
  };

  for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
    mcpServers[name] = serverConfig;
    log(`Additional MCP server: ${name} (${mcpServerLabel(serverConfig)})`);
  }
  for (const name of unmountedMcpServers(mcpServers, config.mcpServerToolAllow)) {
    log(`MCP server ${name} not mounted: its tool list is empty or missing`);
  }
  const mounted = effectiveMcpServers(mcpServers, config.mcpServerToolAllow);

  const provider = createProvider(providerName, {
    assistantName: config.assistantName || undefined,
    mcpServers: mounted.mcpServers,
    mcpServerToolAllow: mounted.mcpServerToolAllow,
    env: { ...process.env },
    additionalDirectories: additionalDirectories.length > 0 ? additionalDirectories : undefined,
    turnInactivityTimeoutMs: config.turnInactivityTimeoutMs,
    codexTurnTimeoutMs: config.codexTurnTimeoutMs,
    model: config.model,
    effort: config.effort,
  });

  const lookback = lookbackRoutes(
    callableNmemTools(mounted.mcpServers, mounted.mcpServerToolAllow),
    provider.archivesConversations === true,
  );
  rememberLaunchLookback(lookback);
  const olderHistoryTools = lookback.conversationRead;
  const dataIndex = buildDataIndex(
    dataIndexLines({
      selectedTools: config.mcpTools,
      env: process.env,
      disabledExtensions: parseDisabledExtensionsEnv(process.env[DISABLED_EXTENSIONS_ENV]),
      lookback,
    }),
  );
  const launchInstructions = [instructions, dataIndex, buildLookbackInstructions(lookback)]
    .filter(Boolean)
    .join('\n\n');

  await runPollLoop({
    olderHistoryTools,
    provider,
    providerName,
    cwd: CWD,
    agentGroupId: config.agentGroupId,
    harnessPolicy,
    systemContext: { instructions: launchInstructions },
    previewState: process.env.NANOCLAW_PREVIEW_STATE === '1',
    ...(config.toolAccess === 'none'
      ? { executionProfile: 'review' as const }
      : config.toolAccess === 'mcp-only'
        ? { executionProfile: 'mcp-only' as const }
        : {}),
  });
  setTimeout(() => process.exit(0), 0);
}

main().catch((err) => {
  log(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

function mcpServerLabel(config: McpServerConfig): string {
  return 'url' in config ? config.url : config.command;
}
