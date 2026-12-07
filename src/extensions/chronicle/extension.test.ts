import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  migrate: vi.fn(async () => ({ ok: true })),
  compilerTasks: vi.fn(),
  web: vi.fn(),
  checkAssistant: vi.fn(),
  bind: vi.fn(),
}));
vi.mock('./bootstrap.js', () => ({ bootstrapChronicle: mocks.bootstrap }));
vi.mock('./chronicle-writer.js', () => ({ apply: mocks.migrate }));
vi.mock('./check-funnel.js', async (importActual) => ({
  ...(await importActual<typeof import('./check-funnel.js')>()),
  startCheckFunnel: vi.fn(),
  stopCheckFunnel: vi.fn(async () => undefined),
}));
vi.mock('./compiler.js', () => ({
  bootstrapChronicleCompilerTasks: mocks.compilerTasks,
  CHRONICLE_COMPILER_GROUP_ID: 'chronicle_compiler',
}));
vi.mock('./web/bootstrap.js', () => ({
  bootstrapChronicleWeb: mocks.web,
  markChronicleWebDisabled: vi.fn(),
  CHECK_ASSISTANT_PLATFORM_ID: 'chronicle-check',
}));
vi.mock('./check-assistant.js', async (importActual) => ({
  ...(await importActual<typeof import('./check-assistant.js')>()),
  bootstrapCheckAssistant: mocks.checkAssistant,
}));
vi.mock('./host.js', () => ({
  bindChronicleHost: mocks.bind,
  chronicleConfig: { set: vi.fn(), get: vi.fn() },
  chronicleHost: () => ({ models: {} }),
}));
vi.mock('./drafts/watcher.js', () => ({
  draftBookName: vi.fn(),
  draftsCommand: vi.fn(),
  draftSourceConfigured: vi.fn(),
  draftWatcherTick: vi.fn(),
  readDraftLibrary: vi.fn(),
  startDraftWatcher: vi.fn(),
  stopDraftWatcher: vi.fn(),
}));
vi.mock('./clarification-surfacer.js', () => ({
  startClarificationSurfacer: vi.fn(),
  stopClarificationSurfacer: vi.fn(),
}));

import { composeHostExtensions } from '../../core/extension-runtime/compose.js';
import { HostServiceSupervisor } from '../../core/extension-runtime/host-services.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { HostResourceRunner } from '../../shared/host-runtime/runner.js';
import { promptSyncStatus } from './db/prompt-version.js';
import { chronicleHostExtension } from './extension.js';

function compose(install?: typeof hostInstall) {
  return composeHostExtensions([chronicleHostExtension], { recordEvent: () => 'event', install });
}

async function startServices(rehearsal: boolean, install?: typeof hostInstall) {
  const runtime = compose(install);
  const services = runtime.services.filter((entry) => entry.service.phase !== 'listen');
  const supervisor = new HostServiceSupervisor(services, {
    context: { rehearsal },
    recordEvent: () => undefined,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  await supervisor.startPhase('prepare');
  const workers = new HostResourceRunner(() => undefined);
  const background = await supervisor.startPhase('background', workers);
  await workers.stopAllThenWait();
  return background;
}

beforeEach(() => vi.clearAllMocks());

describe('Chronicle Host extension', () => {
  it('declares its services in the startup order the Host relied on', () => {
    expect(compose().services.map(({ service }) => [service.name, service.phase, service.failure])).toEqual([
      ['Chronicle bootstrap', 'prepare', 'fail-start'],
      ['Chronicle web bootstrap', 'prepare', 'fail-start'],
      ['Chronicle host endpoint', 'listen', 'fail-start'],
      ['Chronicle clarification surfacer', 'background', 'fail-start'],
      ['Chronicle draft watcher', 'background', 'degrade'],
      ['Chronicle system check', 'background', 'degrade'],
    ]);
  });

  it('declares the container service, outbound kinds, sweep job, board route and existing contributions', () => {
    const runtime = compose();
    expect(runtime.containerServices.map(({ service }) => service)).toEqual([
      expect.objectContaining({
        pathPrefix: '/chronicle',
        urlEnv: 'NANOCLAW_HOST_CHRONICLE_URL',
        bearerEnv: 'NANOCLAW_CHRONICLE_BEARER',
        agentGroupIdEnv: 'CHRONICLE_ACTOR',
      }),
    ]);
    const [chronicle] = runtime.containerServices;
    const groups = chronicle.service.agentGroupIds;
    expect(typeof groups === 'function' ? groups() : groups).toEqual([
      'chronicle_agent',
      'chronicle_compiler',
      'chronicle_web_agent',
      'chronicle_check_assistant',
    ]);
    expect(runtime.outboundKinds.map(({ handler }) => handler.kind)).toEqual(['chronicle_command']);
    expect(runtime.sweepJobs.map(({ job }) => [job.name, job.failureLabel])).toEqual([
      ['chronicle wiki hand-off', 'Chronicle wiki hand-off pass failed'],
      ['chronicle-trace-timeout', 'Host sweep: sweepChronicleTraces failed'],
    ]);
    expect(runtime.boardRoutes.map(({ route }) => route.pathPrefix)).toEqual([
      '/api/chronicle/conversations',
      '/api/chronicle/check-actions',
      '/api/chronicle/check-assistant',
      '/api/chronicle/summary-actions',
      '/api/chronicle/draft',
      '/api/chronicle/member-actions',
      '/api/chronicle/wiki-topics/',
      '/api/chronicle/voice',
      '/api/chronicle/',
    ]);
    expect(runtime.routerExtensions).toEqual([]);
    expect(runtime.beforeWakeHooks.map(({ hook }) => hook.name)).toEqual(['grounding']);
    expect(runtime.wakeObservers.map(({ hook }) => hook.name)).toEqual(['trace']);
    expect(runtime.sweepPhases).toEqual([]);
  });

  it('prepares in the original order and starts the workers only when wired and not rehearsing', async () => {
    mocks.bootstrap.mockReturnValue({ sessionId: 'sess-1', retiredSeries: [] });
    const order: string[] = [];
    mocks.migrate.mockImplementation(async () => {
      order.push('migrate');
      return { ok: true };
    });
    mocks.compilerTasks.mockImplementation(() => order.push('compiler'));
    mocks.web.mockImplementation(() => order.push('web'));
    mocks.checkAssistant.mockImplementation(() => order.push('check assistant'));

    const live = await startServices(false);
    expect(mocks.bind).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['migrate', 'compiler', 'web', 'check assistant']);
    expect(live.started).toEqual([
      'chronicle/Chronicle clarification surfacer',
      'chronicle/Chronicle draft watcher',
      'chronicle/Chronicle system check',
    ]);

    expect((await startServices(true)).skipped).toHaveLength(3);
  });

  it('keeps the workers off when Chronicle is not wired, and still prepares the web panel', async () => {
    mocks.bootstrap.mockReturnValue({ sessionId: null, retiredSeries: [], skipped: 'not wired' });
    const result = await startServices(false);
    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.compilerTasks).not.toHaveBeenCalled();
    expect(mocks.web).toHaveBeenCalledTimes(1);
    expect(mocks.checkAssistant).toHaveBeenCalledTimes(1);
    expect(result.skipped).toHaveLength(3);
  });

  it('brings the main agent reference notes from the checkout into a workspace that has older copies', async () => {
    mocks.bootstrap.mockReturnValue({ sessionId: null, retiredSeries: [], skipped: 'not wired' });
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronicle-workspace-'));
    try {
      const references = path.join(workspaceRoot, 'chronicle_agent', 'references');
      fs.mkdirSync(references, { recursive: true });
      fs.writeFileSync(path.join(references, 'protocols.md'), 'older source-flag rules\n');
      fs.writeFileSync(path.join(references, 'entity-facets.md'), 'older facet table\n');
      fs.writeFileSync(path.join(references, 'commands.md'), 'kept by the group\n');
      const codeRoot = process.cwd();
      const install = {
        ...hostInstall,
        storageRoots: () => ({ ...hostInstall.storageRoots(), codeRoot, workspaceRoot }),
      };

      await startServices(false, install);

      for (const name of ['protocols.md', 'entity-facets.md']) {
        const shipped = fs.readFileSync(path.join(codeRoot, 'groups', 'chronicle_agent', 'references', name), 'utf8');
        expect(fs.readFileSync(path.join(references, name), 'utf8')).toBe(shipped);
        const row = promptSyncStatus()?.files.find((r) => r.file === `chronicle_agent/references/${name}`);
        expect(row).toMatchObject({ action: 'replaced' });
        expect(row?.backup).toMatch(new RegExp(`^${name.replace('.', '\\.')} \\(\\d{8}T\\d{6}Z\\)\\.bak$`));
      }
      const backups = fs.readdirSync(references).filter((f) => f.endsWith('.bak'));
      expect(backups.map((f) => fs.readFileSync(path.join(references, f), 'utf8')).sort()).toEqual([
        'older facet table\n',
        'older source-flag rules\n',
      ]);
      expect(fs.readFileSync(path.join(references, 'commands.md'), 'utf8')).toBe('kept by the group\n');
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
