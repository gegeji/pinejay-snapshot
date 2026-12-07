import fs from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AgentGroup, Session } from '../../shared/types.js';
import type { ContainerConfig } from './container-config.js';

const fixtureRoot = vi.hoisted(() => `/tmp/pinejay-credential-isolation-${process.pid}-${Date.now()}`);
const childProcessMocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: childProcessMocks.spawn };
});

vi.mock('../../shared/config.js', async () => ({
  AI_EGRESS_PROXY: undefined,
  UNAVAILABLE_CAPABILITIES: new Set<string>(),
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

vi.mock('../../shared/db/agent-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/agent-groups.js')>();
  return { ...actual, getAgentGroup: vi.fn() };
});
vi.mock('../../shared/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/connection.js')>();
  return { ...actual, getDb: vi.fn(() => ({})), hasTable: vi.fn(() => false) };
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
  sessionDir: (agentGroupId: string, sessionId: string) =>
    `${fixtureRoot}/data/v2-sessions/${agentGroupId}/${sessionId}`,
  outboundDbPath: (agentGroupId: string, sessionId: string) =>
    `${fixtureRoot}/data/v2-sessions/${agentGroupId}/${sessionId}/outbound.db`,
  initSessionFolder: vi.fn(),
  markContainerRunning: vi.fn(),
  markContainerStopped: vi.fn(),
  openInboundDb: vi.fn(() => ({ prepare: () => ({ all: () => [], run: () => undefined }), close: () => undefined })),
  writeOutboundDirect: vi.fn(),
  writeSessionRouting: vi.fn(),
}));
vi.mock('../../shared/mount-security/index.js', () => ({ validateAdditionalMounts: vi.fn(() => []) }));
vi.mock('./leftover-acks.js', () => ({ countLeftoverAcksBeforeSpawn: vi.fn() }));
vi.mock('../../shared/db/runtime-events.js', () => ({ recordRuntimeEvent: vi.fn() }));
vi.mock('../../extensions/nmem/nmem-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../extensions/nmem/nmem-policy.js')>()),
  resolveNmemPolicy: () => ({ capability: 'contribute' }),
}));

const SECRET_MARK = 'hostonly-7f3c1e';
const dataDir = `${fixtureRoot}/data`;
const codexLoginStore = path.join(dataDir, 'codex-auth');
const agentlyStore = path.join(dataDir, 'agently-cli');

const hostSettings: Record<string, string> = {
  ANTHROPIC_API_KEY: `sk-ant-api03-${SECRET_MARK}-anthropic`,
  ANTHROPIC_AUTH_TOKEN: `${SECRET_MARK}-anthropic-auth-token`,
  CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${SECRET_MARK}-claude-login`,
  OPENAI_API_KEY: `sk-proj-${SECRET_MARK}-openai`,
  ANTHROPIC_OUTLET_KEY: `${SECRET_MARK}-anthropic-outlet`,
  CODEX_MAIN_KEY: `${SECRET_MARK}-codex-outlet`,
  NMEM_API_URL: 'http://127.0.0.1:14242',
  NMEM_API_KEY: `${SECRET_MARK}-nmem-key`,
};

const routes: Array<[string, Record<string, string>]> = [
  ['Claude subscription login', { channel: 'claude-oauth', model: 'claude-opus-5-5' }],
  ['Claude API key', { channel: 'claude-api-key', model: 'claude-opus-5-5', outlet: 'anthropic' }],
  ['Codex subscription login', { channel: 'codex-oauth', model: 'gpt-6.1-sol' }],
  ['Codex API key', { channel: 'codex-api-key', model: 'gpt-6.1-sol', outlet: 'codex-main' }],
];

const outlet = (id: string, authEnvVar: string, protocolFamily: 'anthropic' | 'openai') => ({
  id,
  upstream: `https://${id}.example.test`,
  authEnvVar,
  protocolFamily,
  rpmLimit: null,
  fallbackOutletId: null,
});

const savedEnv: Record<string, string | undefined> = {};

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function plantHostCredentials(group: AgentGroup, session: Session): void {
  writeFile(
    path.join(codexLoginStore, 'auth.json'),
    JSON.stringify({
      tokens: { access_token: `${SECRET_MARK}-codex-access`, refresh_token: `${SECRET_MARK}-codex-refresh` },
    }),
  );
  writeFile(path.join(agentlyStore, 'config.json'), JSON.stringify({ profile: `${SECRET_MARK}-agently-profile` }));
  writeFile(path.join(agentlyStore, 'bootstrap_token.enc'), `${SECRET_MARK}-agently-bootstrap`);
  writeFile(path.join(agentlyStore, 'master.key'), `${SECRET_MARK}-agently-master`);
  writeFile(
    path.join(dataDir, 'credentials.env'),
    Object.entries(hostSettings)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(''),
  );
  writeFile(
    path.join(dataDir, 'v2-sessions', group.id, session.id, 'codex', 'auth.json'),
    JSON.stringify({ tokens: { access_token: `${SECRET_MARK}-pre-upgrade-codex-copy` } }),
  );
  writeFile(
    path.join(dataDir, 'v2-sessions', group.id, '.claude-shared', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: hostSettings.CLAUDE_CODE_OAUTH_TOKEN } }),
  );
  fs.mkdirSync(path.join(fixtureRoot, 'groups', group.folder), { recursive: true });
}

interface ContainerView {
  args: string[];
  env: Record<string, string | undefined>;
  mounts: Array<{ source: string; target: string }>;
}

function containerView(args: string[], runtimeEnv: NodeJS.ProcessEnv): ContainerView {
  const env: Record<string, string | undefined> = {};
  const mounts: ContainerView['mounts'] = [];
  args.forEach((arg, i) => {
    if (args[i - 1] === '-e') {
      const eq = arg.indexOf('=');
      if (eq === -1) env[arg] = runtimeEnv[arg];
      else env[arg.slice(0, eq)] = arg.slice(eq + 1);
    }
    if (args[i - 1] === '--mount') {
      const fields = Object.fromEntries(arg.split(',').map((field) => field.split('=') as [string, string]));
      mounts.push({ source: fields.source!, target: fields.target! });
    }
  });
  return { args, env, mounts };
}

function filesUnder(root: string): Array<{ file: string; content: string }> {
  const found: Array<{ file: string; content: string }> = [];
  const visit = (current: string): void => {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      found.push({ file: current, content: `symlink -> ${fs.readlinkSync(current)}` });
    } else if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current)) visit(path.join(current, entry));
    } else if (stat.isFile()) {
      found.push({ file: current, content: fs.readFileSync(current, 'utf8') });
    }
  };
  visit(root);
  return found;
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function startContainer(label: string, route: Record<string, string>): Promise<ContainerView> {
  const { getAgentGroup } = await import('../../shared/db/agent-groups.js');
  const { buildSpawnConfig } = await import('./container-config.js');
  const { wakeContainer, setOutletRegistry, scrubLegacyContainerCredentials } = await import('./container-runner.js');

  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const group: AgentGroup = {
    id: `ag-${slug}`,
    name: label,
    folder: `agent-${slug}`,
    created_at: '2026-12-05T00:00:00.000Z',
    agently_mail_enabled: 1,
  };
  const session: Session = {
    id: `sess-${slug}`,
    agent_group_id: group.id,
    messaging_group_id: 'mg-1',
    thread_id: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: '2026-12-05T00:00:00.000Z',
  };
  plantHostCredentials(group, session);
  scrubLegacyContainerCredentials();

  const config: ContainerConfig = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
    provider: 'claude',
    agentlyMailEnabled: true,
    runtimeRoutes: { defaultRoute: 'primary', routes: { primary: route as never } },
  };
  vi.mocked(getAgentGroup).mockReturnValue(group);
  vi.mocked(buildSpawnConfig).mockReturnValue(config);
  setOutletRegistry({
    outlets: new Map([
      ['anthropic', outlet('anthropic', 'ANTHROPIC_OUTLET_KEY', 'anthropic')],
      ['claude-oauth', outlet('claude-oauth', 'CLAUDE_CODE_OAUTH_TOKEN', 'anthropic')],
      ['codex-main', outlet('codex-main', 'CODEX_MAIN_KEY', 'openai')],
    ]),
  } as never);

  const closeHandlers: Array<(...a: unknown[]) => void> = [];
  const child = {
    stdout: null,
    stderr: null,
    kill: vi.fn(),
    on(event: string, handler: (...a: unknown[]) => void) {
      if (event === 'close') closeHandlers.push(handler);
      return child;
    },
    once(event: string, handler: (...a: unknown[]) => void) {
      return child.on(event, handler);
    },
    removeListener() {
      return child;
    },
  };
  childProcessMocks.spawn.mockReset();
  childProcessMocks.spawn.mockReturnValueOnce(child);
  try {
    expect(await wakeContainer(session), label).toBe(true);
    expect(childProcessMocks.spawn, label).toHaveBeenCalledTimes(1);
    const [, args, options] = childProcessMocks.spawn.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    return containerView(args, options.env);
  } finally {
    setOutletRegistry(undefined);
    for (const handler of closeHandlers) handler(0, null);
  }
}

beforeAll(async () => {
  for (const [name, value] of Object.entries(hostSettings)) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
  const settings = { get: (key: string) => hostSettings[key], processEnv: () => ({}) };
  const { createNmemContainerConfig } = await import('../../extensions/nmem/container-config.js');
  const { createNmemContainerService } = await import('../../extensions/nmem/nmem-outlet.js');
  const { agentlyMailHostExtension } = await import('../../extensions/agently-mail/extension.js');
  const { configureContainerOwnership, installContainerConfigContributions, installContainerServices } =
    await import('./container-runner.js');
  const services: Parameters<typeof installContainerServices>[0][number][] = [createNmemContainerService(settings)];
  agentlyMailHostExtension.setup({
    install: { dataDir },
    registerContainerService: (service: (typeof services)[number]) => void services.push(service),
  } as never);
  configureContainerOwnership({
    installId: '5b0f4f3e-2c7d-4d55-9a51-2f0f2b6a1c11',
    ledgerPath: `${fixtureRoot}/data/started-containers.json`,
  });
  installContainerServices(services);
  installContainerConfigContributions([createNmemContainerConfig(settings)]);
});

afterAll(async () => {
  const { installContainerConfigContributions, installContainerServices } = await import('./container-runner.js');
  installContainerServices([]);
  installContainerConfigContributions([]);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('real credentials stay out of the agent container', () => {
  it('shows an agent container no real credential in its mounts, mounted files or environment, on every runtime route with Agently mail and memory on', async () => {
    const productCode = process.cwd();
    for (const [label, route] of routes) {
      const view = await startContainer(label, route);

      expect(
        view.args.filter((arg) => arg.includes(SECRET_MARK)),
        `${label}: runtime arguments`,
      ).toEqual([]);
      expect(
        Object.entries(view.env).filter(([, value]) => value?.includes(SECRET_MARK)),
        `${label}: container environment, secret variables included`,
      ).toEqual([]);
      expect(view.env.NMEM_API_KEY, `${label}: memory key is the container bearer`).toBe('bg-bearer-fixed-test-id');
      expect(view.env.NMEM_API_URL, `${label}: memory goes through the Host outlet`).toBe(
        'http://gateway.test:4321/nmem',
      );
      expect(view.env.NANOCLAW_NMEM_CAPABILITY, `${label}: memory server is on`).toBe('contribute');
      expect(view.env.NANOCLAW_HOST_AGENTLY_MAIL_URL, `${label}: mail goes through the Host service`).toBe(
        'http://gateway.test:4321/agently-mail',
      );
      expect(
        Object.keys(view.env).filter((name) => name.startsWith('AGENTLY_CLI')),
        `${label}: Agently CLI variables`,
      ).toEqual([]);

      for (const mount of view.mounts) {
        const source = mount.source;
        expect(isInside(source, codexLoginStore), `${label}: ${source} is the Codex login store`).toBe(false);
        expect(isInside(source, agentlyStore), `${label}: ${source} is the Agently credential directory`).toBe(false);
        expect(isInside(dataDir, source), `${label}: ${source} contains the Host data directory`).toBe(false);
        expect(mount.target.includes('agently-cli'), `${label}: ${mount.target} is an Agently CLI target`).toBe(false);
        if (isInside(source, productCode)) continue;
        expect(isInside(source, fixtureRoot), `${label}: ${source} is outside the fixture`).toBe(true);
        expect(
          filesUnder(source)
            .filter(
              ({ file, content }) =>
                content.includes(SECRET_MARK) ||
                content.includes(codexLoginStore) ||
                content.includes(agentlyStore) ||
                path.basename(file) === 'auth.json',
            )
            .map(({ file }) => path.relative(fixtureRoot, file)),
          `${label}: files visible under ${mount.target}`,
        ).toEqual([]);
      }
    }
  });
});
