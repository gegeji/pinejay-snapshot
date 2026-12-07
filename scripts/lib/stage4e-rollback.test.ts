import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { HostMaintenanceLease } from '../../src/shared/host-runtime/maintenance-lock.js';
import {
  assertStage4eRollbackCommandShapes,
  parseRollbackCommandJson,
  STAGE4D_ROLLBACK_COMMIT,
  type RollbackCommandVector,
} from '../../src/shared/host-runtime/rollback-command.js';
import {
  assertCleanRollbackWorktree,
  assertExactRollbackCheckout,
  executeStage4eRollback,
  runFixedRollbackCommand,
} from './stage4e-rollback.js';
import type { Stage4eRollbackDependencies } from './stage4e-rollback.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const OTHER_INSTALL_ID = '828112d3-78ab-4f5e-8d1a-138d2f5615f0';
const CODE_COMMAND: RollbackCommandVector = [
  'git',
  '-c',
  'core.hooksPath=/dev/null',
  'switch',
  '--detach',
  STAGE4D_ROLLBACK_COMMIT,
];
const BUILD_COMMAND: RollbackCommandVector = ['build'];

function lease(order: string[]): HostMaintenanceLease {
  return {
    identity: {
      formatVersion: 2,
      installId: INSTALL_ID,
      pid: process.pid,
      pidStartedAt: '2026-08-07T00:00:00.000Z',
      startNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    },
    assertOwned: () => order.push('assert'),
    release: () => {
      order.push('release');
      return true;
    },
  };
}

function dependencies(order: string[]): Stage4eRollbackDependencies {
  return {
    assertInvocationContext: () => undefined,
    assertCodeTarget: () => undefined,
    assertCleanWorktree: () => order.push('assert-clean-worktree'),
    assertRollbackCheckout: () => order.push('assert-rollback-checkout'),
    establishPrivateGroupBaseline: () => {
      order.push('group-baseline');
      return [process.pid];
    },
    waitForStopChildren: () => order.push('stop-children-empty'),
    stopHost: () => order.push('stop'),
    acquireLease: () => {
      order.push('acquire');
      return lease(order);
    },
    neutralizeSupervisor: () => {
      order.push('neutralize');
      return { kind: 'none' as const, parkedDefinition: null };
    },
    verifyZeroState: async () => {
      order.push('verify-two-samples');
    },
    runCommand: (command: RollbackCommandVector) => order.push(`run:${command.join('|')}`),
    readInstallId: () => INSTALL_ID,
    platform: 'other' as const,
    homeDir: '/home/test',
    nodePath: '/node',
  };
}

describe('Stage 4e rollback transaction', () => {
  it('executes the fixed stop script instead of substituting the build operation', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-stage4e-stop-command-')));
    const stopMarker = path.join(root, 'stop-ran');
    const buildMarker = path.join(root, 'build-ran');
    try {
      fs.writeFileSync(path.join(root, 'stop.sh'), `#!/bin/bash\nprintf stopped > ${JSON.stringify(stopMarker)}\n`);
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ scripts: { build: `printf built > ${JSON.stringify(buildMarker)}` } }),
      );

      runFixedRollbackCommand(['bash', path.join(root, 'stop.sh')], root);

      expect(fs.readFileSync(stopMarker, 'utf8')).toBe('stopped');
      expect(fs.existsSync(buildMarker)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps stop, manager removal, two proofs, fixed code and build commands in the required order', async () => {
    const order: string[] = [];

    await executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, dependencies(order));

    expect(order).toEqual([
      'assert-clean-worktree',
      'group-baseline',
      'stop',
      'stop-children-empty',
      'acquire',
      'assert',
      'neutralize',
      'assert',
      'verify-two-samples',
      'assert',
      `run:${CODE_COMMAND.join('|')}`,
      'assert',
      'assert-rollback-checkout',
      'run:build',
      'assert',
      'assert-rollback-checkout',
      'verify-two-samples',
      'assert',
      'release',
    ]);
  });

  it('does not stop or mutate when the worker invocation context is invalid', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.assertInvocationContext = () => {
      throw new Error('wrong checkout');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow('wrong checkout');
    expect(order).toEqual([]);
  });

  it('does not stop when tracked or untracked rollback build input is dirty', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.assertCleanWorktree = () => {
      order.push('assert-clean-worktree');
      throw new Error('worktree is dirty');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow(
      'worktree is dirty',
    );
    expect(order).toEqual(['assert-clean-worktree']);
  });

  it('does not acquire or mutate anything when authenticated stop fails', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.stopHost = () => {
      order.push('stop');
      throw new Error('stop failed');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow('stop failed');
    expect(order).toEqual(['assert-clean-worktree', 'group-baseline', 'stop']);
  });

  it('does not touch the manager or source when another Host wins the lock race', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.acquireLease = () => {
      order.push('acquire');
      throw new Error('already running');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow('already running');
    expect(order).toEqual(['assert-clean-worktree', 'group-baseline', 'stop', 'stop-children-empty', 'acquire']);
  });

  it('does not execute code when the initial stopped-state proof fails', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.verifyZeroState = async () => {
      order.push('verify-two-samples');
      throw new Error('late container');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow('late container');
    expect(order).not.toContain(`run:${CODE_COMMAND.join('|')}`);
    expect(order.at(-1)).toBe('release');
  });

  it('does not build or start when the fixed code command fails', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.runCommand = (command) => {
      order.push(`run:${command.join('|')}`);
      if (command[0] === 'git') throw new Error('code failed');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow('code failed');
    expect(order).toContain(`run:${CODE_COMMAND.join('|')}`);
    expect(order).not.toContain('run:build');
    expect(order.every((entry) => !entry.includes('start'))).toBe(true);
    expect(order.at(-1)).toBe('release');
  });

  it('blocks a hybrid checkout after the code switch and before the build', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.assertRollbackCheckout = () => {
      order.push('assert-rollback-checkout');
      throw new Error('untracked build input');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow(
      'untracked build input',
    );
    expect(order).toContain(`run:${CODE_COMMAND.join('|')}`);
    expect(order).not.toContain('run:build');
    expect(order.at(-1)).toBe('release');
  });

  it('does not report success when the fixed build command fails', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.runCommand = (command) => {
      order.push(`run:${command.join('|')}`);
      if (command[0] === 'build') throw new Error('build failed');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow('build failed');
    expect(order.filter((entry) => entry === 'verify-two-samples')).toHaveLength(1);
    expect(order.at(-1)).toBe('release');
  });

  it('repeats the complete stopped-state proof after code and build finish', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    let verification = 0;
    deps.verifyZeroState = async () => {
      verification += 1;
      order.push(`verify-${verification}`);
      if (verification === 2) throw new Error('build reinstalled supervisor');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow(
      'build reinstalled supervisor',
    );
    expect(order).toContain('run:build');
    expect(order.at(-1)).toBe('release');
  });

  it.each([
    ['before manager removal', 2],
    ['during code command', 3],
    ['during build command', 4],
    ['during final verification', 5],
  ])('rejects an installation id change %s', async (_label, changedRead) => {
    const order: string[] = [];
    const deps = dependencies(order);
    let reads = 0;
    deps.readInstallId = () => {
      reads += 1;
      return reads >= changedRead ? OTHER_INSTALL_ID : INSTALL_ID;
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow(
      'Installation id changed',
    );
    expect(order.at(-1)).toBe('release');
  });

  it('fails when manager ownership is ambiguous before any code switch', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.neutralizeSupervisor = () => {
      order.push('neutralize');
      throw new Error('Both user and system unit exist');
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow(
      'Both user and system',
    );
    expect(order).not.toContain(`run:${CODE_COMMAND.join('|')}`);
  });

  it('cannot return success when a later mutation writer prevents lease release', async () => {
    const order: string[] = [];
    const deps = dependencies(order);
    deps.acquireLease = () => {
      const held = lease(order);
      return { ...held, release: () => false };
    };

    await expect(executeStage4eRollback('/repo', CODE_COMMAND, BUILD_COMMAND, deps)).rejects.toThrow(
      'mutation writer remains',
    );
  });

  it('strictly parses argv JSON and rejects every command shape outside the fixed rollback', () => {
    expect(parseRollbackCommandJson('["git","switch","--detach","abc"]', 'code command')).toEqual([
      'git',
      'switch',
      '--detach',
      'abc',
    ]);
    expect(() => parseRollbackCommandJson('{}', 'code command')).toThrow('JSON argv array');
    expect(() => parseRollbackCommandJson('[]', 'code command')).toThrow('non-empty argv');
    expect(() => parseRollbackCommandJson('["git",1]', 'code command')).toThrow('non-empty argv');
    expect(() => parseRollbackCommandJson('["git","a\\u0000b"]', 'code command')).toThrow('NUL');
    expect(() => assertStage4eRollbackCommandShapes(CODE_COMMAND, BUILD_COMMAND)).not.toThrow();
    expect(() => assertStage4eRollbackCommandShapes(['sh', '-c', 'git switch'], BUILD_COMMAND)).toThrow(
      'code command must be exactly',
    );
  });

  it('mechanically rejects untracked source left behind by a successful detach switch', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-stage4e-rollback-git-'));
    const runGit = (args: string[]) => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    try {
      runGit(['init', '-q']);
      runGit(['config', 'user.email', 'test@example.com']);
      runGit(['config', 'user.name', 'Stage 4e Test']);
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src', 'base.ts'), 'export const base = true;\n');
      runGit(['add', 'src/base.ts']);
      runGit(['commit', '-qm', 'stage4d']);
      const target = runGit(['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(root, 'src', 'later.ts'), 'export const later = true;\n');
      runGit(['add', 'src/later.ts']);
      runGit(['commit', '-qm', 'stage4e']);

      expect(() => assertCleanRollbackWorktree(root)).not.toThrow();
      fs.writeFileSync(path.join(root, 'src', 'dirty-before-stop.ts'), 'export const dirty = true;\n');
      expect(() => assertCleanRollbackWorktree(root)).toThrow('completely clean');
      fs.rmSync(path.join(root, 'src', 'dirty-before-stop.ts'));
      const hooksDir = path.join(root, '.git', 'hooks');
      const hookMarker = path.join(root, 'post-checkout-ran');
      fs.writeFileSync(path.join(hooksDir, 'post-checkout'), `#!/bin/sh\ntouch ${JSON.stringify(hookMarker)}\n`);
      fs.chmodSync(path.join(hooksDir, 'post-checkout'), 0o755);
      runGit(['-c', 'core.hooksPath=/dev/null', 'switch', '--detach', target]);
      expect(fs.existsSync(hookMarker)).toBe(false);
      fs.writeFileSync(path.join(root, 'src', 'hybrid.ts'), 'export const hybrid = true;\n');

      expect(() => assertExactRollbackCheckout(root, target)).toThrow('untracked build input');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects filters from the incoming rollback tree before status or checkout can run them', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-stage4e-rollback-attrs-')));
    const marker = path.join(root, 'filter-ran');
    const runGit = (args: string[]) =>
      spawnSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      expect(runGit(['init', '-q']).status).toBe(0);
      expect(runGit(['config', 'user.email', 'test@example.com']).status).toBe(0);
      expect(runGit(['config', 'user.name', 'Stage 4e Test']).status).toBe(0);
      fs.writeFileSync(path.join(root, '.gitattributes'), 'value.txt filter=external\n');
      fs.writeFileSync(path.join(root, 'value.txt'), 'target\n');
      expect(runGit(['add', '.gitattributes', 'value.txt']).status).toBe(0);
      expect(runGit(['commit', '-qm', 'filtered target']).status).toBe(0);
      const target = runGit(['rev-parse', 'HEAD']).stdout.trim();
      expect(runGit(['rm', '.gitattributes']).status).toBe(0);
      expect(runGit(['commit', '-qm', 'current tree']).status).toBe(0);
      expect(runGit(['config', 'filter.external.clean', `sh -c 'cat; printf ran > ${marker}'`]).status).toBe(0);
      expect(runGit(['config', 'filter.external.smudge', 'cat']).status).toBe(0);

      expect(() => assertCleanRollbackWorktree(root, target)).toThrow(/incoming tree/);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses the unavailable historical rollback before stopping the host', async () => {
    let stopped = false;
    await expect(executeStage4eRollback(process.cwd(), CODE_COMMAND, BUILD_COMMAND, {
      assertInvocationContext: () => {},
      stopHost: () => { stopped = true; },
    })).rejects.toThrow('Historical rollback is unavailable');
    expect(stopped).toBe(false);
  });
});
