import { describe, expect, it } from 'vitest';

import { classifyDeploymentChanges, createDeploymentPlan, type ChangedPath } from './deployment-plan.js';

function changed(path: string, previousPath?: string): ChangedPath {
  return { status: previousPath ? 'R' : 'M', path, ...(previousPath ? { previousPath } : {}) };
}

function kinds(changes: ChangedPath[]): string[] {
  return classifyDeploymentChanges(changes).actions.map((action) => action.kind);
}

describe('deployment change classifier', () => {
  it('returns stable host and web actions in fixed order', () => {
    const result = classifyDeploymentChanges([changed('web/src/App.tsx'), changed('src/index.ts')]);

    expect(result.domains).toEqual(['host', 'web']);
    expect(result.actions.map((action) => action.kind)).toEqual([
      'verify-host',
      'verify-web',
      'build-host',
      'build-web',
      'restart-host',
    ]);
    expect(result.actions.at(-1)?.reasons).toEqual(['src/index.ts', 'web/src/App.tsx']);
  });

  it('does not rebuild the image for bind-mounted agent source or skills', () => {
    const actionKinds = kinds([
      changed('container/agent-runner/src/index.ts'),
      changed('container/skills/read/SKILL.md'),
    ]);

    expect(actionKinds).toEqual(['verify-agent', 'recycle-agent-containers', 'telegram-injection']);
    expect(actionKinds).not.toContain('build-base-image');
  });

  it('treats shared contracts as Host code, Web bundle input and mounted agent source', () => {
    const result = classifyDeploymentChanges([changed('src/shared/contracts/shared/failure.ts')]);

    expect(result.domains).toEqual(['host', 'web', 'agent-runtime']);
    expect(result.actions.map((action) => action.kind)).toEqual([
      'verify-host',
      'verify-web',
      'verify-agent',
      'build-host',
      'build-web',
      'recycle-agent-containers',
      'restart-host',
      'telegram-injection',
    ]);
    expect(result.actions.map((action) => action.kind)).not.toContain('build-base-image');
  });

  it('only re-verifies the agent for its package-level tsconfig', () => {
    const result = classifyDeploymentChanges([changed('container/agent-runner/tsconfig.json')]);

    expect(result.warnings).toEqual([]);
    expect(result.actions.map((action) => action.kind)).toEqual(['verify-agent']);
  });

  it.each([
    'container/agent-runner/package.json',
    'container/agent-runner/bun.lock',
    'container/Dockerfile',
    'container/entrypoint.sh',
    'container/build.sh',
    'container/.dockerignore',
  ])('propagates base-image changes from %s to derived images', (path) => {
    const result = classifyDeploymentChanges([changed(path)]);

    expect(kinds([changed(path)])).toEqual(
      expect.arrayContaining(['build-base-image', 'refresh-derived-images', 'recycle-agent-containers']),
    );
    expect(result.actions.find((action) => action.kind === 'refresh-derived-images')).toMatchObject({
      affectedGroups: 'all-derived',
    });
  });

  it('sorts and scopes group folder changes without requesting an image rebuild', () => {
    const result = classifyDeploymentChanges([changed('groups/zeta/CLAUDE.md'), changed('groups/alpha/CLAUDE.md')]);

    expect(result.domains).toEqual(['agent-runtime', 'config']);
    expect(result.actions).toEqual([
      {
        kind: 'recycle-agent-containers',
        reasons: ['groups/alpha/CLAUDE.md', 'groups/zeta/CLAUDE.md'],
        affectedGroups: ['alpha', 'zeta'],
      },
      {
        kind: 'telegram-injection',
        reasons: ['groups/alpha/CLAUDE.md', 'groups/zeta/CLAUDE.md'],
      },
    ]);
  });

  it('marks Telegram-visible host paths for injection acceptance', () => {
    expect(kinds([changed('src/core/channels/telegram.ts')])).toContain('telegram-injection');
    expect(kinds([changed('src/core/delivery/delivery.ts')])).toContain('telegram-injection');
    expect(kinds([changed('src/shared/util/text.ts')])).not.toContain('telegram-injection');
  });

  it('wraps classifications in a stable schema-v1 plan', () => {
    const changes = [changed('src/index.ts')];
    const plan = createDeploymentPlan({
      since: 'main',
      to: 'HEAD',
      sinceSha: 'a'.repeat(40),
      toSha: 'b'.repeat(40),
      changes,
    });

    expect(plan).toMatchObject({
      schemaVersion: 1,
      scope: 'committed-range',
      complete: true,
      decision: 'required',
      source: { since: 'main', to: 'HEAD' },
      changes,
      deploymentRequired: true,
    });
  });

  it('canonicalizes duplicate and unordered changes', () => {
    const a = changed('web/src/App.tsx');
    const b = changed('src/index.ts');
    const args = { since: 'a', to: 'b', sinceSha: '1', toSha: '2' };

    expect(createDeploymentPlan({ ...args, changes: [a, b, a] })).toEqual(
      createDeploymentPlan({ ...args, changes: [b, a] }),
    );
  });

  it('requires no deployment for top-level test helpers and baselines', () => {
    const changes = [changed('tests/support/example-data.mjs'), changed('tests/lint/comment-lines.baseline.json')];
    expect(createDeploymentPlan({ since: 'a', to: 'b', sinceSha: '1', toSha: '2', changes })).toMatchObject({
      complete: true,
      decision: 'not-required',
      actions: [],
      warnings: [],
    });
  });

  it('marks warnings as an indeterminate decision', () => {
    expect(
      createDeploymentPlan({ since: 'a', to: 'b', sinceSha: '1', toSha: '2', changes: [changed('unknown.cfg')] }),
    ).toMatchObject({ complete: false, decision: 'indeterminate', deploymentRequired: false });
  });

  it('recycles and injects group prompts and private skills without rebuilding the base image', () => {
    const result = classifyDeploymentChanges([
      changed('groups/alpha/CLAUDE.local.md'),
      changed('groups/alpha/skills/private/SKILL.md'),
    ]);

    expect(result.actions.map((action) => action.kind)).toEqual(['recycle-agent-containers', 'telegram-injection']);
    expect(result.actions[0]).toMatchObject({ affectedGroups: ['alpha'] });
  });

  it('classifies both sides of a cross-domain rename', () => {
    const result = classifyDeploymentChanges([changed('web/src/moved.ts', 'src/moved.ts')]);

    expect(result.domains).toEqual(['host', 'web']);
    expect(kinds([changed('web/src/moved.ts', 'src/moved.ts')])).toEqual([
      'verify-host',
      'verify-web',
      'build-host',
      'build-web',
      'restart-host',
    ]);
  });

  it('conservatively classifies root dependencies and environment changes', () => {
    const result = classifyDeploymentChanges([changed('package.json'), changed('.env')]);

    expect(result.domains).toEqual(['host', 'web', 'base-image', 'config']);
    expect(result.actions.map((action) => action.kind)).toEqual([
      'install-host-deps',
      'verify-host',
      'verify-web',
      'build-host',
      'build-web',
      'build-base-image',
      'refresh-derived-images',
      'recycle-agent-containers',
      'restart-host',
    ]);
  });

  it('ignores docs and tests but warns for unknown paths', () => {
    const result = classifyDeploymentChanges([
      changed('docs/note.md'),
      changed('tests/fixtures/example.json'),
      changed('src/example.test.ts'),
      changed('mystery/runtime.conf'),
    ]);

    expect(result).toEqual({
      domains: [],
      actions: [],
      deploymentRequired: false,
      warnings: ['Unclassified deployment impact: mystery/runtime.conf'],
    });
  });

  it('returns an empty stable plan for an empty diff', () => {
    expect(classifyDeploymentChanges([])).toEqual({
      domains: [],
      actions: [],
      deploymentRequired: false,
      warnings: [],
    });
  });
});
