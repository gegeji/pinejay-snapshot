import { describe, expect, it } from 'vitest';

import {
  compareMountPlan,
  mountPlanMatches,
  validateMountPlan,
  type ExistingMount,
  type PlannedMount,
} from './mount-planner.js';

function planned(overrides: Partial<PlannedMount> = {}): PlannedMount {
  return {
    category: 'session-workspace',
    hostPath: '/host/session',
    containerPath: '/workspace',
    readonly: false,
    ...overrides,
  };
}

describe('validateMountPlan', () => {
  it('accepts the real nesting the runtime depends on', () => {
    const plan = [
      planned({ category: 'session-workspace', containerPath: '/workspace', hostPath: '/host/sess' }),
      planned({ category: 'group-workspace', containerPath: '/workspace/agent', hostPath: '/host/group' }),
    ];

    expect(validateMountPlan(plan)).toEqual([]);
  });

  it('rejects two mounts claiming the same container path', () => {
    const plan = [
      planned({ category: 'provider-credentials', containerPath: '/home/node/.codex', hostPath: '/a' }),
      planned({ category: 'tool-cache', containerPath: '/home/node/.codex', hostPath: '/b' }),
    ];

    const violations = validateMountPlan(plan);

    expect(violations).toHaveLength(1);
    expect(violations[0]!.kind).toBe('duplicate-container-path');
    expect(violations[0]!.message).toContain('provider-credentials');
    expect(violations[0]!.message).toContain('tool-cache');
  });

  it('treats a trailing slash as the same path', () => {
    const plan = [
      planned({ containerPath: '/workspace' }),
      planned({ category: 'group-workspace', containerPath: '/workspace/' }),
    ];

    expect(validateMountPlan(plan)[0]?.kind).toBe('duplicate-container-path');
  });

  it('rejects a writable mount inside a read-only one', () => {
    const plan = [
      planned({ category: 'global-readonly', containerPath: '/workspace/global', readonly: true, hostPath: '/g' }),
      planned({ category: 'additional-approved', containerPath: '/workspace/global/scratch', readonly: false }),
    ];

    const violations = validateMountPlan(plan);

    expect(violations).toHaveLength(1);
    expect(violations[0]!.kind).toBe('writable-inside-readonly');
  });

  it('allows a read-only mount inside a writable one', () => {
    const plan = [
      planned({ category: 'group-workspace', containerPath: '/workspace/agent', readonly: false }),
      planned({
        category: 'global-readonly',
        containerPath: '/workspace/agent/.claude-fragments',
        readonly: true,
        hostPath: '/f',
      }),
    ];

    expect(validateMountPlan(plan)).toEqual([]);
  });

  it('does not mistake a sibling with a shared prefix for nesting', () => {
    const plan = [
      planned({ category: 'global-readonly', containerPath: '/workspace/global', readonly: true, hostPath: '/g' }),
      planned({ category: 'additional-approved', containerPath: '/workspace/globalscratch', readonly: false }),
    ];

    expect(validateMountPlan(plan)).toEqual([]);
  });
});

describe('compareMountPlan', () => {
  const existing: ExistingMount[] = [
    { hostPath: '/host/sess', containerPath: '/workspace', readonly: false },
    { hostPath: '/host/group', containerPath: '/workspace/agent', readonly: false },
  ];

  it('reports agreement regardless of order', () => {
    const plan = [
      planned({ category: 'group-workspace', containerPath: '/workspace/agent', hostPath: '/host/group' }),
      planned({ category: 'session-workspace', containerPath: '/workspace', hostPath: '/host/sess' }),
    ];

    expect(mountPlanMatches(compareMountPlan(plan, existing))).toBe(true);
  });

  it('reports a mount the plan invented', () => {
    const plan = [
      ...existing.map((m) => planned({ ...m, category: 'session-workspace' })),
      planned({ category: 'tool-cache', containerPath: '/home/node/.cache', hostPath: '/c' }),
    ];

    expect(compareMountPlan(plan, existing).missingFromExisting).toEqual(['/home/node/.cache']);
  });

  it('reports a mount the plan forgot', () => {
    const plan = [planned({ category: 'session-workspace', containerPath: '/workspace', hostPath: '/host/sess' })];

    expect(compareMountPlan(plan, existing).missingFromPlan).toEqual(['/workspace/agent']);
  });

  it('reports a differing host path', () => {
    const plan = [
      planned({ category: 'session-workspace', containerPath: '/workspace', hostPath: '/host/sess' }),
      planned({ category: 'group-workspace', containerPath: '/workspace/agent', hostPath: '/host/WRONG' }),
    ];

    expect(compareMountPlan(plan, existing).differing).toEqual(['/workspace/agent']);
  });

  it('reports a differing read-only flag', () => {
    const plan = [
      planned({ category: 'session-workspace', containerPath: '/workspace', hostPath: '/host/sess' }),
      planned({
        category: 'group-workspace',
        containerPath: '/workspace/agent',
        hostPath: '/host/group',
        readonly: true,
      }),
    ];

    expect(compareMountPlan(plan, existing).differing).toEqual(['/workspace/agent']);
  });
});
