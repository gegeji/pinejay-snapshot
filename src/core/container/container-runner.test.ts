import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import { getAgentGroupImageTag, setAgentGroupImageTag } from '../../shared/db/agent-group-images.js';
import fs from 'node:fs';
import path from 'node:path';

const fixtureRoot = vi.hoisted(() => `/tmp/pinejay-container-test-${process.pid}-${Date.now()}`);
afterAll(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
import type { ContainerConfigContribution } from '../../shared/contracts/host-service.js';

const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: childProcessMocks.execFile, spawn: childProcessMocks.spawn };
});

import type { ContainerConfig } from './container-config.js';
import { configureContainerOwnership, installContainerServices } from './container-runner.js';
import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import {
  registerProviderContainerConfig,
  type ProviderContainerContribution,
} from '../../shared/providers/provider-container-registry.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

configureContainerOwnership({
  installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
  ledgerPath: `${fixtureRoot}/data/started-containers.json`,
});

registerProviderContainerConfig('claude', () => ({}));

const typingMocks = vi.hoisted(() => ({ stop: vi.fn() }));
vi.mock('../typing/typing-refresh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../typing/typing-refresh.js')>()),
  stopTypingRefresh: typingMocks.stop,
}));
const capabilityState = vi.hoisted(() => ({ unavailable: new Set<string>() }));

vi.mock('../../shared/config.js', async () => ({
  AI_EGRESS_PROXY: undefined,
  UNAVAILABLE_CAPABILITIES: capabilityState.unavailable,
  CONTAINER_IMAGE: 'nanoclaw-agent:test',
  CREDENTIAL_PROXY_PORT: 4321,
  DATA_DIR: `${fixtureRoot}/data`,
  GROUPS_DIR: `${fixtureRoot}/groups`,
  TIMEZONE: 'UTC',
}));

vi.mock('./container-runtime.js', async () => ({
  CONTAINER_RUNTIME_BIN: 'container',
  getCredentialProxyContainerHost: vi.fn(() => 'gateway.test'),
  hostGatewayArgs: () => [],
  hostUserArgs: () => [],
  readonlyMountArgs: (hostPath: string, containerPath: string) => [
    '--mount',
    `type=bind,source=${hostPath},target=${containerPath},readonly`,
  ],
  writableMountArgs: (hostPath: string, containerPath: string) => [
    '--mount',
    `type=bind,source=${hostPath},target=${containerPath}`,
  ],
  stopContainer: vi.fn(),
  stopContainerAsync: vi.fn(async () => undefined),
  forceKillBackingRuntime: vi.fn(() => false),
  forceKillBackingRuntimeAsync: vi.fn(async () => false),
  listNanoclawRuntimeContainerNames: vi.fn(async () => []),
  stopContainersUsingSessionPath: vi.fn(() => []),
}));

vi.mock('./container-ownership.js', () => ({
  containerInstallLabel: vi.fn((installId: string) => `nanoclaw-install=${installId}`),
  containerCreationReceiptPath: vi.fn(
    (_ledgerPath: string, name: string) => `${fixtureRoot}/data/container-creation-receipts/${name}.cid`,
  ),
  createOwnedContainerName: vi.fn((installId: string) => `nc-${installId}-test-container`),
  recordContainerBeforeSpawn: vi.fn((installId: string, _ledgerPath: string, containerName: string) => ({
    containerName,
    operationId: `operation-${installId}`,
    receiptPath: `${fixtureRoot}/data/container-creation-receipts/${containerName}.cid`,
  })),
  recordContainerRuntimeObserved: vi.fn(),
  recordContainerSpawnNotStarted: vi.fn(),
  recordContainerWrapperFinished: vi.fn(),
  reconcileContainerCreation: vi.fn((_installId: string, _ledgerPath: string, token: { containerName: string }) => ({
    containerName: token.containerName,
    removed: true,
    state: 'missing',
    runtimePresent: false,
    backingPresent: false,
    errors: [],
  })),
}));

vi.mock('../../shared/providers/index.js', () => ({}));

vi.mock('../../shared/db/agent-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/agent-groups.js')>();
  return { ...actual, getAgentGroup: vi.fn(actual.getAgentGroup) };
});
vi.mock('../../shared/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/connection.js')>();
  return {
    ...actual,
    getDb: vi.fn(() => {
      try {
        return actual.getDb();
      } catch {
        return {};
      }
    }),
    hasTable: vi.fn(() => false),
  };
});
vi.mock('./container-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./container-config.js')>();
  return { ...actual, buildSpawnConfig: vi.fn() };
});
vi.mock('../../shared/contracts/shared/ids.js', () => ({ newId: (prefix: string) => `${prefix}-fixed-test-id` }));

vi.mock('../../shared/groups-host/group-init.js', () => ({ initGroupFilesystem: vi.fn() }));
vi.mock('../../shared/groups-host/claude-md-compose.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/groups-host/claude-md-compose.js')>()),
  composeGroupClaudeMd: vi.fn(),
}));
vi.mock('../destinations/write-destinations.js', () => ({ writeDestinations: vi.fn() }));
vi.mock('../session/session-manager.js', () => ({
  sessionDir: (_agentGroupId: string, sessionId: string) => `${fixtureRoot}/data/v2-sessions/test-ag/${sessionId}`,
  outboundDbPath: (_agentGroupId: string, sessionId: string) =>
    `${fixtureRoot}/data/v2-sessions/test-ag/${sessionId}/outbound.db`,
  initSessionFolder: vi.fn(),
  markContainerRunning: vi.fn(),
  markContainerStopped: vi.fn(),
  openInboundDb: vi.fn(),
  writeOutboundDirect: vi.fn(),
  writeSessionRouting: vi.fn(),
}));
vi.mock('../../shared/mount-security/index.js', () => ({ validateAdditionalMounts: vi.fn(() => []) }));
vi.mock('./leftover-acks.js', () => ({ countLeftoverAcksBeforeSpawn: vi.fn() }));
vi.mock('../../shared/db/runtime-events.js', () => ({ recordRuntimeEvent: vi.fn() }));

const agentGroup: AgentGroup = {
  id: 'ag-1',
  name: 'Agent One',
  folder: 'agent-one',
  created_at: '2026-04-26T00:00:00.000Z',
};

const baseConfig: ContainerConfig = {
  mcpServers: {},
  packages: { apt: [], npm: [] },
  additionalMounts: [],
  skills: 'all',
  provider: 'claude',
  runtimeRoutes: {
    defaultRoute: 'primary',
    routes: {
      primary: {
        channel: 'claude-api-key',
        model: 'claude-test-model',
        outlet: 'anthropic',
      },
    },
  },
};

function seedImageBuildGroup(agentGroupId: string, imageTag: string | null = null): void {
  initMigratedTestDb();
  createAgentGroup({
    id: agentGroupId,
    name: 'Image Build Group',
    folder: agentGroupId,
    created_at: '2026-07-31T00:00:00.000Z',
  });
  seedGroupConfig(agentGroupId, { packagesApt: ['curl'] });
  if (imageTag) setAgentGroupImageTag(agentGroupId, imageTag);
}

const chronicleService = {
  name: 'chronicle',
  pathPrefix: '/chronicle',
  urlEnv: 'NANOCLAW_HOST_CHRONICLE_URL',
  bearerEnv: 'NANOCLAW_CHRONICLE_BEARER',
  agentGroupIdEnv: 'CHRONICLE_ACTOR',
  createHandler: () => () => undefined,
};
installContainerServices([chronicleService]);

const bridgeServices = [
  ['/video-transcription', 'NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL', 'NANOCLAW_VIDEO_TRANSCRIPTION_BEARER'],
  ['/browser-gateway', 'NANOCLAW_HOST_BROWSER_GATEWAY_URL', 'NANOCLAW_BROWSER_GATEWAY_BEARER'],
  ['/image-generation', 'NANOCLAW_HOST_IMAGE_GENERATION_URL', 'NANOCLAW_IMAGE_GENERATION_BEARER'],
].map(([pathPrefix, urlEnv, bearerEnv]) => ({
  name: pathPrefix.slice(1),
  pathPrefix,
  urlEnv,
  bearerEnv,
  createHandler: () => () => undefined,
}));

const envSettings = { get: (key: string) => process.env[key] || undefined, processEnv: () => ({}) };

async function envNmemContainerConfig(): Promise<ContainerConfigContribution> {
  const { createNmemContainerConfig } = await import('../../extensions/nmem/container-config.js');
  return createNmemContainerConfig(envSettings);
}

async function envNmemContainerService(): Promise<Parameters<typeof installContainerServices>[0][number]> {
  const { createNmemContainerService } = await import('../../extensions/nmem/nmem-outlet.js');
  return createNmemContainerService(envSettings);
}

async function withContainerSetup<T>(
  services: Parameters<typeof installContainerServices>[0],
  contributions: readonly ContainerConfigContribution[],
  run: () => Promise<T>,
): Promise<T> {
  const { installContainerConfigContributions } = await import('./container-runner.js');
  installContainerServices(services);
  installContainerConfigContributions(contributions);
  try {
    return await run();
  } finally {
    installContainerServices([chronicleService]);
    installContainerConfigContributions([]);
  }
}

describe('buildAgentGroupImage', () => {
  it('rebuilds the persisted migration tag without replacing it with a generated name', async () => {
    const fs = await import('node:fs');
    const { buildAgentGroupImage } = await import('./container-runner.js');
    fs.mkdirSync(`${fixtureRoot}/data`, { recursive: true });
    seedImageBuildGroup('migrated-image', 'private-registry/agent:chronicle');
    childProcessMocks.execFile.mockImplementationOnce((...args: unknown[]) => {
      (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, 'built', '');
    });
    try {
      await buildAgentGroupImage('migrated-image');
      expect(childProcessMocks.execFile).toHaveBeenLastCalledWith(
        'container',
        expect.arrayContaining(['-t', 'private-registry/agent:chronicle']),
        expect.any(Object),
        expect.any(Function),
      );
      expect(getAgentGroupImageTag('migrated-image')).toBe('private-registry/agent:chronicle');
    } finally {
      closeDb();
    }
  });
  it('uses an asynchronous shell-free argument vector and yields while the build is pending', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { buildAgentGroupImage } = await import('./container-runner.js');
    const agentGroupId = 'ag-async-image-success';
    const dataDir = `${fixtureRoot}/data`;
    const tmpDockerfile = path.join(dataDir, `Dockerfile.${agentGroupId}`);
    let finishBuild: (() => void) | undefined;

    fs.mkdirSync(dataDir, { recursive: true });
    fs.rmSync(tmpDockerfile, { force: true });
    seedImageBuildGroup(agentGroupId);
    childProcessMocks.execFile.mockImplementationOnce((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null, stdout?: string, stderr?: string) => void;
      finishBuild = () => callback(null, 'built', '');
      return undefined;
    });

    try {
      const buildPromise = buildAgentGroupImage(agentGroupId);

      expect(childProcessMocks.execFile).toHaveBeenCalledWith(
        'container',
        ['build', '-t', `nanoclaw-agent:${agentGroupId}`, '-f', tmpDockerfile, '.'],
        {
          cwd: dataDir,
          shell: false,
          maxBuffer: 8 * 1024 * 1024,
          timeout: 900_000,
        },
        expect.any(Function),
      );
      expect(fs.existsSync(tmpDockerfile)).toBe(true);

      let eventLoopTurnRan = false;
      await new Promise<void>((resolve) => {
        setImmediate(() => {
          eventLoopTurnRan = true;
          resolve();
        });
      });
      expect(eventLoopTurnRan).toBe(true);
      expect(getAgentGroupImageTag(agentGroupId)).toBeNull();

      expect(finishBuild).toBeTypeOf('function');
      finishBuild!();
      await buildPromise;

      expect(fs.existsSync(tmpDockerfile)).toBe(false);
      expect(getAgentGroupImageTag(agentGroupId)).toBe(`nanoclaw-agent:${agentGroupId}`);
    } finally {
      closeDb();
      fs.rmSync(tmpDockerfile, { force: true });
    }
  });

  it('propagates build failure, cleans up, and leaves the database image tag unchanged', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { buildAgentGroupImage } = await import('./container-runner.js');
    const agentGroupId = 'ag-async-image-failure';
    const dataDir = `${fixtureRoot}/data`;
    const tmpDockerfile = path.join(dataDir, `Dockerfile.${agentGroupId}`);

    fs.mkdirSync(dataDir, { recursive: true });
    fs.rmSync(tmpDockerfile, { force: true });
    seedImageBuildGroup(agentGroupId);
    childProcessMocks.execFile.mockImplementationOnce((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null, stdout?: string, stderr?: string) => void;
      setImmediate(() => callback(new Error('image build failed')));
      return undefined;
    });

    try {
      await expect(buildAgentGroupImage(agentGroupId)).rejects.toThrow('image build failed');
      expect(fs.existsSync(tmpDockerfile)).toBe(false);
      expect(getAgentGroupImageTag(agentGroupId)).toBeNull();
    } finally {
      closeDb();
      fs.rmSync(tmpDockerfile, { force: true });
    }
  });
});

const OAUTH = { mode: 'oauth' } as const;
const apiKey = (outlet: string) => ({ mode: 'api-key', outlet }) as const;

describe('buildContainerArgs', () => {
  it('injects native credential proxy env without changing the agent provider', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const contribution: ProviderContainerContribution = {
      env: { OPENCODE_HOME: '/workspace/opencode' },
    };
    const containerBearer = 'bg-bearer-test-123';
    const oldNmemApiUrl = process.env.NMEM_API_URL;
    const oldNmemApiKey = process.env.NMEM_API_KEY;
    const realNmemKey = 'nmem-real-key-5d1a9b-unique';
    process.env.NMEM_API_URL = 'http://127.0.0.1:14242';
    process.env.NMEM_API_KEY = realNmemKey;
    const { installContainerConfigContributions } = await import('./container-runner.js');
    const nmemContainerConfig = await envNmemContainerConfig();
    installContainerConfigContributions([nmemContainerConfig]);
    installContainerServices([chronicleService, await envNmemContainerService()]);
    try {
      const secretEnv: Record<string, string> = {};
      const args = await buildContainerArgs(
        [],
        'container-1',
        agentGroup,
        { ...baseConfig, provider: 'codex' },
        apiKey('zenmux'),
        contribution,
        undefined,
        containerBearer,
        undefined,
        undefined,
        secretEnv,
      );

      expect(args).toContain('TZ=UTC');
      expect(args).toContain('OPENCODE_HOME=/workspace/opencode');
      expect(args).toContain('OPENAI_BASE_URL=http://gateway.test:4321/zenmux/v1');
      expect(args).toContain('OPENAI_API_KEY');
      expect(secretEnv.OPENAI_API_KEY).toBe('bg-bearer-test-123');
      expect(args).toContain('NMEM_API_URL=http://gateway.test:4321/nmem');
      expect(args).toContain('NMEM_API_KEY');
      expect(secretEnv.NMEM_API_KEY).toBe(containerBearer);
      expect(args.some((arg) => arg.includes(realNmemKey) || arg.includes(containerBearer))).toBe(false);
      expect(Object.values(secretEnv)).not.toContain(realNmemKey);
      expect(args).toContain(
        'NANOCLAW_HOST_BRIDGE_FORWARD_KEYS=NANOCLAW_HOST_CHRONICLE_URL,NANOCLAW_CHRONICLE_BEARER,NMEM_API_URL,NMEM_API_KEY',
      );

      process.env.NMEM_API_URL = 'https://mem.example.test/remote-api';
      const remoteArgs = await buildContainerArgs(
        [],
        'container-1',
        agentGroup,
        baseConfig,
        apiKey('zenmux'),
        contribution,
      );
      expect(remoteArgs).toContain('NMEM_API_URL=http://gateway.test:4321/nmem');

      delete process.env.NMEM_API_URL;
      const unconfiguredArgs = await buildContainerArgs(
        [],
        'container-1',
        agentGroup,
        baseConfig,
        apiKey('zenmux'),
        contribution,
      );
      expect(unconfiguredArgs.some((arg) => arg.startsWith('NMEM_API_'))).toBe(false);
      expect(args).not.toContain('OPENAI_API_KEY=placeholder');
      expect(args).not.toContain('--add-host=host.docker.internal:host-gateway');
      expect(args.some((arg) => arg.startsWith('HTTPS_PROXY=') || arg.includes(':0.0.0.0'))).toBe(false);
      expect(baseConfig.provider).toBe('claude');
    } finally {
      installContainerConfigContributions([]);
      installContainerServices([chronicleService]);
      if (oldNmemApiUrl === undefined) {
        delete process.env.NMEM_API_URL;
      } else {
        process.env.NMEM_API_URL = oldNmemApiUrl;
      }
      if (oldNmemApiKey === undefined) {
        delete process.env.NMEM_API_KEY;
      } else {
        process.env.NMEM_API_KEY = oldNmemApiKey;
      }
    }
  });

  it('defaults credential provider to anthropic when unset', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };

    const args = await buildContainerArgs([], 'container-1', agentGroup, config, apiKey('anthropic'), {});

    expect(args).toContain('ANTHROPIC_BASE_URL=http://gateway.test:4321/anthropic');
  });

  it('routes claude-oauth through the proxy without exposing the host setup-token', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };
    const secretEnv: Record<string, string> = {};

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      OAUTH,
      {},
      undefined,
      'bg-bearer-test-789',
      undefined,
      undefined,
      secretEnv,
    );

    expect(args).toContain('ANTHROPIC_BASE_URL=http://gateway.test:4321/claude-oauth');
    expect(args).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('bg-bearer-test-789');
    expect(args).not.toContain('ANTHROPIC_API_KEY');
    expect(args).toContain('NANOCLAW_HOST_CHRONICLE_URL=http://gateway.test:4321/chronicle');
    expect(args).toContain('NANOCLAW_HOST_BRIDGE_FORWARD_KEYS=NANOCLAW_HOST_CHRONICLE_URL,NANOCLAW_CHRONICLE_BEARER');
  });

  it.each([
    ['codex', { provider: 'codex' }, OAUTH],
    ['claude api-key', { provider: 'claude' }, apiKey('anthropic')],
    ['claude oauth', { provider: 'claude' }, OAUTH],
  ] as const)(
    'gives a %s container no widget reviewer credential; the Host runs the reviewer',
    async (_label, overrides, auth) => {
      const { buildContainerArgs } = await import('./container-runner.js');
      const config = { ...baseConfig, ...overrides } as ContainerConfig;
      const secretEnv: Record<string, string> = {};

      const args = await buildContainerArgs(
        [],
        'container-1',
        agentGroup,
        config,
        auth,
        {},
        undefined,
        'bg-bearer-review-456',
        undefined,
        undefined,
        secretEnv,
      );

      expect(args.some((arg) => arg.startsWith('NANOCLAW_WIDGET_REVIEWER_'))).toBe(false);
      expect(Object.keys(secretEnv).some((key) => key.startsWith('NANOCLAW_WIDGET_REVIEWER_'))).toBe(false);
      expect(args.some((arg) => arg.includes('bg-bearer-review-456'))).toBe(false);
    },
  );

  it('keeps ANTHROPIC_* proxy env for a Claude API key route', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = {
      ...baseConfig,
      provider: 'claude',
    };

    const secretEnv: Record<string, string> = {};
    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      apiKey('anthropic'),
      {},
      undefined,
      'bg-1',
      undefined,
      undefined,
      secretEnv,
    );

    expect(args).toContain('ANTHROPIC_BASE_URL=http://gateway.test:4321/anthropic');
    expect(args).toContain('ANTHROPIC_API_KEY');
    expect(secretEnv.ANTHROPIC_API_KEY).toBe('bg-1');
  });

  it('treats an unset provider as the OpenAI family on an API key route', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: undefined };

    const secretEnv: Record<string, string> = {};
    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      apiKey('codex-main'),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      secretEnv,
    );

    expect(args).toContain('OPENAI_BASE_URL=http://gateway.test:4321/codex-main/v1');
    expect(secretEnv.OPENAI_API_KEY).toBe('placeholder');
  });

  it('injects OpenAI-compatible proxy env for a Codex API key route', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = {
      ...baseConfig,
      provider: 'codex',
    };
    const containerBearer = 'bg-bearer-test-456';
    const secretEnv: Record<string, string> = {};

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      apiKey('codex-main'),
      {},
      undefined,
      containerBearer,
      undefined,
      undefined,
      secretEnv,
    );

    expect(args).toContain('OPENAI_BASE_URL=http://gateway.test:4321/codex-main/v1');
    expect(args).toContain('OPENAI_API_KEY');
    expect(secretEnv.OPENAI_API_KEY).toBe('bg-bearer-test-456');
    expect(args).not.toContain('ANTHROPIC_BASE_URL=http://gateway.test:4321/codex-main');
    expect(args).not.toContain('ANTHROPIC_API_KEY');
  });

  it('sends a Codex OAuth route to the codex-oauth outlet with only its container bearer, as a secret', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = {
      ...baseConfig,
      provider: 'codex',
    };
    const secretEnv: Record<string, string> = {};

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      OAUTH,
      {},
      undefined,
      'bg-bearer-test-456',
      undefined,
      undefined,
      secretEnv,
    );

    expect(args).toContain('OPENAI_BASE_URL=http://gateway.test:4321/codex-oauth');
    expect(args).toContain('OPENAI_API_KEY');
    expect(args.some((a) => a.startsWith('OPENAI_API_KEY='))).toBe(false);
    expect(secretEnv.OPENAI_API_KEY).toBe('bg-bearer-test-456');
    for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      expect(
        args.some((a) => a === name || a.startsWith(`${name}=`)),
        `${name} must be absent in Codex OAuth`,
      ).toBe(false);
    }
  });

  it.each([
    ['defaults codex reasoning effort to xhigh', {}, 'xhigh'],
    ['lowers it with the durable effort field', { effort: 'medium' }, 'medium'],
    ['lowers it with the file-only codexReasoningEffort field', { codexReasoningEffort: 'medium' }, 'medium'],
  ] as const)('%s', async (_label, overrides, expected) => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'codex', ...overrides };

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      apiKey('codex-zenmux'),
      {},
      undefined,
      'bg-1',
    );

    expect(args).toContain(`NANOCLAW_CODEX_REASONING_EFFORT=${expected}`);
    expect(args).toContain('NANOCLAW_CODEX_SERVICE_TIER=default');
  });

  it('passes selected Codex speed without changing effort', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'codex', codexServiceTier: 'fast', effort: 'high' };
    const args = await buildContainerArgs([], 'container-1', agentGroup, config, apiKey('codex-zenmux'), {});
    expect(args).toContain('NANOCLAW_CODEX_SERVICE_TIER=fast');
    expect(args).toContain('NANOCLAW_CODEX_REASONING_EFFORT=high');
    const other = await buildContainerArgs(
      [],
      'container-2',
      agentGroup,
      { ...config, provider: 'claude' },
      apiKey('anthropic'),
      {},
    );
    expect(other.some((arg) => arg.startsWith('NANOCLAW_CODEX_SERVICE_TIER='))).toBe(false);
  });

  it('does not inject NANOCLAW_CODEX_REASONING_EFFORT for non-codex providers', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      config,
      apiKey('codex-zenmux'),
      {},
      undefined,
      'bg-1',
    );

    expect(args.some((a) => typeof a === 'string' && a.startsWith('NANOCLAW_CODEX_REASONING_EFFORT='))).toBe(false);
  });

  it('injects provider-independent host-service bridge URLs for codex/oauth', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = {
      ...baseConfig,
      provider: 'codex',
    };

    const args = await withContainerSetup([chronicleService, ...bridgeServices], [], () =>
      buildContainerArgs([], 'container-1', agentGroup, config, OAUTH, {}, undefined, 'bg-1'),
    );

    expect(args).toContain('NANOCLAW_HOST_CHRONICLE_URL=http://gateway.test:4321/chronicle');
    expect(args).toContain('NANOCLAW_HOST_BROWSER_GATEWAY_URL=http://gateway.test:4321/browser-gateway');
    expect(args).toContain('NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL=http://gateway.test:4321/video-transcription');
    expect(args).toContain('NANOCLAW_HOST_IMAGE_GENERATION_URL=http://gateway.test:4321/image-generation');
  });

  it('gives a mail-enabled container no Agently credential directory variable', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const secretEnv: Record<string, string> = {};
    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      { ...baseConfig, provider: 'claude', agentlyMailEnabled: true },
      apiKey('anthropic'),
      {},
      undefined,
      'synthetic-bearer',
      undefined,
      undefined,
      secretEnv,
    );

    expect(args.some((arg) => arg.startsWith('AGENTLY_CLI_CONFIG_DIR'))).toBe(false);
    expect(args.some((arg) => arg.includes('agently-cli'))).toBe(false);
    expect(Object.keys(secretEnv).some((name) => name.startsWith('AGENTLY'))).toBe(false);
  });

  it('forwards the unavailable-capability declaration only when the deployment sets one', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };

    const plain = await buildContainerArgs([], 'container-1', agentGroup, config, apiKey('anthropic'), {});
    expect(plain.some((arg) => arg.startsWith('NANOCLAW_UNAVAILABLE_CAPABILITIES='))).toBe(false);

    capabilityState.unavailable.add('x_scrape').add('browser');
    try {
      const args = await buildContainerArgs([], 'container-1', agentGroup, config, apiKey('anthropic'), {});
      expect(args).toContain('NANOCLAW_UNAVAILABLE_CAPABILITIES=x_scrape,browser');
    } finally {
      capabilityState.unavailable.clear();
    }
  });

  it('injects the host-service bridge for non-codex families too (claude)', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };

    const args = await withContainerSetup([chronicleService, ...bridgeServices], [], () =>
      buildContainerArgs([], 'container-1', agentGroup, config, apiKey('anthropic'), {}),
    );

    expect(args).toContain('NANOCLAW_HOST_CHRONICLE_URL=http://gateway.test:4321/chronicle');
    expect(args).toContain('NANOCLAW_HOST_BROWSER_GATEWAY_URL=http://gateway.test:4321/browser-gateway');
    expect(args).toContain('NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL=http://gateway.test:4321/video-transcription');
    expect(args).toContain('NANOCLAW_HOST_IMAGE_GENERATION_URL=http://gateway.test:4321/image-generation');
  });

  it('withholds business service endpoints and memory secrets from an evidence-only group', async () => {
    const { buildContainerArgs, installContainerConfigContributions } = await import('./container-runner.js');
    const previousUrl = process.env.NMEM_API_URL,
      previousKey = process.env.NMEM_API_KEY;
    process.env.NMEM_API_URL = 'https://memory.example.test';
    process.env.NMEM_API_KEY = 'synthetic-key';
    const nmemContainerConfig = await envNmemContainerConfig();
    installContainerConfigContributions([
      { name: 'evidence-only', allowSharedData: (id) => id !== agentGroup.id },
      nmemContainerConfig,
    ]);
    installContainerServices([
      chronicleService,
      ...bridgeServices,
      await envNmemContainerService(),
      {
        ...chronicleService,
        name: 'inspection',
        pathPrefix: '/inspection',
        urlEnv: 'INSPECTION_URL',
        bearerEnv: 'INSPECTION_BEARER',
        agentGroupIdEnv: undefined,
        agentGroupIds: [agentGroup.id],
      },
    ]);
    try {
      const secretEnv: Record<string, string> = {};
      const args = await buildContainerArgs(
        [],
        'container-1',
        agentGroup,
        { ...baseConfig, provider: 'codex' },
        OAUTH,
        {},
        undefined,
        'synthetic-bearer',
        undefined,
        undefined,
        secretEnv,
      );
      expect(args.some((arg) => arg.startsWith('NMEM_API_URL='))).toBe(false);
      expect(secretEnv.NMEM_API_KEY).toBeUndefined();
      expect(secretEnv.NANOCLAW_CHRONICLE_BEARER).toBeUndefined();
      expect(args.some((arg) => arg.startsWith('NANOCLAW_HOST_CHRONICLE_URL='))).toBe(false);
      for (const service of bridgeServices) {
        expect(args.some((arg) => arg.startsWith(`${service.urlEnv}=`))).toBe(false);
        expect(secretEnv[service.bearerEnv]).toBeUndefined();
      }
      expect(args).toContain('INSPECTION_URL=http://gateway.test:4321/inspection');
      expect(secretEnv.INSPECTION_BEARER).toBe('synthetic-bearer');
    } finally {
      if (previousUrl === undefined) delete process.env.NMEM_API_URL;
      else process.env.NMEM_API_URL = previousUrl;
      if (previousKey === undefined) delete process.env.NMEM_API_KEY;
      else process.env.NMEM_API_KEY = previousKey;
      installContainerConfigContributions([]);
      installContainerServices([chronicleService]);
    }
  });

  it('gives a group-scoped container service only to the groups it serves', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };
    installContainerServices([{ ...chronicleService, agentGroupIds: ['chronicle_agent'] }, ...bridgeServices]);
    try {
      const build = async (group: AgentGroup) => {
        const secretEnv: Record<string, string> = {};
        const args = await buildContainerArgs(
          [],
          'container-1',
          group,
          config,
          apiKey('anthropic'),
          {},
          undefined,
          'bg-scope-1',
          undefined,
          undefined,
          secretEnv,
        );
        return { args, secretEnv };
      };

      const other = await build(agentGroup);
      expect(other.args.some((arg) => arg.startsWith('NANOCLAW_HOST_CHRONICLE_URL='))).toBe(false);
      expect(other.args.some((arg) => arg.startsWith('CHRONICLE_ACTOR='))).toBe(false);
      expect(other.args.some((arg) => arg.includes('NANOCLAW_CHRONICLE_BEARER,'))).toBe(false);
      expect(other.args).not.toContain('NANOCLAW_CHRONICLE_BEARER');
      expect(other.secretEnv.NANOCLAW_CHRONICLE_BEARER).toBeUndefined();
      expect(other.secretEnv.NANOCLAW_BROWSER_GATEWAY_BEARER).toBe('bg-scope-1');

      const served = await build({ ...agentGroup, id: 'chronicle_agent' });
      expect(served.args).toContain('NANOCLAW_HOST_CHRONICLE_URL=http://gateway.test:4321/chronicle');
      expect(served.args).toContain('CHRONICLE_ACTOR=chronicle_agent');
      expect(served.secretEnv.NANOCLAW_CHRONICLE_BEARER).toBe('bg-scope-1');
    } finally {
      installContainerServices([chronicleService]);
    }
  });

  it('injects and forwards every declared service bearer, image generation included', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const config: ContainerConfig = { ...baseConfig, provider: 'claude' };
    const secretEnv: Record<string, string> = {};

    const args = await withContainerSetup([chronicleService, ...bridgeServices], [], () =>
      buildContainerArgs(
        [],
        'container-1',
        agentGroup,
        config,
        apiKey('anthropic'),
        {},
        undefined,
        'bg-img-1',
        undefined,
        undefined,
        secretEnv,
      ),
    );

    const forwarded = args
      .find((arg) => arg.startsWith('NANOCLAW_HOST_BRIDGE_FORWARD_KEYS='))!
      .split('=')[1]
      .split(',');
    for (const name of [
      'NANOCLAW_IMAGE_GENERATION_BEARER',
      'NANOCLAW_BROWSER_GATEWAY_BEARER',
      'NANOCLAW_VIDEO_TRANSCRIPTION_BEARER',
      'NANOCLAW_CHRONICLE_BEARER',
    ]) {
      expect(args).toContain(name);
      expect(secretEnv[name]).toBe('bg-img-1');
      expect(forwarded).toContain(name);
    }
    expect(args.some((arg) => arg.includes('bg-img-1'))).toBe(false);
  });

  it('refuses an extension variable that would override one the core set', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const shadowing: ContainerConfigContribution = {
      name: 'shadowing',
      env: () => [{ name: 'NANOCLAW_AGENT_GROUP_ID', value: 'other-group' }],
    };
    await expect(
      withContainerSetup([chronicleService], [shadowing], () =>
        buildContainerArgs([], 'container-1', agentGroup, baseConfig, apiKey('zenmux'), {}),
      ),
    ).rejects.toThrow('cannot set variable NANOCLAW_AGENT_GROUP_ID');
  });

  it('injects runtime identity env when provided', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const runtimeIdentity = {
      incarnationId: 'inc-test-123',
      startedAt: '2026-05-03T00:00:00.000Z',
    };

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      baseConfig,
      apiKey('zenmux'),
      {},
      runtimeIdentity,
    );

    expect(args).toContain('NANOCLAW_CONTAINER_INCARNATION_ID=inc-test-123');
    expect(args).toContain('NANOCLAW_CONTAINER_STARTED_AT=2026-05-03T00:00:00.000Z');
  });

  it('injects entity-chain identity env for runtime_events emits', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');

    const args = await buildContainerArgs(
      [],
      'container-1',
      agentGroup,
      baseConfig,
      apiKey('zenmux'),
      {},
      undefined,
      undefined,
      'sess-xyz',
    );

    expect(args).toContain('NANOCLAW_AGENT_GROUP_ID=ag-1');
    expect(args).toContain('NANOCLAW_SESSION_ID=sess-xyz');
  });

  it('injects the resolved nMem capability for the built-in governance MCP', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const nmemContainerConfig = await envNmemContainerConfig();
    const config: ContainerConfig = { ...baseConfig, nmemCapability: 'curate' };
    const args = await withContainerSetup([chronicleService], [nmemContainerConfig], () =>
      buildContainerArgs([], 'container-1', agentGroup, config, apiKey('zenmux'), {}),
    );
    expect(args).toContain('NANOCLAW_NMEM_CAPABILITY=curate');
  });

  it('omits NANOCLAW_SESSION_ID when no session id is threaded through', async () => {
    const { buildContainerArgs } = await import('./container-runner.js');

    const args = await buildContainerArgs([], 'container-1', agentGroup, baseConfig, apiKey('zenmux'), {});

    expect(args).toContain('NANOCLAW_AGENT_GROUP_ID=ag-1');
    expect(args.some((a) => a.startsWith('NANOCLAW_SESSION_ID='))).toBe(false);
  });
});

describe('mount isolation (review_fork safety invariant)', () => {
  it('mounts do not include other agent groups private files (review_fork safety invariant)', async () => {
    const { buildMounts } = await import('./container-runner.js');

    const groupA: AgentGroup = {
      id: 'ag-isolation-test',
      name: 'Agent A',
      folder: 'agent_a',
      created_at: '2026-05-08T00:00:00.000Z',
    };

    const session: Session = {
      id: 'sess-isolation-test',
      agent_group_id: groupA.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-05-08T00:00:00.000Z',
    };

    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      provider: 'claude',
    };

    const contribution: ProviderContainerContribution = {};

    const mounts = buildMounts(groupA, session, config, contribution);

    for (const m of mounts) {
      expect(m.hostPath).not.toMatch(/groups\/system_hermes/);
      expect(m.hostPath).not.toMatch(/groups\/agent_b/);
      expect(m.hostPath).not.toMatch(/user-profile\.md/);
      expect(m.hostPath).not.toMatch(/curation_rules\.md/);
    }

    const agentMount = mounts.find((m) => m.containerPath === '/workspace/agent');
    expect(agentMount).toBeDefined();
    expect(agentMount!.hostPath).toContain('agent_a');
    expect(agentMount!.hostPath).not.toContain('agent_b');
  });

  it('does not mount a Claude home into non-Claude containers', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const group = {
      id: 'ag-no-claude-home',
      name: 'Non Claude',
      folder: 'agent_no_claude_home',
      created_at: '2026-07-21T00:00:00.000Z',
    } as AgentGroup;
    const session = {
      id: 'sess-no-claude-home',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-21T00:00:00.000Z',
    } as Session;
    const base = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
    };
    for (const provider of ['codex']) {
      const mounts = buildMounts(group, session, { ...base, provider } as ContainerConfig, {});
      expect(mounts.some((mount) => mount.containerPath === '/home/node/.claude')).toBe(false);
      expect(mounts.some((mount) => mount.containerPath === '/app/host-plugin')).toBe(false);
    }
  });

  it('mounts the Host skill plugin read-only into Claude containers', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const group = {
      id: 'ag-claude-plugin-mount',
      name: 'Claude Plugin Mount',
      folder: 'agent_claude_plugin_mount',
      created_at: '2026-07-21T00:00:00.000Z',
    } as AgentGroup;
    const session = {
      id: 'sess-claude-plugin-mount',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-21T00:00:00.000Z',
    } as Session;
    const config = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      provider: 'claude',
    } as ContainerConfig;
    const mount = buildMounts(group, session, config, {}).find((m) => m.containerPath === '/app/host-plugin');
    expect(mount?.readonly).toBe(true);
    expect(mount?.hostPath).toMatch(/v2-sessions\/ag-claude-plugin-mount\/\.host-plugin$/);
  });
});

describe('buildMounts shared contracts', () => {
  it('mounts the checkout shared contract directory read-only at /app/shared', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const group = {
      id: 'ag-shared-contracts',
      name: 'Shared Contracts',
      folder: 'agent_shared_contracts',
      created_at: '2026-07-21T00:00:00.000Z',
    } as AgentGroup;
    const session = {
      id: 'sess-shared-contracts',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-21T00:00:00.000Z',
    } as Session;
    const config = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      provider: 'claude',
    } as ContainerConfig;

    const mounts = buildMounts(group, session, config, {});
    const shared = mounts.filter((mount) => mount.containerPath === '/app/shared');
    const runner = mounts.find((mount) => mount.containerPath === '/app/src');

    expect(shared).toHaveLength(1);
    expect(shared[0]?.readonly).toBe(true);
    expect(shared[0]?.hostPath.split(path.sep).slice(-4)).toEqual(['src', 'shared', 'contracts', 'shared']);
    expect(path.resolve(shared[0]!.hostPath, '..', '..', '..', '..')).toBe(
      path.resolve(runner!.hostPath, '..', '..', '..'),
    );
  });
});

describe('buildMounts extension contributions', () => {
  it('appends contributed mounts after the provider and shows each contributor the planned mounts', async () => {
    const { buildMounts, installContainerConfigContributions } = await import('./container-runner.js');
    const group = {
      id: 'ag-contributed-mounts',
      name: 'Contributed',
      folder: 'agent_contributed_mounts',
      created_at: '2026-10-01T00:00:00.000Z',
    } as AgentGroup;
    const session = {
      id: 'sess-contributed-mounts',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-10-01T00:00:00.000Z',
    } as Session;
    const seen: string[][] = [];
    installContainerConfigContributions([
      {
        name: 'feature-cache',
        mounts: ({ agentGroupId, mounts }) => {
          seen.push(mounts.map((mount) => mount.containerPath));
          return [{ hostPath: `/tmp/${agentGroupId}`, containerPath: '/workspace/feature', readonly: true }];
        },
      },
    ]);
    try {
      const mounts = buildMounts(
        group,
        session,
        {
          mcpServers: {},
          packages: { apt: [], npm: [] },
          additionalMounts: [],
          skills: 'all',
          provider: 'codex',
        } as ContainerConfig,
        { mounts: [{ hostPath: '/tmp/provider', containerPath: '/workspace/provider', readonly: true }] },
      );
      expect(seen[0]).toContain('/workspace/provider');
      expect(mounts.find((mount) => mount.containerPath === '/workspace/feature')).toEqual({
        hostPath: '/tmp/ag-contributed-mounts',
        containerPath: '/workspace/feature',
        readonly: true,
      });
    } finally {
      installContainerConfigContributions([]);
    }
  });
});

describe('buildMounts without a reviewer Codex home', () => {
  const CODEX_HOME = '/home/node/.codex';

  const group = {
    id: 'ag-reviewer-codex-home',
    name: 'Reviewer Codex Home',
    folder: 'agent_reviewer_codex_home',
    created_at: '2026-08-17T00:00:00.000Z',
  } as AgentGroup;
  const session = {
    id: 'sess-reviewer-codex-home',
    agent_group_id: group.id,
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: '2026-08-17T00:00:00.000Z',
  } as Session;
  const base = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
  };

  beforeEach(async () => {
    const { installContainerConfigContributions } = await import('./container-runner.js');
    const { widgetHostExtension } = await import('../../extensions/widget-renderer/extension.js');
    const contributions: ContainerConfigContribution[] = [];
    const api = new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'contributeContainerConfig') {
            return (contribution: ContainerConfigContribution) => contributions.push(contribution);
          }
          if (key === 'install') {
            return {
              runtimeBoard: { bindHost: '127.0.0.1', port: 3010, publicOrigin: '' },
              storageRoots: () => ({ cacheRoot: `${fixtureRoot}/cache` }),
            };
          }
          if (key === 'settings') return { get: () => undefined, processEnv: () => ({}) };
          return () => undefined;
        },
      },
    );
    widgetHostExtension.setup(api as never);
    installContainerConfigContributions(contributions);
  });
  afterEach(async () => {
    const { installContainerConfigContributions } = await import('./container-runner.js');
    installContainerConfigContributions([]);
  });

  it('mounts no Codex home for providers that contribute none', async () => {
    const { buildMounts } = await import('./container-runner.js');
    for (const provider of ['claude']) {
      const mounts = buildMounts(group, session, { ...base, provider } as ContainerConfig, {});
      expect(mounts.filter((mount) => mount.containerPath === CODEX_HOME)).toEqual([]);
    }
  });
});

const wordbankPath = vi.fn(() => '/tmp/nanoclaw-test-kb/language/wordbank');

describe('buildMounts global wordbank mount', () => {
  const WORDBANK_CONTAINER_PATH = '/workspace/extra/kb/language/wordbank';

  beforeEach(async () => {
    const { installContainerConfigContributions } = await import('./container-runner.js');
    const { createWordbankContainerConfig } = await import('../../extensions/word-daily/wordbank-mount.js');
    const wordbankContainerConfig = createWordbankContainerConfig(wordbankPath);
    installContainerConfigContributions([wordbankContainerConfig]);
  });

  afterEach(async () => {
    const { installContainerConfigContributions } = await import('./container-runner.js');
    installContainerConfigContributions([]);
  });

  const group: AgentGroup = {
    id: 'ag-wordbank-test',
    name: 'Wordbank Group',
    folder: 'agent_wordbank',
    created_at: '2026-07-14T00:00:00.000Z',
  };

  const session: Session = {
    id: 'sess-wordbank-test',
    agent_group_id: group.id,
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: '2026-07-14T00:00:00.000Z',
  };

  const config: ContainerConfig = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
    provider: 'claude',
  };

  it('removes shared business mounts while preserving the read-only inspection source and session workspace', async () => {
    const { buildMounts, installContainerConfigContributions } = await import('./container-runner.js');
    const { createWordbankContainerConfig } = await import('../../extensions/word-daily/wordbank-mount.js');
    const wordbankContainerConfig = createWordbankContainerConfig(wordbankPath);
    installContainerConfigContributions([
      wordbankContainerConfig,
      {
        name: 'evidence-only',
        allowSharedData: () => false,
        mounts: () => [{ hostPath: '/synthetic/source', containerPath: '/workspace/source', readonly: true }],
      },
    ]);
    try {
      const mounts = buildMounts(
        group,
        session,
        {
          ...config,
          agentlyMailEnabled: true,
          additionalMounts: [{ hostPath: '/synthetic/business', containerPath: 'business', readonly: false }],
        },
        {},
      );
      expect(mounts.some((m) => m.containerPath === WORDBANK_CONTAINER_PATH)).toBe(false);
      expect(
        mounts.some(
          (m) =>
            m.containerPath.includes('agently') ||
            m.containerPath.includes('global') ||
            m.containerPath.includes('business'),
        ),
      ).toBe(false);
      expect(mounts.find((m) => m.containerPath === '/workspace/source')?.readonly).toBe(true);
      expect(mounts.some((m) => m.containerPath === '/workspace')).toBe(true);
    } finally {
      installContainerConfigContributions([]);
    }
  });

  it('mounts no Agently credential directory for a mail-enabled group', async () => {
    const { buildMounts } = await import('./container-runner.js');

    const mounts = buildMounts(group, session, { ...config, agentlyMailEnabled: true }, {});

    expect(mounts.filter((m) => m.containerPath.includes('agently') || m.hostPath.includes('agently-cli'))).toEqual([]);
  });

  it('mounts the wordbank read-only for a group with no kb additional mounts', async () => {
    const { buildMounts } = await import('./container-runner.js');

    const mounts = buildMounts(group, session, config, {});

    const wordbank = mounts.find((m) => m.containerPath === WORDBANK_CONTAINER_PATH);
    expect(wordbank).toBeDefined();
    expect(wordbank!.readonly).toBe(true);
    expect(wordbank!.hostPath).toBe('/tmp/nanoclaw-test-kb/language/wordbank');
  });

  it('lays a read-only wordbank over a writable kb/language parent (book QA)', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const { validateAdditionalMounts } = await import('../../shared/mount-security/index.js');

    vi.mocked(validateAdditionalMounts).mockReturnValueOnce([
      { hostPath: '/tmp/nanoclaw-test-kb/language', containerPath: '/workspace/extra/kb/language', readonly: false },
    ]);
    const bookConfig: ContainerConfig = {
      ...config,
      additionalMounts: [{ hostPath: '/tmp/nanoclaw-test-kb/language', containerPath: 'kb/language', readonly: false }],
    };

    const mounts = buildMounts(group, session, bookConfig, {});

    const wordbank = mounts.find((m) => m.containerPath === WORDBANK_CONTAINER_PATH);
    expect(wordbank?.readonly).toBe(true);
    const parentIdx = mounts.findIndex((m) => m.containerPath === '/workspace/extra/kb/language');
    const childIdx = mounts.findIndex((m) => m.containerPath === WORDBANK_CONTAINER_PATH);
    expect(parentIdx).toBeGreaterThanOrEqual(0);
    expect(childIdx).toBeGreaterThan(parentIdx);
  });

  it('lays a read-only wordbank over a full-scope book group, whose read-only kb holds a writable kb/language', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const { validateAdditionalMounts } = await import('../../shared/mount-security/index.js');

    vi.mocked(validateAdditionalMounts).mockReturnValueOnce([
      { hostPath: '/tmp/nanoclaw-test-kb', containerPath: '/workspace/extra/kb', readonly: true },
      { hostPath: '/tmp/nanoclaw-test-kb/epub', containerPath: '/workspace/extra/kb/epub', readonly: false },
      { hostPath: '/tmp/nanoclaw-test-kb/language', containerPath: '/workspace/extra/kb/language', readonly: false },
    ]);
    const fullBookConfig: ContainerConfig = {
      ...config,
      additionalMounts: [
        { hostPath: '/tmp/nanoclaw-test-kb', containerPath: 'kb', readonly: true },
        { hostPath: '/tmp/nanoclaw-test-kb/epub', containerPath: 'kb/epub', readonly: false },
        { hostPath: '/tmp/nanoclaw-test-kb/language', containerPath: 'kb/language', readonly: false },
      ],
    };

    const mounts = buildMounts(group, session, fullBookConfig, {});

    const wordbank = mounts.find((m) => m.containerPath === WORDBANK_CONTAINER_PATH);
    expect(wordbank?.readonly).toBe(true);
    expect(wordbank?.hostPath).toBe('/tmp/nanoclaw-test-kb/language/wordbank');
    const languageIdx = mounts.findIndex((m) => m.containerPath === '/workspace/extra/kb/language');
    expect(mounts.findIndex((m) => m.containerPath === WORDBANK_CONTAINER_PATH)).toBeGreaterThan(languageIdx);
  });

  it('refuses to start with a writable mount exactly at the wordbank path, and keeps a read-only one', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const { validateAdditionalMounts } = await import('../../shared/mount-security/index.js');
    const at = (readonly: boolean): ContainerConfig => ({
      ...config,
      additionalMounts: [
        { hostPath: '/tmp/nanoclaw-test-kb/language/wordbank', containerPath: 'kb/language/wordbank', readonly },
      ],
    });

    vi.mocked(validateAdditionalMounts).mockReturnValueOnce([
      { hostPath: '/tmp/nanoclaw-test-kb/language/wordbank', containerPath: WORDBANK_CONTAINER_PATH, readonly: false },
    ]);
    expect(() => buildMounts(group, session, at(false), {})).toThrow(/writable mount at .*wordbank/);

    vi.mocked(validateAdditionalMounts).mockReturnValueOnce([
      { hostPath: '/tmp/nanoclaw-test-kb/language/wordbank', containerPath: WORDBANK_CONTAINER_PATH, readonly: true },
    ]);
    const mounts = buildMounts(group, session, at(true), {});
    expect(mounts.filter((m) => m.containerPath === WORDBANK_CONTAINER_PATH)).toEqual([
      expect.objectContaining({ readonly: true }),
    ]);
  });

  it('treats a read-only kb parent of the same tree as coverage', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const { validateAdditionalMounts } = await import('../../shared/mount-security/index.js');

    vi.mocked(validateAdditionalMounts).mockReturnValueOnce([
      { hostPath: '/tmp/nanoclaw-test-kb', containerPath: '/workspace/extra/kb', readonly: true },
    ]);
    const roKbConfig: ContainerConfig = {
      ...config,
      additionalMounts: [{ hostPath: '/tmp/nanoclaw-test-kb', containerPath: 'kb', readonly: true }],
    };

    const mounts = buildMounts(group, session, roKbConfig, {});

    expect(mounts.some((m) => m.containerPath === WORDBANK_CONTAINER_PATH)).toBe(false);
  });

  it('does NOT treat a kb-prefixed mount of a different host tree as coverage', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const { validateAdditionalMounts } = await import('../../shared/mount-security/index.js');

    vi.mocked(validateAdditionalMounts).mockReturnValueOnce([
      {
        hostPath: '/tmp/nanoclaw-test-other-repo/language',
        containerPath: '/workspace/extra/kb/language',
        readonly: false,
      },
    ]);
    const collidingConfig: ContainerConfig = {
      ...config,
      additionalMounts: [
        { hostPath: '/tmp/nanoclaw-test-other-repo/language', containerPath: 'kb/language', readonly: false },
      ],
    };

    const mounts = buildMounts(group, session, collidingConfig, {});

    const wordbank = mounts.find((m) => m.containerPath === WORDBANK_CONTAINER_PATH);
    expect(wordbank).toBeDefined();
    expect(wordbank!.hostPath).toBe('/tmp/nanoclaw-test-kb/language/wordbank');
  });

  it('skips the wordbank mount when MyKnowledgeBase is disabled', async () => {
    const { buildMounts } = await import('./container-runner.js');
    wordbankPath.mockReturnValueOnce('');

    const mounts = buildMounts(group, session, config, {});

    expect(mounts.some((m) => m.containerPath === WORDBANK_CONTAINER_PATH)).toBe(false);
  });
});

describe('buildMounts session-folder reset resilience', () => {
  const group: AgentGroup = {
    id: 'ag-reset-resilience',
    name: 'Reset Resilience',
    folder: 'agent-reset-resilience',
    created_at: '2026-08-09T00:00:00.000Z',
  };

  const session: Session = {
    id: 'sess-reset-resilience',
    agent_group_id: group.id,
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: '2026-08-09T00:00:00.000Z',
  };

  const config: ContainerConfig = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
    provider: 'claude',
  };

  it('ensures the session folder for the /workspace bind-mount source', async () => {
    const { buildMounts } = await import('./container-runner.js');
    const { initSessionFolder, sessionDir } = await import('../session/session-manager.js');

    vi.mocked(initSessionFolder).mockClear();

    const mounts = buildMounts(group, session, config, {});

    expect(initSessionFolder).toHaveBeenCalledWith(group.id, session.id);

    const workspace = mounts.find((m) => m.containerPath === '/workspace');
    expect(workspace).toBeDefined();
    expect(workspace!.hostPath).toBe(sessionDir(group.id, session.id));
  });
});

describe('buildMounts skill discovery', () => {
  it('preserves shared-skill blockers, warns once, and warns again after recovery and recurrence', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');
    const { log } = await import('../../shared/log.js');

    const group: AgentGroup = {
      id: 'ag-shared-skill-blocker',
      name: 'Shared Skill Blocker',
      folder: 'agent-shared-skill-blocker',
      created_at: '2026-07-31T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: ['ask'],
      provider: 'claude',
    };
    const skillHome = path.join(`${fixtureRoot}/data`, 'v2-sessions', group.id, '.host-plugin');
    const skillsDir = path.join(skillHome, 'skills');
    const linkPath = path.join(skillsDir, 'ask');
    const groupRoot = path.join(`${fixtureRoot}/groups`, group.folder);
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});

    fs.rmSync(path.join(`${fixtureRoot}/data`, 'v2-sessions', group.id), { recursive: true, force: true });
    fs.rmSync(groupRoot, { recursive: true, force: true });

    try {
      syncSessionSkillSymlinks(group, config, {});
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(linkPath)).toBe('/app/skills/ask');

      fs.unlinkSync(linkPath);
      fs.writeFileSync(linkPath, 'intentional overlay');
      syncSessionSkillSymlinks(group, config, {});
      syncSessionSkillSymlinks(group, config, {});

      expect(fs.readFileSync(linkPath, 'utf8')).toBe('intentional overlay');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('Shared skill symlink blocked by existing path', {
        skill: 'ask',
        path: linkPath,
      });

      fs.unlinkSync(linkPath);
      syncSessionSkillSymlinks(group, config, {});
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      fs.unlinkSync(linkPath);
      fs.mkdirSync(linkPath);
      syncSessionSkillSymlinks(group, config, {});

      expect(fs.lstatSync(linkPath).isDirectory()).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith('Shared skill symlink blocked by existing path', {
        skill: 'ask',
        path: linkPath,
      });
    } finally {
      warnSpy.mockRestore();
      fs.rmSync(path.join(`${fixtureRoot}/data`, 'v2-sessions', group.id), { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('gives Claude its skills as a Host-owned plugin and nothing in the writable home', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');

    const group: AgentGroup = {
      id: 'ag-claude-plugin',
      name: 'Claude Plugin',
      folder: 'agent-claude-plugin',
      created_at: '2026-07-31T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: ['ask'],
      provider: 'claude',
    };
    const sessionRoot = path.join(`${fixtureRoot}/data`, 'v2-sessions', group.id);
    const groupRoot = path.join(`${fixtureRoot}/groups`, group.folder);
    fs.rmSync(sessionRoot, { recursive: true, force: true });
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(groupRoot, 'skills', 'my-procedure'), { recursive: true });

    try {
      syncSessionSkillSymlinks(group, config, {});

      const plugin = path.join(sessionRoot, '.host-plugin');
      expect(JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual({
        name: 'pinejay',
        version: '1.0.0',
        description: 'Skills the Host provides to this group',
      });
      expect(fs.readlinkSync(path.join(plugin, 'skills', 'ask'))).toBe('/app/skills/ask');
      expect(fs.readlinkSync(path.join(plugin, 'skills', 'my-procedure'))).toBe('/workspace/agent/skills/my-procedure');
      expect(fs.existsSync(path.join(sessionRoot, '.claude-shared', 'skills'))).toBe(false);
    } finally {
      fs.rmSync(sessionRoot, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('hot-syncs shared skills into a running Codex skill home without respawn-only mount building', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-codex-hot-skills-'));
    const codexDir = path.join(scratch, 'codex-home');
    const groupRoot = `${fixtureRoot}/groups/agent-codex-hot-skills`;
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(codexDir, 'skills', '.system'), { recursive: true });

    const group: AgentGroup = {
      id: 'ag-codex-hot-skills',
      name: 'Codex Hot Skill Group',
      folder: 'agent-codex-hot-skills',
      created_at: '2026-06-14T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: ['ask', 'word'],
      provider: 'codex',
    };
    const contribution: ProviderContainerContribution = {
      mounts: [{ hostPath: codexDir, containerPath: '/home/node/.codex', readonly: false }],
    };

    try {
      syncSessionSkillSymlinks(group, config, contribution);

      expect(fs.readlinkSync(path.join(codexDir, 'skills', 'ask'))).toBe('/app/skills/ask');
      expect(fs.readlinkSync(path.join(codexDir, 'skills', 'word'))).toBe('/app/skills/word');
      expect(fs.statSync(path.join(codexDir, 'skills', '.system')).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('does not link the skills of disabled extensions, even when listed', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');
    const { installDisabledExtensions } = await import('../../shared/extension-host/installed-extensions.js');

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-disabled-skills-'));
    const codexDir = path.join(scratch, 'codex-home');
    const groupRoot = `${fixtureRoot}/groups/agent-disabled-skills`;
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(codexDir, 'skills'), { recursive: true });
    const group: AgentGroup = {
      id: 'ag-disabled-skills',
      name: 'Disabled Skill Group',
      folder: 'agent-disabled-skills',
      created_at: '2026-06-14T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: ['ask', 'voice-reply', 'widget-author', 'self-customize'],
      provider: 'codex',
    };
    const contribution: ProviderContainerContribution = {
      mounts: [{ hostPath: codexDir, containerPath: '/home/node/.codex', readonly: false }],
    };

    installDisabledExtensions(['tts', 'widget', 'self-mod']);
    try {
      syncSessionSkillSymlinks(group, config, contribution);
      expect(fs.readdirSync(path.join(codexDir, 'skills')).sort()).toEqual(['ask']);
      installDisabledExtensions([]);
      syncSessionSkillSymlinks(group, config, contribution);
      expect(fs.readdirSync(path.join(codexDir, 'skills')).sort()).toEqual([
        'ask',
        'self-customize',
        'voice-reply',
        'widget-author',
      ]);
    } finally {
      installDisabledExtensions([]);
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('mirrors shared and group skill symlinks into the Codex skill home', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { buildMounts } = await import('./container-runner.js');

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-codex-skills-'));
    const codexDir = path.join(scratch, 'codex-home');
    const groupRoot = `${fixtureRoot}/groups/agent-codex-skills`;
    const groupSkillsDir = path.join(groupRoot, 'skills');
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(codexDir, 'skills', '.system'), { recursive: true });
    fs.symlinkSync('/app/skills/stale-shared', path.join(codexDir, 'skills', 'stale-shared'));
    fs.mkdirSync(path.join(groupSkillsDir, 'reading-loop'), { recursive: true });
    fs.writeFileSync(path.join(groupSkillsDir, 'reading-loop', 'SKILL.md'), '# reading-loop\n');

    const group: AgentGroup = {
      id: 'ag-codex-skills',
      name: 'Codex Skill Group',
      folder: 'agent-codex-skills',
      created_at: '2026-06-14T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-codex-skills',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-06-14T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: ['ask', 'word'],
      provider: 'codex',
    };
    const contribution: ProviderContainerContribution = {
      mounts: [{ hostPath: codexDir, containerPath: '/home/node/.codex', readonly: false }],
    };

    try {
      buildMounts(group, session, config, contribution);

      const askLink = path.join(codexDir, 'skills', 'ask');
      const wordLink = path.join(codexDir, 'skills', 'word');
      const groupLink = path.join(codexDir, 'skills', 'reading-loop');
      expect(fs.lstatSync(askLink).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(askLink)).toBe('/app/skills/ask');
      expect(fs.lstatSync(wordLink).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(wordLink)).toBe('/app/skills/word');
      expect(fs.lstatSync(groupLink).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(groupLink)).toBe('/workspace/agent/skills/reading-loop');
      expect(fs.statSync(path.join(codexDir, 'skills', '.system')).isDirectory()).toBe(true);
      expect(() => fs.lstatSync(path.join(codexDir, 'skills', 'stale-shared'))).toThrow();

      buildMounts(group, session, { ...config, skills: [] }, contribution);
      expect(() => fs.lstatSync(askLink)).toThrow();
      expect(() => fs.lstatSync(wordLink)).toThrow();
      expect(fs.readlinkSync(groupLink)).toBe('/workspace/agent/skills/reading-loop');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('excludes the gated agently-mail skill under skills:all when the switch is off', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-agently-off-'));
    const codexDir = path.join(scratch, 'codex-home');
    const groupRoot = `${fixtureRoot}/groups/agent-agently-off`;
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(codexDir, 'skills'), { recursive: true });

    const group: AgentGroup = {
      id: 'ag-agently-off',
      name: 'Agently Off',
      folder: 'agent-agently-off',
      created_at: '2026-06-23T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      provider: 'codex',
    };
    const contribution: ProviderContainerContribution = {
      mounts: [{ hostPath: codexDir, containerPath: '/home/node/.codex', readonly: false }],
    };

    try {
      syncSessionSkillSymlinks(group, config, contribution);
      expect(fs.lstatSync(path.join(codexDir, 'skills', 'ask')).isSymbolicLink()).toBe(true);
      expect(() => fs.lstatSync(path.join(codexDir, 'skills', 'agently-mail'))).toThrow();
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('does not link the agent-browser skill on a deployment without browser invocation', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-no-browser-'));
    const codexDir = path.join(scratch, 'codex-home');
    const groupRoot = `${fixtureRoot}/groups/agent-no-browser`;
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(codexDir, 'skills'), { recursive: true });
    fs.symlinkSync('/app/skills/agent-browser', path.join(codexDir, 'skills', 'agent-browser'));

    const group: AgentGroup = {
      id: 'ag-no-browser',
      name: 'No Browser',
      folder: 'agent-no-browser',
      created_at: '2026-09-17T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      provider: 'codex',
    };
    const contribution: ProviderContainerContribution = {
      mounts: [{ hostPath: codexDir, containerPath: '/home/node/.codex', readonly: false }],
    };

    capabilityState.unavailable.add('browser');
    try {
      syncSessionSkillSymlinks(group, config, contribution);
      expect(fs.lstatSync(path.join(codexDir, 'skills', 'ask')).isSymbolicLink()).toBe(true);
      expect(() => fs.lstatSync(path.join(codexDir, 'skills', 'agent-browser'))).toThrow();
    } finally {
      capabilityState.unavailable.clear();
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('links the gated agently-mail skill under skills:all when the switch is on', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-agently-on-'));
    const codexDir = path.join(scratch, 'codex-home');
    const groupRoot = `${fixtureRoot}/groups/agent-agently-on`;
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(codexDir, 'skills'), { recursive: true });

    const group: AgentGroup = {
      id: 'ag-agently-on',
      name: 'Agently On',
      folder: 'agent-agently-on',
      created_at: '2026-06-23T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      provider: 'codex',
      agentlyMailEnabled: true,
    };
    const contribution: ProviderContainerContribution = {
      mounts: [{ hostPath: codexDir, containerPath: '/home/node/.codex', readonly: false }],
    };

    try {
      syncSessionSkillSymlinks(group, config, contribution);
      const link = path.join(codexDir, 'skills', 'agently-mail');
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(link)).toBe('/app/skills/agently-mail');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });

  it('does not create the claudeDir skill-symlink farm for a non-Claude provider', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { syncSessionSkillSymlinks } = await import('./skill-symlinks.js');
    const { DATA_DIR } = await import('../../shared/config.js');

    const group: AgentGroup = {
      id: 'ag-claudedir-skip',
      name: 'Claude Dir Skip',
      folder: 'agent-claudedir-skip',
      created_at: '2026-07-26T00:00:00.000Z',
    };
    const config: ContainerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: ['ask'],
      provider: 'codex',
    };
    const claudeDir = path.join(DATA_DIR, 'v2-sessions', group.id, '.claude-shared');
    const groupRoot = `${fixtureRoot}/groups/agent-claudedir-skip`;
    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(groupRoot, { recursive: true, force: true });

    try {
      syncSessionSkillSymlinks(group, config, {});
      expect(fs.existsSync(claudeDir)).toBe(false);
    } finally {
      fs.rmSync(claudeDir, { recursive: true, force: true });
      fs.rmSync(groupRoot, { recursive: true, force: true });
    }
  });
});

describe('syncGroupSkillSymlinks', () => {
  it('creates symlinks for each group skill dir, targeting the container path', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncGroupSkillSymlinks } = await import('./skill-symlinks.js');

    const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-claude-'));
    const hostGroupSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-grp-'));
    fs.mkdirSync(path.join(hostGroupSkillsDir, 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(hostGroupSkillsDir, 'alpha', 'SKILL.md'), '# alpha');
    fs.mkdirSync(path.join(hostGroupSkillsDir, 'beta'), { recursive: true });
    fs.writeFileSync(path.join(hostGroupSkillsDir, 'beta', 'SKILL.md'), '# beta');

    syncGroupSkillSymlinks(claudeDir, hostGroupSkillsDir);

    const linkAlpha = path.join(claudeDir, 'skills', 'alpha');
    const linkBeta = path.join(claudeDir, 'skills', 'beta');
    expect(fs.lstatSync(linkAlpha).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(linkBeta).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkAlpha)).toBe('/workspace/agent/skills/alpha');
    expect(fs.readlinkSync(linkBeta)).toBe('/workspace/agent/skills/beta');

    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(hostGroupSkillsDir, { recursive: true, force: true });
  });

  it('removes group symlinks whose slug no longer exists on disk (drop cleanup)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncGroupSkillSymlinks } = await import('./skill-symlinks.js');

    const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-claude-'));
    const hostGroupSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-grp-'));

    fs.mkdirSync(path.join(claudeDir, 'skills'), { recursive: true });
    fs.symlinkSync('/workspace/agent/skills/dropped', path.join(claudeDir, 'skills', 'dropped'));
    fs.mkdirSync(path.join(hostGroupSkillsDir, 'kept'), { recursive: true });
    fs.writeFileSync(path.join(hostGroupSkillsDir, 'kept', 'SKILL.md'), '# kept');

    syncGroupSkillSymlinks(claudeDir, hostGroupSkillsDir);

    expect(fs.existsSync(path.join(claudeDir, 'skills', 'dropped'))).toBe(false);
    expect(fs.lstatSync(path.join(claudeDir, 'skills', 'kept')).isSymbolicLink()).toBe(true);

    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(hostGroupSkillsDir, { recursive: true, force: true });
  });

  it('does NOT touch shared-skill symlinks (different target prefix)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncGroupSkillSymlinks } = await import('./skill-symlinks.js');

    const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-claude-'));
    const hostGroupSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-grp-'));
    fs.mkdirSync(path.join(claudeDir, 'skills'), { recursive: true });
    fs.symlinkSync('/app/skills/welcome', path.join(claudeDir, 'skills', 'welcome'));

    syncGroupSkillSymlinks(claudeDir, hostGroupSkillsDir);

    expect(fs.lstatSync(path.join(claudeDir, 'skills', 'welcome')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(claudeDir, 'skills', 'welcome'))).toBe('/app/skills/welcome');

    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(hostGroupSkillsDir, { recursive: true, force: true });
  });

  it('is a no-op when the host group skills dir does not exist', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { syncGroupSkillSymlinks } = await import('./skill-symlinks.js');

    const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgss-claude-'));
    expect(() => syncGroupSkillSymlinks(claudeDir, path.join(claudeDir, 'nonexistent'))).not.toThrow();

    fs.rmSync(claudeDir, { recursive: true, force: true });
  });
});

describe('buildContainerArgs CHRONICLE_ACTOR injection', () => {
  function makeAgentGroup(overrides?: Partial<AgentGroup>): AgentGroup {
    return { id: 'grp-1', name: 'Test Group', folder: 'grp-1-folder', ...(overrides ?? {}) } as AgentGroup;
  }
  function makeContainerConfig(): import('./container-config.js').ContainerConfig {
    return { provider: 'claude', skills: 'all' } as import('./container-config.js').ContainerConfig;
  }

  it.each(['chronicle_web_agent', 'chronicle_agent'])('injects CHRONICLE_ACTOR=%s for that group', async (id) => {
    const { buildContainerArgs } = await import('./container-runner.js');
    const args = await buildContainerArgs(
      [],
      'nanoclaw-v2-test',
      makeAgentGroup({ id }),
      makeContainerConfig(),
      apiKey('anthropic'),
      {},
      { incarnationId: 'inc-1', startedAt: '2026-05-31T00:00:00Z' },
      'bearer-1',
      'sess-1',
    );
    expect(args).toContain(`CHRONICLE_ACTOR=${id}`);
  });
});

describe('bearer registration on a failed pre-spawn', () => {
  it('does not leave an orphan bearer registration when buildContainerArgs rejects', async () => {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const { getCredentialProxyContainerHost } = await import('./container-runtime.js');
    const { wakeContainer, lookupContainerBearer } = await import('./container-runner.js');

    const group: AgentGroup = {
      id: 'ag-bearer-leak-test',
      name: 'Bearer Leak Test',
      folder: 'agent-bearer-leak-test',
      created_at: '2026-07-26T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-bearer-leak-test',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-26T00:00:00.000Z',
    };

    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({ ...baseConfig });
    vi.mocked(getCredentialProxyContainerHost).mockImplementationOnce(() => {
      throw new Error('Apple Container gateway undetectable (simulated)');
    });

    const wouldBeBearer = 'bg-bearer-fixed-test-id';
    expect(lookupContainerBearer(wouldBeBearer)).toBeNull();

    const woke = await wakeContainer(session);

    expect(woke).toBe(false);

    expect(lookupContainerBearer(wouldBeBearer)).toBeNull();
  });
});

describe('invalid Runtime Route fail-closed handling', () => {
  it('parks due rows, emits an error, and never starts a fallback Provider', async () => {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    const { openInboundDb, writeOutboundDirect } = await import('../session/session-manager.js');
    const { wakeContainer } = await import('./container-runner.js');

    const group: AgentGroup = {
      id: 'ag-route-invalid',
      name: 'Invalid Route',
      folder: 'invalid-route',
      created_at: '2026-08-25T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-route-invalid',
      agent_group_id: group.id,
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-08-25T00:00:00.000Z',
    };
    const paused: string[] = [];
    const fakeInbound = {
      prepare: vi.fn((sql: string) =>
        sql.includes('SELECT id, platform_id')
          ? {
              all: () => [{ id: 'm1', platform_id: 'telegram:1', channel_type: 'telegram', thread_id: null }],
            }
          : { run: (messageId: string) => paused.push(messageId) },
      ),
      close: vi.fn(),
    };

    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({ ...baseConfig, runtimeRoutes: undefined });
    vi.mocked(openInboundDb).mockReturnValue(fakeInbound as never);

    await expect(wakeContainer(session)).resolves.toBe(false);
    expect(paused).toEqual(['m1']);
    expect(writeOutboundDirect).toHaveBeenCalledOnce();
    expect(recordRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ kind: 'runtime.route-invalid', blockedMessageCount: 1 }),
      }),
    );
  });

  it('refuses a route whose channel is not one of the four, such as the removed gemini, without falling back', async () => {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    const { openInboundDb, writeOutboundDirect } = await import('../session/session-manager.js');
    const { wakeContainer } = await import('./container-runner.js');

    const group: AgentGroup = {
      id: 'ag-route-removed-runtime',
      name: 'Removed Runtime',
      folder: 'removed-runtime',
      created_at: '2026-09-16T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-route-removed-runtime',
      agent_group_id: group.id,
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-09-16T00:00:00.000Z',
    };
    const paused: string[] = [];
    const fakeInbound = {
      prepare: vi.fn((sql: string) =>
        sql.includes('SELECT id, platform_id')
          ? { all: () => [{ id: 'm1', platform_id: 'telegram:1', channel_type: 'telegram', thread_id: null }] }
          : { run: (messageId: string) => paused.push(messageId) },
      ),
      close: vi.fn(),
    };

    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({
      ...baseConfig,
      provider: 'gemini',
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: {
          primary: { channel: 'gemini-api-key' as never, model: 'gemini-test', outlet: 'zenmux-vertex' },
        },
      },
    });
    vi.mocked(openInboundDb).mockReturnValue(fakeInbound as never);
    vi.mocked(writeOutboundDirect).mockClear();
    vi.mocked(recordRuntimeEvent).mockClear();
    childProcessMocks.spawn.mockClear();

    await expect(wakeContainer(session)).resolves.toBe(false);
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    expect(paused).toEqual(['m1']);
    const reply = JSON.parse(vi.mocked(writeOutboundDirect).mock.calls[0]![2].content as string) as { text: string };
    expect(reply.text).toBe(
      'Agent 的运行设置不完整，这条消息先放着，不会自动换别的模型。补全运行时、模型和登录后再恢复。',
    );
    expect(reply.text).not.toContain('gemini');
    expect(recordRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        detail: expect.objectContaining({ kind: 'runtime.route-invalid', routeId: 'primary' }),
      }),
    );
  });
});

describe('duplicate-session cleanup before spawn', () => {
  it('returns false without recording or spawning when cleanup cannot prove the old runner stopped', async () => {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const { recordContainerBeforeSpawn } = await import('./container-ownership.js');
    const { stopContainersUsingSessionPath } = await import('./container-runtime.js');
    const { wakeContainer } = await import('./container-runner.js');

    const group: AgentGroup = {
      id: 'ag-duplicate-cleanup-failure',
      name: 'Duplicate Cleanup Failure',
      folder: 'agent-duplicate-cleanup-failure',
      created_at: '2026-08-07T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-duplicate-cleanup-failure',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-08-07T00:00:00.000Z',
    };

    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({ ...baseConfig });
    vi.mocked(stopContainersUsingSessionPath)
      .mockClear()
      .mockImplementationOnce(() => {
        throw new Error('duplicate-session cleanup unproved (simulated)');
      });
    vi.mocked(recordContainerBeforeSpawn).mockClear();
    childProcessMocks.spawn.mockClear();

    await expect(wakeContainer(session)).resolves.toBe(false);
    expect(stopContainersUsingSessionPath).toHaveBeenCalledOnce();
    expect(recordContainerBeforeSpawn).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });
});

describe('host-shutdown container spawn admission', () => {
  it('does not spawn when an admitted wake finishes preparation 11 seconds after shutdown starts', async () => {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const {
      _testOnlyResetContainerSpawnAdmission,
      _testOnlySetBuildContainerArgsForSpawn,
      buildContainerArgs,
      stopAcceptingContainerSpawns,
      wakeContainer,
    } = await import('./container-runner.js');

    const group: AgentGroup = {
      id: 'ag-shutdown-admission',
      name: 'Shutdown Admission',
      folder: 'agent-shutdown-admission',
      created_at: '2026-08-07T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-shutdown-admission',
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-08-07T00:00:00.000Z',
    };

    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({ ...baseConfig });
    childProcessMocks.spawn.mockClear();

    _testOnlySetBuildContainerArgsForSpawn(async (...args) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 11_000));
      return buildContainerArgs(...args);
    });

    vi.useFakeTimers();
    try {
      const wake = wakeContainer(session);
      await vi.advanceTimersByTimeAsync(0);

      stopAcceptingContainerSpawns();
      expect(childProcessMocks.spawn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(11_000);
      await expect(wake).resolves.toBe(false);
      expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    } finally {
      _testOnlyResetContainerSpawnAdmission();
      _testOnlySetBuildContainerArgsForSpawn(undefined);
      vi.useRealTimers();
    }
  });
});

describe('container exit attribution', () => {
  interface FakeChild {
    stdout: null;
    stderr: null;
    kill: ReturnType<typeof vi.fn>;
    on: (event: string, handler: (...a: unknown[]) => void) => FakeChild;
    once: (event: string, handler: (...a: unknown[]) => void) => FakeChild;
    removeListener: (event: string, handler: (...a: unknown[]) => void) => FakeChild;
    fireSpawn: () => void;
    fireClose: (code: number | null, signal: string | null) => void;
    fireError: (error: Error) => void;
  }

  function makeFakeChild(): FakeChild {
    const handlers = new Map<string, Array<(...a: unknown[]) => void>>();
    const child: FakeChild = {
      stdout: null,
      stderr: null,
      kill: vi.fn(),
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return child;
      },
      once(event, handler) {
        const once = (...args: unknown[]) => {
          child.removeListener(event, once);
          handler(...args);
        };
        handlers.set(event, [...(handlers.get(event) ?? []), once]);
        return child;
      },
      removeListener(event, handler) {
        handlers.set(
          event,
          (handlers.get(event) ?? []).filter((candidate) => candidate !== handler),
        );
        return child;
      },
      fireSpawn() {
        for (const handler of [...(handlers.get('spawn') ?? [])]) handler();
      },
      fireClose(code, signal) {
        for (const handler of [...(handlers.get('close') ?? [])]) handler(code, signal);
      },
      fireError(error) {
        for (const handler of [...(handlers.get('error') ?? [])]) handler(error);
      },
    };
    return child;
  }

  async function prepareSpawnFixture(sessionId: string): Promise<Session> {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');

    const group: AgentGroup = {
      id: `ag-${sessionId}`,
      name: 'Exit Attribution',
      folder: `agent-${sessionId}`,
      created_at: '2026-08-01T00:00:00.000Z',
    };
    const session: Session = {
      id: sessionId,
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-08-01T00:00:00.000Z',
    };

    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({ ...baseConfig });
    return session;
  }

  async function spawnFixture(sessionId: string, fireSpawn = true): Promise<FakeChild> {
    const { wakeContainer } = await import('./container-runner.js');
    const session = await prepareSpawnFixture(sessionId);

    const child = makeFakeChild();
    childProcessMocks.spawn.mockReturnValueOnce(child);
    const waking = wakeContainer(session);
    await waking;
    if (fireSpawn) child.fireSpawn();
    return child;
  }

  it('hands secrets to the runtime CLI through its environment, never its argv', async () => {
    childProcessMocks.spawn.mockClear();
    const child = await spawnFixture('sess-secret-env');

    const [, args, options] = childProcessMocks.spawn.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    const bearer = options.env.NANOCLAW_CHRONICLE_BEARER;
    expect(bearer).toMatch(/^bg-bearer/);
    expect(args).toContain('NANOCLAW_CHRONICLE_BEARER');
    expect(args.some((arg) => arg.includes(bearer!))).toBe(false);
    child.fireClose(0, null);
  });

  it('runs extension prepare hooks before the start and stops the typing indicator on exit', async () => {
    const { installContainerConfigContributions } = await import('./container-runner.js');
    const prepared: string[] = [];
    typingMocks.stop.mockClear();
    installContainerConfigContributions([
      { name: 'files', prepare: ({ agentGroupId, sessionId }) => void prepared.push(`${agentGroupId}/${sessionId}`) },
    ]);
    childProcessMocks.spawn.mockClear();
    try {
      const child = await spawnFixture('sess-prepare-hooks');
      expect(prepared).toEqual(['ag-sess-prepare-hooks/sess-prepare-hooks']);
      expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1);
      child.fireClose(0, null);
      expect(typingMocks.stop.mock.calls).toEqual([['sess-prepare-hooks']]);
    } finally {
      installContainerConfigContributions([]);
    }
  });

  it('counts the acks the last container left before it starts the next one', async () => {
    const { countLeftoverAcksBeforeSpawn } = await import('./leftover-acks.js');
    const count = vi.mocked(countLeftoverAcksBeforeSpawn);
    count.mockClear();
    childProcessMocks.spawn.mockClear();
    const child = await spawnFixture('sess-count-acks');

    expect(count).toHaveBeenCalledTimes(1);
    expect(count.mock.calls[0]![0].id).toBe('sess-count-acks');
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1);
    expect(count.mock.invocationCallOrder[0]!).toBeLessThan(childProcessMocks.spawn.mock.invocationCallOrder[0]!);
    child.fireClose(0, null);
  });

  it('refuses the start when the leftover acks cannot be counted', async () => {
    const { countLeftoverAcksBeforeSpawn } = await import('./leftover-acks.js');
    const { wakeContainer } = await import('./container-runner.js');
    vi.mocked(countLeftoverAcksBeforeSpawn).mockImplementationOnce(() => {
      throw new Error('inbound.db locked');
    });
    childProcessMocks.spawn.mockClear();
    const session = await prepareSpawnFixture('sess-count-acks-failure');

    await expect(wakeContainer(session)).resolves.toBe(false);
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });

  it('projects the named destinations on every start, with no extension installed', async () => {
    const { writeDestinations } = await import('../destinations/write-destinations.js');
    const { writeSessionRouting } = await import('../session/session-manager.js');
    const { installContainerConfigContributions } = await import('./container-runner.js');
    installContainerConfigContributions([]);
    vi.mocked(writeDestinations).mockClear();
    vi.mocked(writeSessionRouting).mockClear();

    const child = await spawnFixture('sess-destinations');

    expect(writeDestinations).toHaveBeenCalledTimes(1);
    expect(writeDestinations).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-destinations', agent_group_id: 'ag-sess-destinations' }),
    );
    expect(vi.mocked(writeDestinations).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(writeSessionRouting).mock.invocationCallOrder[0]!,
    );
    child.fireClose(0, null);
  });

  it('refuses the start when an extension prepare hook fails', async () => {
    const { installContainerConfigContributions, wakeContainer } = await import('./container-runner.js');
    installContainerConfigContributions([
      {
        name: 'files',
        prepare: () => {
          throw new Error('cannot write destinations');
        },
      },
    ]);
    childProcessMocks.spawn.mockClear();
    try {
      const session = await prepareSpawnFixture('sess-prepare-failure');
      await expect(wakeContainer(session)).resolves.toBe(false);
      expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    } finally {
      installContainerConfigContributions([]);
    }
  });

  it('trusts declared timeouts only for Bash and the tools extensions name', async () => {
    const { installContainerConfigContributions, isTrustedTimeoutTool } = await import('./container-runner.js');
    expect(isTrustedTimeoutTool('Bash')).toBe(true);
    expect(isTrustedTimeoutTool('review_fork')).toBe(false);
    installContainerConfigContributions([{ name: 'review fork', trustedTimeoutTools: ['review_fork'] }]);
    try {
      expect(isTrustedTimeoutTool('review_fork')).toBe(true);
      expect(isTrustedTimeoutTool('Read')).toBe(false);
    } finally {
      installContainerConfigContributions([]);
    }
  });

  it('passes the private cidfile path and records a synchronous spawn throw as not-started', async () => {
    const { recordContainerBeforeSpawn, recordContainerSpawnNotStarted } = await import('./container-ownership.js');
    const { wakeContainer } = await import('./container-runner.js');
    const session = await prepareSpawnFixture('sess-sync-spawn-throw');
    vi.mocked(recordContainerBeforeSpawn).mockClear();
    vi.mocked(recordContainerSpawnNotStarted).mockClear();
    childProcessMocks.spawn.mockImplementationOnce(() => {
      throw new Error('synchronous spawn failure');
    });

    await expect(wakeContainer(session)).resolves.toBe(false);

    const args = childProcessMocks.spawn.mock.calls.at(-1)?.[1] as string[];
    expect(args).toContain('--cidfile');
    expect(args[args.indexOf('--cidfile') + 1]).toMatch(/container-creation-receipts/);
    expect(recordContainerBeforeSpawn).toHaveBeenCalledOnce();
    expect(recordContainerSpawnNotStarted).toHaveBeenCalledOnce();
  });

  it('records an asynchronous pre-spawn error as definitely not-started', async () => {
    const { recordContainerSpawnNotStarted, recordContainerWrapperFinished } = await import('./container-ownership.js');
    vi.mocked(recordContainerSpawnNotStarted).mockClear();
    vi.mocked(recordContainerWrapperFinished).mockClear();
    const child = await spawnFixture('sess-async-pre-spawn-error', false);

    child.fireError(new Error('ENOENT before spawn event'));

    expect(recordContainerSpawnNotStarted).toHaveBeenCalledOnce();
    expect(recordContainerWrapperFinished).not.toHaveBeenCalled();
  });

  it('records normal wrapper completion separately from signal interruption', async () => {
    const { recordContainerWrapperFinished } = await import('./container-ownership.js');
    vi.mocked(recordContainerWrapperFinished).mockClear();
    const normal = await spawnFixture('sess-wrapper-completed');
    normal.fireClose(17, null);
    expect(recordContainerWrapperFinished).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(Object),
      { code: 17, signal: null },
    );

    const interrupted = await spawnFixture('sess-wrapper-interrupted');
    interrupted.fireClose(null, 'SIGTERM');
    expect(recordContainerWrapperFinished).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(Object),
      { code: null, signal: 'SIGTERM' },
    );
  });

  it('records a positive exact-label runtime observation while the wrapper is alive', async () => {
    const { listNanoclawRuntimeContainerNames } = await import('./container-runtime.js');
    const { recordContainerRuntimeObserved } = await import('./container-ownership.js');
    vi.mocked(recordContainerRuntimeObserved).mockClear();
    vi.mocked(listNanoclawRuntimeContainerNames).mockResolvedValueOnce([
      `nc-718112d3-78ab-4f5e-8d1a-138d2f5615f0-test-container`,
    ]);

    const child = await spawnFixture('sess-runtime-observed');
    await Promise.resolve();
    await Promise.resolve();

    expect(recordContainerRuntimeObserved).toHaveBeenCalledOnce();
    child.fireClose(0, null);
    vi.mocked(listNanoclawRuntimeContainerNames).mockReset().mockResolvedValue([]);
  });

  it('waits for the exact-incarnation turn to finish and acknowledge quiescence before stopping', async () => {
    const { _testOnlyResetContainerSpawnAdmission, _testOnlySetActiveTurnInspector, stopAllActiveContainers } =
      await import('./container-runner.js');
    const { stopContainerAsync } = await import('./container-runtime.js');
    const child = await spawnFixture('sess-turn-drain');
    let turn: 'active' | 'idle' = 'active';
    let quiesced = false;
    _testOnlySetActiveTurnInspector(() => ({ turn, quiesced }));
    vi.mocked(stopContainerAsync).mockClear();

    vi.useFakeTimers();
    try {
      const stopping = stopAllActiveContainers('test shutdown', {
        activeTurnGraceMs: 100,
        totalTimeoutMs: 500,
        pollIntervalMs: 10,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(stopContainerAsync).not.toHaveBeenCalled();

      turn = 'idle';
      quiesced = true;
      await vi.advanceTimersByTimeAsync(10);
      expect(stopContainerAsync).toHaveBeenCalledOnce();
      child.fireClose(0, null);
      await vi.advanceTimersByTimeAsync(10);

      await expect(stopping).resolves.toMatchObject({
        observedActiveTurnCount: 1,
        turnGraceExpired: false,
        exitedCount: 1,
        remainingSessionIds: [],
      });
    } finally {
      _testOnlySetActiveTurnInspector(undefined);
      _testOnlyResetContainerSpawnAdmission();
      vi.useRealTimers();
    }
  });

  it('uses one total exit deadline for multiple containers', async () => {
    const { _testOnlyResetContainerSpawnAdmission, _testOnlySetActiveTurnInspector, stopAllActiveContainers } =
      await import('./container-runner.js');
    const { stopContainerAsync } = await import('./container-runtime.js');
    const first = await spawnFixture('sess-deadline-a');
    const second = await spawnFixture('sess-deadline-b');
    _testOnlySetActiveTurnInspector(() => ({ turn: 'idle', quiesced: true }));
    vi.mocked(stopContainerAsync).mockClear();

    vi.useFakeTimers();
    try {
      const stopping = stopAllActiveContainers('test aggregate deadline', {
        activeTurnGraceMs: 20,
        totalTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      await vi.advanceTimersByTimeAsync(99);
      let settled = false;
      void stopping.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(stopping).resolves.toMatchObject({
        requestedStopCount: 2,
        exitedCount: 0,
        remainingSessionIds: ['sess-deadline-a', 'sess-deadline-b'],
        elapsedMs: 100,
      });
      expect(stopContainerAsync).toHaveBeenCalledTimes(2);

      first.fireClose(0, null);
      second.fireClose(0, null);
    } finally {
      _testOnlySetActiveTurnInspector(undefined);
      _testOnlyResetContainerSpawnAdmission();
      vi.useRealTimers();
    }
  });

  it('does not treat a post-spawn process error as wrapper termination', async () => {
    const {
      _testOnlyResetContainerSpawnAdmission,
      _testOnlySetActiveTurnInspector,
      getActiveContainerCount,
      stopAllActiveContainers,
    } = await import('./container-runner.js');
    const child = await spawnFixture('sess-post-spawn-error');
    _testOnlySetActiveTurnInspector(() => ({ turn: 'idle', quiesced: true }));

    vi.useFakeTimers();
    try {
      const stopping = stopAllActiveContainers('test post-spawn error', {
        activeTurnGraceMs: 20,
        totalTimeoutMs: 500,
        pollIntervalMs: 5,
      });
      await vi.advanceTimersByTimeAsync(0);

      child.fireError(new Error('kill failed but child is still alive'));
      await vi.advanceTimersByTimeAsync(50);
      let settled = false;
      void stopping.then(() => {
        settled = true;
      });
      await Promise.resolve();

      expect(settled).toBe(false);
      expect(getActiveContainerCount()).toBe(1);

      child.fireClose(0, null);
      await vi.advanceTimersByTimeAsync(5);
      await expect(stopping).resolves.toMatchObject({ exitedCount: 1, remainingSessionIds: [] });
    } finally {
      _testOnlySetActiveTurnInspector(undefined);
      _testOnlyResetContainerSpawnAdmission();
      vi.useRealTimers();
    }
  });

  it('starts every runtime stop before awaiting any one and runs every backing fallback', async () => {
    const { _testOnlyResetContainerSpawnAdmission, _testOnlySetActiveTurnInspector, stopAllActiveContainers } =
      await import('./container-runner.js');
    const { forceKillBackingRuntimeAsync, listNanoclawRuntimeContainerNames, stopContainerAsync } =
      await import('./container-runtime.js');
    const first = await spawnFixture('sess-parallel-a');
    const second = await spawnFixture('sess-parallel-b');
    _testOnlySetActiveTurnInspector(() => ({ turn: 'idle', quiesced: true }));

    const releases: Array<() => void> = [];
    vi.mocked(stopContainerAsync).mockClear();
    vi.mocked(stopContainerAsync).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    );
    vi.mocked(forceKillBackingRuntimeAsync).mockClear();
    vi.mocked(listNanoclawRuntimeContainerNames).mockResolvedValue([]);

    vi.useFakeTimers();
    try {
      const stopping = stopAllActiveContainers('test parallel stop', {
        activeTurnGraceMs: 20,
        totalTimeoutMs: 500,
        pollIntervalMs: 5,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(stopContainerAsync).toHaveBeenCalledTimes(2);
      expect(releases).toHaveLength(2);
      releases.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);

      expect(forceKillBackingRuntimeAsync).toHaveBeenCalledTimes(2);
      first.fireClose(0, null);
      second.fireClose(0, null);
      await vi.advanceTimersByTimeAsync(5);
      await expect(stopping).resolves.toMatchObject({ exitedCount: 2, remainingSessionIds: [] });
    } finally {
      vi.mocked(stopContainerAsync).mockReset().mockResolvedValue(undefined);
      vi.mocked(listNanoclawRuntimeContainerNames).mockReset().mockResolvedValue([]);
      _testOnlySetActiveTurnInspector(undefined);
      _testOnlyResetContainerSpawnAdmission();
      vi.useRealTimers();
    }
  });

  it('requires runtime-name disappearance in addition to wrapper close', async () => {
    const {
      _testOnlyResetContainerSpawnAdmission,
      _testOnlySetActiveTurnInspector,
      listActiveContainerSessions,
      stopAllActiveContainers,
    } = await import('./container-runner.js');
    const { listNanoclawRuntimeContainerNames } = await import('./container-runtime.js');
    const child = await spawnFixture('sess-runtime-proof');
    const containerName = listActiveContainerSessions().find(
      (row) => row.sessionId === 'sess-runtime-proof',
    )!.containerName;
    _testOnlySetActiveTurnInspector(() => ({ turn: 'idle', quiesced: true }));
    vi.mocked(listNanoclawRuntimeContainerNames).mockClear();
    vi.mocked(listNanoclawRuntimeContainerNames).mockResolvedValue([containerName]);

    vi.useFakeTimers();
    try {
      const stopping = stopAllActiveContainers('test runtime absence proof', {
        activeTurnGraceMs: 20,
        totalTimeoutMs: 500,
        pollIntervalMs: 10,
      });
      await vi.advanceTimersByTimeAsync(0);
      child.fireClose(0, null);
      await vi.advanceTimersByTimeAsync(50);

      let settled = false;
      void stopping.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      vi.mocked(listNanoclawRuntimeContainerNames).mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(20);
      await expect(stopping).resolves.toMatchObject({ exitedCount: 1, remainingSessionIds: [] });
    } finally {
      vi.mocked(listNanoclawRuntimeContainerNames).mockReset().mockResolvedValue([]);
      _testOnlySetActiveTurnInspector(undefined);
      _testOnlyResetContainerSpawnAdmission();
      vi.useRealTimers();
    }
  });

  it('does not accept an empty runtime list before a late runtime object appears', async () => {
    const {
      _testOnlyResetContainerSpawnAdmission,
      _testOnlySetActiveTurnInspector,
      listActiveContainerSessions,
      stopAllActiveContainers,
    } = await import('./container-runner.js');
    const { listNanoclawRuntimeContainerNames } = await import('./container-runtime.js');
    const child = await spawnFixture('sess-late-runtime');
    const containerName = listActiveContainerSessions().find(
      (row) => row.sessionId === 'sess-late-runtime',
    )!.containerName;
    _testOnlySetActiveTurnInspector(() => ({ turn: 'idle', quiesced: true }));
    vi.mocked(listNanoclawRuntimeContainerNames).mockClear();
    vi.mocked(listNanoclawRuntimeContainerNames).mockResolvedValueOnce([]).mockResolvedValue([containerName]);

    vi.useFakeTimers();
    try {
      const stopping = stopAllActiveContainers('test late runtime appearance', {
        activeTurnGraceMs: 20,
        totalTimeoutMs: 100,
        pollIntervalMs: 10,
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(listNanoclawRuntimeContainerNames).not.toHaveBeenCalled();

      child.fireClose(0, null);
      await vi.advanceTimersByTimeAsync(0);
      let settled = false;
      void stopping.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(10);
      expect(listNanoclawRuntimeContainerNames).toHaveBeenCalledTimes(2);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(70);
      await expect(stopping).resolves.toMatchObject({
        exitedCount: 0,
        remainingSessionIds: ['sess-late-runtime'],
      });
    } finally {
      vi.mocked(listNanoclawRuntimeContainerNames).mockReset().mockResolvedValue([]);
      _testOnlySetActiveTurnInspector(undefined);
      _testOnlyResetContainerSpawnAdmission();
      vi.useRealTimers();
    }
  });

  async function lastExitEvent(): Promise<{ severity: string; summary: string; detail: Record<string, unknown> }> {
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    const calls = vi.mocked(recordRuntimeEvent).mock.calls.map((call) => call[0] as never);
    const exits = calls.filter((event: { detail?: { kind?: string } }) => event.detail?.kind === 'container.exited');
    return exits[exits.length - 1] as never;
  }

  it('still credits our own kill when teardown takes twenty minutes', async () => {
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    const { killContainer } = await import('./container-runner.js');
    vi.mocked(recordRuntimeEvent).mockClear();

    const child = await spawnFixture('sess-late-teardown');
    expect(childProcessMocks.spawn).toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      killContainer('sess-late-teardown', 'claim-stuck');

      vi.advanceTimersByTime(20 * 60 * 1000);
      child.fireClose(null, 'SIGKILL');
    } finally {
      vi.useRealTimers();
    }

    const event = await lastExitEvent();
    expect(event.summary).toBe('Container stopped (claim-stuck)');
    expect(event.severity).toBe('info');
    expect(event.detail.reason).toBe('claim-stuck');
    expect(event.detail.oomSuspected).toBe(false);
  });

  it('does not read a host-side SIGKILL as OOM evidence', async () => {
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    vi.mocked(recordRuntimeEvent).mockClear();

    const child = await spawnFixture('sess-host-sigkill');
    child.fireClose(null, 'SIGKILL');

    const event = await lastExitEvent();
    expect(event.severity).toBe('error');
    expect(event.summary).toBe('Container exited (code=-1)');
    expect(event.detail.oomSuspected).toBe(false);
  });

  it('still flags an uncaused 137 as suspected OOM', async () => {
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    vi.mocked(recordRuntimeEvent).mockClear();

    const child = await spawnFixture('sess-guest-oom');
    child.fireClose(137, null);

    const event = await lastExitEvent();
    expect(event.severity).toBe('critical');
    expect(event.summary).toBe('Container exited (code=137, suspected OOM)');
    expect(event.detail.oomSuspected).toBe(true);
  });

  it('publishes container.spawned so the recovery registry can resolve container issues', async () => {
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    vi.mocked(recordRuntimeEvent).mockClear();

    await spawnFixture('sess-spawn-signal');

    const spawned = vi
      .mocked(recordRuntimeEvent)
      .mock.calls.map((call) => call[0] as { severity: string; sessionId?: string; detail: { kind: string } })
      .find((event) => event.detail.kind === 'container.spawned');

    expect(spawned).toBeDefined();
    expect(spawned?.severity).toBe('info');
    expect(spawned?.sessionId).toBe('sess-spawn-signal');
  });
});

describe('credentials come from the runtime route alone', () => {
  const outlet = (id: string, protocolFamily: 'anthropic' | 'openai') => ({
    id,
    upstream: `https://${id}.example.test`,
    authEnvVar: `${id.toUpperCase().replace(/-/g, '_')}_KEY`,
    protocolFamily,
    rpmLimit: null,
    fallbackOutletId: null,
  });

  async function wakeOnRoute(sessionId: string, route: Record<string, unknown>) {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const { wakeContainer, setOutletRegistry, _testOnlySetBuildContainerArgsForSpawn, buildContainerArgs } =
      await import('./container-runner.js');
    const { openInboundDb } = await import('../session/session-manager.js');
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');

    const group: AgentGroup = {
      id: `ag-${sessionId}`,
      name: 'Route Credentials',
      folder: `agent-${sessionId}`,
      created_at: '2026-11-20T00:00:00.000Z',
    };
    const session: Session = {
      id: sessionId,
      agent_group_id: group.id,
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-11-20T00:00:00.000Z',
    };
    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({
      ...baseConfig,
      provider: 'claude',
      runtimeRoutes: {
        defaultRoute: 'switched',
        routes: {
          primary: { channel: 'claude-oauth', model: 'claude-opus-5-5' },
          switched: route as never,
        },
      },
    });
    vi.mocked(openInboundDb).mockReturnValue({
      prepare: vi.fn(() => ({ all: () => [], run: vi.fn() })),
      close: vi.fn(),
    } as never);
    vi.mocked(recordRuntimeEvent).mockClear();
    setOutletRegistry({
      outlets: new Map([
        ['anthropic', outlet('anthropic', 'anthropic')],
        ['claude-oauth', outlet('claude-oauth', 'anthropic')],
        ['codex-main', outlet('codex-main', 'openai')],
      ]),
    });

    let builtArgs: string[] | undefined;
    _testOnlySetBuildContainerArgsForSpawn(async (...args: Parameters<typeof buildContainerArgs>) => {
      builtArgs = await buildContainerArgs(...args);
      return builtArgs;
    });
    const handlers = new Map<string, Array<(...a: unknown[]) => void>>();
    const child = {
      stdout: null,
      stderr: null,
      kill: vi.fn(),
      on(event: string, handler: (...a: unknown[]) => void) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return child;
      },
      once(event: string, handler: (...a: unknown[]) => void) {
        return child.on(event, handler);
      },
      removeListener() {
        return child;
      },
    };
    childProcessMocks.spawn.mockClear();
    childProcessMocks.spawn.mockReturnValueOnce(child);
    try {
      const woke = await wakeContainer(session);
      return { woke, builtArgs, spawned: childProcessMocks.spawn.mock.calls.length, recordRuntimeEvent };
    } finally {
      _testOnlySetBuildContainerArgsForSpawn(undefined);
      setOutletRegistry(undefined);
      childProcessMocks.spawn.mockReset();
      for (const handler of handlers.get('close') ?? []) handler(0, null);
    }
  }

  it('starts a Codex OAuth route on the codex-oauth outlet with no login store', async () => {
    const result = await wakeOnRoute('sess-codex-oauth-old-rule', {
      channel: 'codex-oauth',
      model: 'gpt-6.1-sol',
    });

    expect(result.woke).toBe(true);
    expect(result.spawned).toBe(1);
    expect(result.builtArgs).toContain('OPENAI_BASE_URL=http://gateway.test:4321/codex-oauth');
    expect(result.builtArgs!.some((arg) => arg.startsWith('ANTHROPIC_BASE_URL='))).toBe(false);
    expect(result.builtArgs!.some((arg) => arg.includes('codex-auth'))).toBe(false);
  });

  it('starts a Claude OAuth route on claude-oauth', async () => {
    const result = await wakeOnRoute('sess-claude-oauth-old-rule', {
      channel: 'claude-oauth',
      model: 'claude-sonnet-4-6',
    });

    expect(result.woke).toBe(true);
    expect(result.builtArgs).toContain('ANTHROPIC_BASE_URL=http://gateway.test:4321/claude-oauth');
  });

  it('uses only the outlet an API key route names', async () => {
    const result = await wakeOnRoute('sess-codex-api-key-old-rule', {
      channel: 'codex-api-key',
      model: 'gpt-6.1-sol',
      outlet: 'codex-main',
    });

    expect(result.woke).toBe(true);
    expect(result.builtArgs).toContain('OPENAI_BASE_URL=http://gateway.test:4321/codex-main/v1');
    expect(result.builtArgs!.some((arg) => arg.includes('codex-auth'))).toBe(false);
    expect(result.builtArgs!.some((arg) => arg.includes('codex-oauth'))).toBe(false);
  });

  it('still refuses an API key route whose outlet speaks the other protocol', async () => {
    const result = await wakeOnRoute('sess-codex-api-key-wrong-family', {
      channel: 'codex-api-key',
      model: 'gpt-6.1-sol',
      outlet: 'anthropic',
    });

    expect(result.woke).toBe(false);
    expect(result.spawned).toBe(0);
    expect(result.recordRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ kind: 'runtime.route-invalid', runtime: 'codex' }),
      }),
    );
  });
});

describe('a container that keeps failing to start', () => {
  it('records container.spawn-failed on the third failure in a row, then at most hourly, and starts over after a spawn', async () => {
    const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
    const { buildSpawnConfig } = await import('./container-config.js');
    const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
    const { getCredentialProxyContainerHost } = await import('./container-runtime.js');
    const { wakeContainer } = await import('./container-runner.js');

    const group: AgentGroup = {
      id: 'ag-spawn-failing',
      name: 'Spawn Failing',
      folder: 'spawn-failing',
      created_at: '2026-11-20T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-spawn-failing',
      agent_group_id: group.id,
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-11-20T00:00:00.000Z',
    };
    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(buildSpawnConfig).mockReturnValue({ ...baseConfig });
    vi.mocked(recordRuntimeEvent).mockClear();
    const spawnFailures = () =>
      vi
        .mocked(recordRuntimeEvent)
        .mock.calls.map(([event]) => event)
        .filter((event) => (event.detail as { kind?: string }).kind === 'container.spawn-failed');
    const failOnce = async () => {
      vi.mocked(getCredentialProxyContainerHost).mockImplementationOnce(() => {
        throw new Error('gateway undetectable (simulated)');
      });
      expect(await wakeContainer(session)).toBe(false);
    };

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-20T03:00:00.000Z'));
      await failOnce();
      await failOnce();
      expect(spawnFailures()).toHaveLength(0);
      await failOnce();
      expect(spawnFailures()).toHaveLength(1);
      expect(spawnFailures()[0]).toMatchObject({
        severity: 'error',
        agentGroupId: group.id,
        sessionId: session.id,
        detail: {
          kind: 'container.spawn-failed',
          operation: 'wake',
          error: 'gateway undetectable (simulated)',
          consecutiveFailures: 3,
          firstFailedAt: '2026-11-20T03:00:00.000Z',
        },
      });

      vi.setSystemTime(new Date('2026-11-20T03:30:00.000Z'));
      await failOnce();
      expect(spawnFailures()).toHaveLength(1);
      vi.setSystemTime(new Date('2026-11-20T04:00:01.000Z'));
      await failOnce();
      expect(spawnFailures()).toHaveLength(2);
      expect(spawnFailures()[1].detail).toMatchObject({ consecutiveFailures: 5 });

      const handlers = new Map<string, Array<(...a: unknown[]) => void>>();
      const child = {
        stdout: null,
        stderr: null,
        kill: vi.fn(),
        on(event: string, handler: (...a: unknown[]) => void) {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
          return child;
        },
        once(event: string, handler: (...a: unknown[]) => void) {
          return child.on(event, handler);
        },
        removeListener() {
          return child;
        },
      };
      childProcessMocks.spawn.mockReturnValueOnce(child);
      expect(await wakeContainer(session)).toBe(true);
      for (const handler of handlers.get('close') ?? []) handler(0, null);

      await failOnce();
      await failOnce();
      expect(spawnFailures()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
