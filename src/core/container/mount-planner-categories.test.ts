import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  planGlobalReadonlyMounts,
  planProductCodeMounts,
  planProviderCredentialMounts,
  planWorkspaceMounts,
  validateMountPlan,
} from './mount-planner.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-mount-planner-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('planned global read-only mounts', () => {
  it('produces the same single read-only mount the builder does', () => {
    expect(planGlobalReadonlyMounts('/host/groups/global')).toEqual([
      {
        category: 'global-readonly',
        hostPath: '/host/groups/global',
        containerPath: '/workspace/global',
        readonly: true,
      },
    ]);
  });

  it('produces nothing when the directory is absent', () => {
    expect(planGlobalReadonlyMounts(null)).toEqual([]);
  });

  it('never marks the global mount writable', () => {
    const [mount] = planGlobalReadonlyMounts('/host/groups/global');
    expect(mount?.readonly).toBe(true);
    expect(validateMountPlan(planGlobalReadonlyMounts('/host/groups/global'))).toEqual([]);
  });
});

describe('planned product-code mounts', () => {
  it('mounts the agent runner and shared contracts read-only, with skills when present', () => {
    expect(
      planProductCodeMounts({
        agentRunnerSrc: '/p/container/agent-runner/src',
        sharedContractsSrc: '/p/src/contracts/shared',
        skillsSrc: '/p/container/skills',
      }),
    ).toEqual([
      {
        category: 'product-code',
        hostPath: '/p/container/agent-runner/src',
        containerPath: '/app/src',
        readonly: true,
      },
      {
        category: 'product-code',
        hostPath: '/p/src/contracts/shared',
        containerPath: '/app/shared',
        readonly: true,
      },
      { category: 'product-code', hostPath: '/p/container/skills', containerPath: '/app/skills', readonly: true },
    ]);
  });

  it('mounts the Host plugin read-only under /app when the provider reads one', () => {
    const planned = planProductCodeMounts({
      agentRunnerSrc: '/p/src',
      sharedContractsSrc: '/p/shared',
      skillsSrc: null,
      hostPluginDir: '/data/g1/.host-plugin',
    });
    expect(planned).toContainEqual({
      category: 'product-code',
      hostPath: '/data/g1/.host-plugin',
      containerPath: '/app/host-plugin',
      readonly: true,
    });
    expect(validateMountPlan(planned)).toEqual([]);
  });

  it('omits skills when the directory is absent, matching the builder', () => {
    const planned = planProductCodeMounts({
      agentRunnerSrc: '/p/src',
      sharedContractsSrc: '/p/shared',
      skillsSrc: null,
    });
    expect(planned.map((mount) => mount.containerPath)).toEqual(['/app/src', '/app/shared']);
  });

  it('does not add an existence check the builder does not have', () => {
    expect(
      planProductCodeMounts({
        agentRunnerSrc: '/does/not/exist',
        sharedContractsSrc: '/also/missing',
        skillsSrc: null,
      }),
    ).toHaveLength(2);
  });

  it('keeps product code read-only', () => {
    const planned = planProductCodeMounts({
      agentRunnerSrc: '/p/src',
      sharedContractsSrc: '/p/shared',
      skillsSrc: '/p/skills',
    });
    expect(planned.every((mount) => mount.readonly)).toBe(true);
    expect(validateMountPlan(planned)).toEqual([]);
  });
});

describe('planned provider credential mounts', () => {
  it('mounts the Claude state directory writable for the Anthropic family', () => {
    expect(planProviderCredentialMounts({ providerFamily: 'anthropic', claudeDir: '/host/g1/.claude' })).toEqual([
      {
        category: 'provider-credentials',
        hostPath: '/host/g1/.claude',
        containerPath: '/home/node/.claude',
        readonly: false,
      },
    ]);
  });

  it('gives a non-Anthropic container nothing', () => {
    expect(planProviderCredentialMounts({ providerFamily: 'openai', claudeDir: '/host/g1/.claude' })).toEqual([]);
    expect(planProviderCredentialMounts({ providerFamily: 'google', claudeDir: '/host/g1/.claude' })).toEqual([]);
  });
});

describe('planned workspace mounts', () => {
  const inputs = { sessionDir: '/data/sess-1', groupDir: '/groups/g1', fragmentsDir: '/groups/g1/.claude-fragments' };

  it('mounts session, group and fragments in parent-before-child order', () => {
    expect(planWorkspaceMounts(inputs).map((mount) => mount.containerPath)).toEqual([
      '/workspace',
      '/workspace/agent',
      '/workspace/agent/.claude-fragments',
    ]);
  });

  it('keeps fragments read-only inside the read-write group mount', () => {
    const planned = planWorkspaceMounts(inputs);
    expect(planned.find((mount) => mount.containerPath === '/workspace/agent')?.readonly).toBe(false);
    expect(planned.find((mount) => mount.containerPath.endsWith('.claude-fragments'))?.readonly).toBe(true);
    expect(validateMountPlan(planned)).toEqual([]);
  });

  it('mounts the instruction directory read-only after the group mount', () => {
    const planned = planWorkspaceMounts({ ...inputs, instructionsDir: '/groups/g1/.agent-instructions' });
    const containerPaths = planned.map((mount) => mount.containerPath);
    expect(containerPaths.indexOf('/workspace/agent/.agent-instructions')).toBeGreaterThan(
      containerPaths.indexOf('/workspace/agent'),
    );
    expect(planned.find((mount) => mount.containerPath.endsWith('.agent-instructions'))?.readonly).toBe(true);
    expect(validateMountPlan(planned)).toEqual([]);
  });

  it('omits the instruction directory when it is absent', () => {
    expect(planWorkspaceMounts({ ...inputs, instructionsDir: null })).toHaveLength(3);
  });

  it('omits fragments when the directory is absent, matching the builder', () => {
    expect(planWorkspaceMounts({ ...inputs, fragmentsDir: null })).toHaveLength(2);
  });

  it('creates nothing', () => {
    const target = path.join(dir, 'never-created-workspace');
    planWorkspaceMounts({ sessionDir: target, groupDir: target, fragmentsDir: null });

    expect(fs.existsSync(target)).toBe(false);
  });
});
