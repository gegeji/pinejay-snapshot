import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  inspectSupervisorLifecycle,
  main,
  resolveSupervisorCleanupState,
  resolveSupervisorStartDecision,
  verifyNoAdditionalProjectSupervisors,
} from './supervisor-preflight.js';

const roots: string[] = [];
const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const OTHER_INSTALL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function projectRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-supervisor-preflight-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'install-id'), `${INSTALL_ID}\n`);
  return root;
}

function emptyDiscovery() {
  return {
    launchdLabels: ['com.nanoclaw', `com.nanoclaw.${INSTALL_ID}`],
    systemdUnitNames: ['nanoclaw.service', `nanoclaw-${INSTALL_ID}.service`],
    additionalLaunchdLabels: [],
    additionalSystemdUnitNames: [],
    currentRootLaunchdDefinitionPaths: [],
    currentRootLaunchdManagerTargets: [],
    currentRootLaunchdManagerPids: {},
    currentRootLaunchdManagerStates: {},
    currentRootSystemdDefinitionPaths: [],
    currentRootSystemdManagerTargets: [],
    currentRootSystemdManagerPids: {},
    currentRootSystemdManagerStates: {},
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('supervisor preflight', () => {
  it('exposes the shared strict install-id reader without running supervisor discovery', () => {
    const root = projectRoot();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(main(['--project-root', root, '--print-install-id'])).toBe(0);
      expect(output).toHaveBeenCalledWith(`${INSTALL_ID}\n`);
    } finally {
      output.mockRestore();
    }
  });

  it('treats a fresh install with no marker or supervisor as detached', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-supervisor-home-'));
    roots.push(homeDir);

    expect(
      inspectSupervisorLifecycle(projectRoot(), '/node', {
        platform: 'darwin',
        homeDir,
        uid: 501,
        forceAutostart: false,
        discover: emptyDiscovery,
      }),
    ).toEqual({ installId: INSTALL_ID, startDecision: 'none', managerPid: null, autostartDisabledMarker: null });
  });

  it('binds discovery and the returned start state to one unchanged install id', () => {
    const root = projectRoot();
    expect(() =>
      resolveSupervisorStartDecision(root, '/node', {
        platform: 'linux',
        homeDir: '/home/test',
        expectedInstallId: INSTALL_ID,
        discover: (input) => {
          expect(input.installId).toBe(INSTALL_ID);
          fs.writeFileSync(path.join(root, 'data', 'install-id'), `${OTHER_INSTALL_ID}\n`);
          return emptyDiscovery();
        },
      }),
    ).toThrow('installation id changed during supervisor preflight');
  });

  it('rejects a caller expectation for a different install id before discovery', () => {
    expect(() =>
      resolveSupervisorStartDecision(projectRoot(), '/node', {
        expectedInstallId: OTHER_INSTALL_ID,
        discover: emptyDiscovery,
      }),
    ).toThrow('installation id changed during supervisor preflight');
  });

  it('inspects cleanup for the original id without trusting the changed install-id file', () => {
    const root = projectRoot();
    fs.writeFileSync(path.join(root, 'data', 'install-id'), `${OTHER_INSTALL_ID}\n`);
    expect(
      resolveSupervisorCleanupState(root, '/node', INSTALL_ID, {
        platform: 'linux',
        homeDir: '/home/test',
        discover: (input) => {
          expect(input.installId).toBe(INSTALL_ID);
          return emptyDiscovery();
        },
      }),
    ).toMatchObject({ installId: INSTALL_ID, decision: 'none', managerPid: null });
  });

  it('accepts only the legacy and current service names for this checkout', () => {
    const result = verifyNoAdditionalProjectSupervisors(projectRoot(), {
      platform: 'darwin',
      homeDir: '/home/test',
      discover: emptyDiscovery,
    });
    expect(result.additionalLaunchdLabels).toEqual([]);
  });

  it('blocks an old UUID definition that still points at this checkout', () => {
    expect(() =>
      verifyNoAdditionalProjectSupervisors(projectRoot(), {
        discover: () => ({
          launchdLabels: ['com.nanoclaw', 'com.nanoclaw.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
          systemdUnitNames: ['nanoclaw.service'],
          additionalLaunchdLabels: ['com.nanoclaw.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
          additionalSystemdUnitNames: [],
          currentRootLaunchdDefinitionPaths: [],
          currentRootLaunchdManagerTargets: [],
          currentRootLaunchdManagerPids: {},
          currentRootLaunchdManagerStates: {},
          currentRootSystemdDefinitionPaths: [],
          currentRootSystemdManagerTargets: [],
          currentRootSystemdManagerPids: {},
          currentRootSystemdManagerStates: {},
        }),
      }),
    ).toThrow('Additional NanoClaw supervisor definitions');
  });

  it.each(['pinejay', 'nanoclaw'])(
    'returns %s launchd decisions only for the fixed user definition and matching manager target',
    (brand) => {
      const root = projectRoot();
      const homeDir = '/home/test';
      const definition = path.join(homeDir, 'Library', 'LaunchAgents', `com.${brand}.${INSTALL_ID}.plist`);
      const manager = `gui/501/com.${brand}.${INSTALL_ID}`;
      const common = { platform: 'darwin' as const, homeDir, uid: 501, forceAutostart: true };

      const unloaded = resolveSupervisorStartDecision(root, '/node', {
        ...common,
        discover: () => ({ ...emptyDiscovery(), currentRootLaunchdDefinitionPaths: [definition] }),
      });
      expect(unloaded).toMatchObject({ decision: 'launchd-unloaded', managerPid: null });
      const loaded = resolveSupervisorStartDecision(root, '/node', {
        ...common,
        discover: () => ({
          ...emptyDiscovery(),
          currentRootLaunchdDefinitionPaths: [definition],
          currentRootLaunchdManagerTargets: [manager],
          currentRootLaunchdManagerPids: { [manager]: 4242 },
          currentRootLaunchdManagerStates: {
            [manager]: { mainPid: 4242, state: 'running', lastExitCode: null, quiescent: false },
          },
        }),
      });
      expect(loaded).toMatchObject({ decision: 'launchd-loaded', managerPid: 4242 });
      expect(() =>
        resolveSupervisorStartDecision(root, '/node', {
          ...common,
          discover: () => ({
            ...emptyDiscovery(),
            currentRootLaunchdManagerTargets: [manager],
            currentRootLaunchdManagerPids: { [manager]: null },
            currentRootLaunchdManagerStates: {
              [manager]: { mainPid: null, state: 'not running', lastExitCode: 0, quiescent: true },
            },
          }),
        }),
      ).toThrow('without its fixed on-disk');
    },
  );

  it('keeps launchd disabled unless the operator explicitly opts in', () => {
    const root = projectRoot();
    const homeDir = '/home/test';
    expect(() =>
      resolveSupervisorStartDecision(root, '/node', {
        platform: 'darwin',
        homeDir,
        uid: 501,
        forceAutostart: false,
        discover: () => ({
          ...emptyDiscovery(),
          currentRootLaunchdDefinitionPaths: [
            path.join(homeDir, 'Library', 'LaunchAgents', `com.nanoclaw.${INSTALL_ID}.plist`),
          ],
        }),
      }),
    ).toThrow('autostart is disabled by default');
  });

  it('requires a same-scope systemd disk-manager pair and rejects two scopes', () => {
    const root = projectRoot();
    const homeDir = '/home/test';
    const unit = `nanoclaw-${INSTALL_ID}.service`;
    const userDefinition = path.join(homeDir, '.config', 'systemd', 'user', unit);
    const systemDefinition = path.join('/etc/systemd/system', unit);
    const common = { platform: 'linux' as const, homeDir };
    expect(
      resolveSupervisorStartDecision(root, '/node', {
        ...common,
        discover: () => ({
          ...emptyDiscovery(),
          currentRootSystemdDefinitionPaths: [userDefinition],
          currentRootSystemdManagerTargets: [`user/${unit}`],
          currentRootSystemdManagerPids: { [`user/${unit}`]: 5252 },
          currentRootSystemdManagerStates: {
            [`user/${unit}`]: {
              mainPid: 5252,
              jobId: null,
              activeState: 'active',
              subState: 'running',
              quiescent: false,
            },
          },
        }),
      }),
    ).toMatchObject({ decision: 'systemd-user', managerPid: 5252 });
    expect(
      resolveSupervisorStartDecision(root, '/node', {
        ...common,
        discover: () => ({
          ...emptyDiscovery(),
          currentRootSystemdDefinitionPaths: [systemDefinition],
          currentRootSystemdManagerTargets: [`system/${unit}`],
          currentRootSystemdManagerPids: { [`system/${unit}`]: 6262 },
          currentRootSystemdManagerStates: {
            [`system/${unit}`]: {
              mainPid: 6262,
              jobId: null,
              activeState: 'active',
              subState: 'running',
              quiescent: false,
            },
          },
        }),
      }),
    ).toMatchObject({ decision: 'systemd-system', managerPid: 6262 });
    expect(() =>
      resolveSupervisorStartDecision(root, '/node', {
        ...common,
        discover: () => ({ ...emptyDiscovery(), currentRootSystemdDefinitionPaths: [userDefinition] }),
      }),
    ).toThrow('both on disk and in the systemd manager');
    expect(() =>
      resolveSupervisorStartDecision(root, '/node', {
        ...common,
        discover: () => ({
          ...emptyDiscovery(),
          currentRootSystemdDefinitionPaths: [userDefinition, systemDefinition],
          currentRootSystemdManagerTargets: [`user/${unit}`, `system/${unit}`],
          currentRootSystemdManagerPids: {
            [`user/${unit}`]: 5252,
            [`system/${unit}`]: null,
          },
          currentRootSystemdManagerStates: {
            [`user/${unit}`]: {
              mainPid: 5252,
              jobId: null,
              activeState: 'active',
              subState: 'running',
              quiescent: false,
            },
            [`system/${unit}`]: {
              mainPid: null,
              jobId: null,
              activeState: 'inactive',
              subState: 'dead',
              quiescent: true,
            },
          },
        }),
      }),
    ).toThrow('Both user and system');
  });

  it('does not reduce a PID-zero systemd restart transition to quiescent state', () => {
    const root = projectRoot();
    const homeDir = '/home/test';
    const unit = `nanoclaw-${INSTALL_ID}.service`;
    const target = `user/${unit}`;
    const state = resolveSupervisorCleanupState(root, '/node', INSTALL_ID, {
      platform: 'linux',
      homeDir,
      discover: () => ({
        ...emptyDiscovery(),
        currentRootSystemdDefinitionPaths: [path.join(homeDir, '.config', 'systemd', 'user', unit)],
        currentRootSystemdManagerTargets: [target],
        currentRootSystemdManagerPids: { [target]: null },
        currentRootSystemdManagerStates: {
          [target]: {
            mainPid: null,
            jobId: null,
            activeState: 'activating',
            subState: 'auto-restart-queued',
            quiescent: false,
          },
        },
      }),
    });

    expect(state).toMatchObject({
      decision: 'systemd-user',
      managerPid: null,
      runningManagerPids: [],
      nonQuiescentManagerCount: 1,
    });
  });

  it('distinguishes a settled loaded launchd job from its PID-zero throttle window', () => {
    const root = projectRoot();
    const homeDir = '/home/test';
    const label = `com.nanoclaw.${INSTALL_ID}`;
    const target = `gui/501/${label}`;
    const definition = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
    const inspect = (lastExitCode: number, quiescent: boolean) =>
      resolveSupervisorCleanupState(root, '/node', INSTALL_ID, {
        platform: 'darwin',
        homeDir,
        uid: 501,
        forceAutostart: true,
        discover: () => ({
          ...emptyDiscovery(),
          currentRootLaunchdDefinitionPaths: [definition],
          currentRootLaunchdManagerTargets: [target],
          currentRootLaunchdManagerPids: { [target]: null },
          currentRootLaunchdManagerStates: {
            [target]: { mainPid: null, state: 'not running', lastExitCode, quiescent },
          },
        }),
      });

    expect(inspect(7, false).nonQuiescentManagerCount).toBe(1);
    expect(inspect(0, true).nonQuiescentManagerCount).toBe(0);
  });
});
