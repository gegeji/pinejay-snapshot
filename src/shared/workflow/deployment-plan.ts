export type DeployDomain = 'host' | 'web' | 'agent-runtime' | 'base-image' | 'group-image' | 'config';

export type DeployActionKind =
  | 'install-host-deps'
  | 'verify-host'
  | 'verify-web'
  | 'verify-agent'
  | 'build-host'
  | 'build-web'
  | 'build-base-image'
  | 'refresh-derived-images'
  | 'recycle-agent-containers'
  | 'restart-host'
  | 'telegram-injection';

export type ChangedPathStatus = 'A' | 'C' | 'D' | 'M' | 'R' | 'T' | 'U' | 'X' | 'B';

export interface ChangedPath {
  status: ChangedPathStatus;
  path: string;
  previousPath?: string;
}

export interface PlannedAction {
  kind: DeployActionKind;
  reasons: string[];
  affectedGroups?: string[] | 'all-derived';
}

export interface ChangeClassification {
  domains: DeployDomain[];
  actions: PlannedAction[];
  deploymentRequired: boolean;
  warnings: string[];
}

export interface DeploymentPlan extends ChangeClassification {
  schemaVersion: 1;
  scope: 'committed-range';
  complete: boolean;
  decision: 'required' | 'not-required' | 'indeterminate';
  source: {
    since: string;
    to: string;
    sinceSha: string;
    toSha: string;
  };
  changes: ChangedPath[];
}

const DOMAIN_ORDER: DeployDomain[] = ['host', 'web', 'agent-runtime', 'base-image', 'group-image', 'config'];

const ACTION_ORDER: DeployActionKind[] = [
  'install-host-deps',
  'verify-host',
  'verify-web',
  'verify-agent',
  'build-host',
  'build-web',
  'build-base-image',
  'refresh-derived-images',
  'recycle-agent-containers',
  'restart-host',
  'telegram-injection',
];

const NON_RUNTIME_PATH =
  /^(?:AGENTS\.md$|CLAUDE\.md$|docs\/|tests\/|coordination\/|\.github\/|.*(?:^|\/)__tests__\/|.*\.(?:test|spec)\.[^/]+$)/;
const GROUP_RUNTIME_PATH = /^groups\/([^/]+)\//;

interface MutableAction {
  reasons: Set<string>;
  affectedGroups?: Set<string> | 'all-derived';
}

interface ClassificationAccumulator {
  domains: Set<DeployDomain>;
  actions: Map<DeployActionKind, MutableAction>;
  warnings: Set<string>;
}

function addActions(
  acc: ClassificationAccumulator,
  path: string,
  domains: DeployDomain[],
  actions: DeployActionKind[],
): void {
  for (const domain of domains) acc.domains.add(domain);
  for (const kind of actions) {
    const action = acc.actions.get(kind) ?? { reasons: new Set<string>() };
    action.reasons.add(path);
    acc.actions.set(kind, action);
  }
}

function classifyPath(acc: ClassificationAccumulator, path: string): void {
  if (NON_RUNTIME_PATH.test(path)) return;

  const groupRuntimeMatch = path.match(GROUP_RUNTIME_PATH);
  if (groupRuntimeMatch) {
    addActions(acc, path, ['agent-runtime', 'config'], ['recycle-agent-containers', 'telegram-injection']);
    const recycle = acc.actions.get('recycle-agent-containers');
    if (recycle) {
      if (groupRuntimeMatch[1] === 'global') recycle.affectedGroups = 'all-derived';
      else if (recycle.affectedGroups !== 'all-derived') {
        const groups = recycle.affectedGroups ?? new Set<string>();
        groups.add(groupRuntimeMatch[1]);
        recycle.affectedGroups = groups;
      }
    }
    return;
  }

  if (path === '.env') {
    addActions(
      acc,
      path,
      ['host', 'base-image', 'config'],
      ['build-base-image', 'refresh-derived-images', 'recycle-agent-containers', 'restart-host'],
    );
    return;
  }

  if (/^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(path)) {
    addActions(
      acc,
      path,
      ['host', 'web', 'base-image'],
      [
        'install-host-deps',
        'verify-host',
        'verify-web',
        'build-host',
        'build-web',
        'build-base-image',
        'refresh-derived-images',
        'recycle-agent-containers',
        'restart-host',
      ],
    );
    return;
  }

  if (/^container\/agent-runner\/(?:package\.json|bun\.lock)$/.test(path)) {
    addActions(
      acc,
      path,
      ['agent-runtime', 'base-image'],
      ['verify-agent', 'build-base-image', 'refresh-derived-images', 'recycle-agent-containers'],
    );
    return;
  }

  if (/^container\/(?:Dockerfile|entrypoint\.sh|build\.sh|\.dockerignore)/.test(path)) {
    addActions(acc, path, ['base-image'], ['build-base-image', 'refresh-derived-images', 'recycle-agent-containers']);
    return;
  }

  if (path === 'container/agent-runner/tsconfig.json') {
    addActions(acc, path, ['agent-runtime'], ['verify-agent']);
    return;
  }

  if (/^container\/agent-runner\/src\//.test(path)) {
    addActions(acc, path, ['agent-runtime'], ['verify-agent', 'recycle-agent-containers', 'telegram-injection']);
    return;
  }

  if (/^container\/skills\//.test(path)) {
    addActions(acc, path, ['agent-runtime'], ['recycle-agent-containers', 'telegram-injection']);
    return;
  }

  if (/^web\//.test(path) || /^(?:vite|tailwind)\.config\.[^/]+$/.test(path)) {
    addActions(acc, path, ['web'], ['verify-web', 'build-web', 'restart-host']);
    return;
  }

  if (/^src\/shared\/contracts\/shared\//.test(path)) {
    addActions(
      acc,
      path,
      ['host', 'web', 'agent-runtime'],
      [
        'verify-host',
        'verify-web',
        'verify-agent',
        'build-host',
        'build-web',
        'recycle-agent-containers',
        'restart-host',
        'telegram-injection',
      ],
    );
    return;
  }

  if (
    /^src\//.test(path) ||
    /^tsconfig(?:\.[^/]+)?\.json$/.test(path) ||
    /^scripts\/copy-widget-assets\.mjs$/.test(path)
  ) {
    addActions(acc, path, ['host'], ['verify-host', 'build-host', 'restart-host']);
    if (
      /^src\/(?:core\/(?:router(?:\.|\/)|delivery\/delivery\.|container\/container-runner\.|session\/session-manager\.|channels\/)|shared\/(?:providers\/|channels\/|permissions\/)|extensions\/(?:cli|logical-channel-switch)\/|cli\/)/.test(
        path,
      )
    ) {
      addActions(acc, path, [], ['telegram-injection']);
    }
    return;
  }

  acc.warnings.add(`Unclassified deployment impact: ${path}`);
}

export function classifyDeploymentChanges(changes: ChangedPath[]): ChangeClassification {
  const acc: ClassificationAccumulator = {
    domains: new Set(),
    actions: new Map(),
    warnings: new Set(),
  };

  for (const change of changes) {
    classifyPath(acc, change.path);
    if (change.previousPath) classifyPath(acc, change.previousPath);
  }

  const refreshDerived = acc.actions.get('refresh-derived-images');
  if (refreshDerived && acc.domains.has('base-image')) refreshDerived.affectedGroups = 'all-derived';

  return {
    domains: DOMAIN_ORDER.filter((domain) => acc.domains.has(domain)),
    actions: ACTION_ORDER.flatMap((kind) => {
      const action = acc.actions.get(kind);
      if (!action) return [];
      return [
        {
          kind,
          reasons: [...action.reasons].sort(),
          ...(action.affectedGroups
            ? {
                affectedGroups:
                  action.affectedGroups === 'all-derived' ? 'all-derived' : [...action.affectedGroups].sort(),
              }
            : {}),
        },
      ];
    }),
    deploymentRequired: acc.actions.size > 0,
    warnings: [...acc.warnings].sort(),
  };
}

export function createDeploymentPlan(args: {
  since: string;
  to: string;
  sinceSha: string;
  toSha: string;
  changes: ChangedPath[];
}): DeploymentPlan {
  const changes = [...new Map(args.changes.map((change) => [JSON.stringify(change), change])).values()].sort((a, b) =>
    `${a.path}\0${a.previousPath ?? ''}\0${a.status}`.localeCompare(`${b.path}\0${b.previousPath ?? ''}\0${b.status}`),
  );
  const classification = classifyDeploymentChanges(changes);
  const complete = classification.warnings.length === 0;
  return {
    schemaVersion: 1,
    scope: 'committed-range',
    complete,
    decision: complete ? (classification.deploymentRequired ? 'required' : 'not-required') : 'indeterminate',
    source: {
      since: args.since,
      to: args.to,
      sinceSha: args.sinceSha,
      toSha: args.toSha,
    },
    changes,
    ...classification,
  };
}
