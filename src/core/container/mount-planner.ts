export type MountCategory =
  | 'session-workspace'
  | 'group-workspace'
  | 'provider-credentials'
  | 'additional-approved'
  | 'global-readonly'
  | 'product-code'
  | 'tool-cache';

export interface PlannedMount {
  category: MountCategory;
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

export interface MountPlanViolation {
  kind: 'duplicate-container-path' | 'unsafe-nesting' | 'writable-inside-readonly';
  message: string;
}

export interface ExistingMount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

function normalize(p: string): string {
  return p.replace(/\/+$/, '') || '/';
}

function isStrictlyInside(parent: string, child: string): boolean {
  const a = normalize(parent);
  const b = normalize(child);
  return b !== a && b.startsWith(a === '/' ? '/' : `${a}/`);
}

export function validateMountPlan(plan: readonly PlannedMount[]): MountPlanViolation[] {
  const violations: MountPlanViolation[] = [];

  const byContainerPath = new Map<string, PlannedMount>();
  for (const mount of plan) {
    const key = normalize(mount.containerPath);
    const existing = byContainerPath.get(key);
    if (existing) {
      violations.push({
        kind: 'duplicate-container-path',
        message: `${mount.containerPath} claimed by both ${existing.category} and ${mount.category}`,
      });
      continue;
    }
    byContainerPath.set(key, mount);
  }

  for (const outer of plan) {
    if (!outer.readonly) continue;
    for (const inner of plan) {
      if (inner === outer || inner.readonly) continue;
      if (isStrictlyInside(outer.containerPath, inner.containerPath)) {
        violations.push({
          kind: 'writable-inside-readonly',
          message: `writable ${inner.containerPath} (${inner.category}) sits inside read-only ${outer.containerPath} (${outer.category})`,
        });
      }
    }
  }

  return violations;
}

export interface MountPlanComparison {
  missingFromExisting: string[];
  missingFromPlan: string[];
  differing: string[];
}

export function compareMountPlan(
  plan: readonly PlannedMount[],
  existing: readonly ExistingMount[],
): MountPlanComparison {
  const planByPath = new Map(plan.map((m) => [normalize(m.containerPath), m]));
  const existingByPath = new Map(existing.map((m) => [normalize(m.containerPath), m]));

  const missingFromExisting: string[] = [];
  const missingFromPlan: string[] = [];
  const differing: string[] = [];

  for (const [key, planned] of planByPath) {
    const actual = existingByPath.get(key);
    if (!actual) {
      missingFromExisting.push(key);
      continue;
    }
    if (normalize(actual.hostPath) !== normalize(planned.hostPath) || actual.readonly !== planned.readonly) {
      differing.push(key);
    }
  }
  for (const key of existingByPath.keys()) {
    if (!planByPath.has(key)) missingFromPlan.push(key);
  }

  return {
    missingFromExisting: missingFromExisting.sort(),
    missingFromPlan: missingFromPlan.sort(),
    differing: differing.sort(),
  };
}

export function mountPlanMatches(comparison: MountPlanComparison): boolean {
  return (
    comparison.missingFromExisting.length === 0 &&
    comparison.missingFromPlan.length === 0 &&
    comparison.differing.length === 0
  );
}

export function planGlobalReadonlyMounts(globalDir: string | null): PlannedMount[] {
  if (!globalDir) return [];
  return [
    {
      category: 'global-readonly',
      hostPath: globalDir,
      containerPath: '/workspace/global',
      readonly: true,
    },
  ];
}

export interface ProductCodeInputs {
  agentRunnerSrc: string;
  sharedContractsSrc: string;
  skillsSrc: string | null;
  hostPluginDir?: string | null;
}

export function planProductCodeMounts(inputs: ProductCodeInputs): PlannedMount[] {
  const planned: PlannedMount[] = [
    { category: 'product-code', hostPath: inputs.agentRunnerSrc, containerPath: '/app/src', readonly: true },
    { category: 'product-code', hostPath: inputs.sharedContractsSrc, containerPath: '/app/shared', readonly: true },
  ];
  if (inputs.skillsSrc) {
    planned.push({
      category: 'product-code',
      hostPath: inputs.skillsSrc,
      containerPath: '/app/skills',
      readonly: true,
    });
  }
  if (inputs.hostPluginDir) {
    planned.push({
      category: 'product-code',
      hostPath: inputs.hostPluginDir,
      containerPath: '/app/host-plugin',
      readonly: true,
    });
  }
  return planned;
}

export interface ProviderCredentialInputs {
  providerFamily: string;
  claudeDir: string;
}

export function planProviderCredentialMounts(inputs: ProviderCredentialInputs): PlannedMount[] {
  if (inputs.providerFamily !== 'anthropic') return [];
  return [
    {
      category: 'provider-credentials',
      hostPath: inputs.claudeDir,
      containerPath: '/home/node/.claude',
      readonly: false,
    },
  ];
}

export interface WorkspaceInputs {
  sessionDir: string;
  groupDir: string;
  fragmentsDir: string | null;
  instructionsDir?: string | null;
}

export function planWorkspaceMounts(inputs: WorkspaceInputs): PlannedMount[] {
  const planned: PlannedMount[] = [
    { category: 'session-workspace', hostPath: inputs.sessionDir, containerPath: '/workspace', readonly: false },
    { category: 'group-workspace', hostPath: inputs.groupDir, containerPath: '/workspace/agent', readonly: false },
  ];
  if (inputs.fragmentsDir) {
    planned.push({
      category: 'group-workspace',
      hostPath: inputs.fragmentsDir,
      containerPath: '/workspace/agent/.claude-fragments',
      readonly: true,
    });
  }
  if (inputs.instructionsDir) {
    planned.push({
      category: 'group-workspace',
      hostPath: inputs.instructionsDir,
      containerPath: '/workspace/agent/.agent-instructions',
      readonly: true,
    });
  }
  return planned;
}
