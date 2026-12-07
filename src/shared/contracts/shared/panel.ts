export const PANEL_SLOTS = ['overview.card', 'nav.entry', 'page', 'more.section', 'group.panel'] as const;
export type PanelSlot = (typeof PANEL_SLOTS)[number];

export const CORE_RAIL_SLOT_IDS = [
  'overview',
  'ops',
  'sessions',
  'serverLogin',
  'development',
  'widgets',
  'other',
] as const;
export type CoreRailSlotId = (typeof CORE_RAIL_SLOT_IDS)[number];

export const PANEL_SIZES = ['s3', 'm6', 'l12'] as const;
export type PanelSize = (typeof PANEL_SIZES)[number];
export const PANEL_SIZE_COLUMNS: Readonly<Record<PanelSize, number>> = { s3: 3, m6: 6, l12: 12 };

export type PanelRouteRule = 'page' | 'link' | 'none';

export interface SlotSpec {
  readonly sizes: readonly PanelSize[];
  readonly route: PanelRouteRule;
}

export const PANEL_SLOT_SPECS = {
  'overview.card': { sizes: ['s3', 'm6', 'l12'], route: 'none' },
  'nav.entry': { sizes: [], route: 'link' },
  page: { sizes: [], route: 'page' },
  'more.section': { sizes: [], route: 'none' },
  'group.panel': { sizes: ['m6', 'l12'], route: 'none' },
} as const satisfies Readonly<Record<PanelSlot, SlotSpec>>;

export const PANEL_COMPONENT_KEYS = [
  'chronicle.nav-entry',
  'chronicle.page',
  'weather-alerts.nav-entry',
  'weather-alerts.page',
  'wiki.nav-entry',
  'wiki.page',
] as const;
export type PanelComponentKey = (typeof PANEL_COMPONENT_KEYS)[number];

export const PANEL_COMPONENT_SLOTS = {
  'chronicle.nav-entry': 'nav.entry',
  'chronicle.page': 'page',
  'weather-alerts.nav-entry': 'nav.entry',
  'weather-alerts.page': 'page',
  'wiki.nav-entry': 'nav.entry',
  'wiki.page': 'page',
} as const satisfies Readonly<Record<PanelComponentKey, PanelSlot>>;

export interface PanelSlotProps {
  readonly 'overview.card': Record<string, never>;
  readonly 'nav.entry': { readonly size: number; readonly className?: string };
  readonly page: Record<string, never>;
  readonly 'more.section': Record<string, never>;
  readonly 'group.panel': { readonly agentGroupId: string };
}

export interface PanelRoute {
  readonly path: string;
  readonly boardRoute?: string;
  readonly subtree?: true;
}

export interface PanelNavLink {
  readonly path: string;
  readonly titleKey: string;
}

export interface PanelPlacement {
  readonly after: CoreRailSlotId;
}

export interface PanelContributionInput {
  readonly id: string;
  readonly slot: PanelSlot;
  readonly component: PanelComponentKey;
  readonly titleKey: string;
  readonly order: number;
  readonly size?: PanelSize;
  readonly route?: PanelRoute;
  readonly placement?: PanelPlacement;
  readonly links?: readonly PanelNavLink[];
}

export interface PanelContribution extends PanelContributionInput {
  readonly extensionId: string;
}

export interface PanelModule {
  readonly id: string;
  readonly contributions: readonly PanelContributionInput[];
}

export interface PanelModulesResponse {
  readonly contractVersion: string;
  readonly modules: readonly PanelModule[];
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function panelContractVersion(): string {
  return `1.${fnv1a(JSON.stringify([PANEL_SLOTS, PANEL_SIZES, PANEL_SLOT_SPECS, PANEL_COMPONENT_SLOTS, CORE_RAIL_SLOT_IDS]))}`;
}

export const PANEL_MODULE_PATH_PREFIX = '/m/';

export function panelModulePathRoot(extensionId: string): string {
  return `${PANEL_MODULE_PATH_PREFIX}${extensionId}`;
}

export function panelComponentOwner(component: string): string {
  const dot = component.indexOf('.');
  return dot < 0 ? '' : component.slice(0, dot);
}

export interface SlotShapeProblem {
  readonly kind: 'size' | 'route';
  readonly message: string;
}

export function slotShapeProblems(
  slot: string,
  spec: { readonly sizes: readonly string[]; readonly route: string },
  size: unknown,
  hasRoute: boolean,
): SlotShapeProblem[] {
  const problems: SlotShapeProblem[] = [];
  if (spec.sizes.length === 0) {
    if (size !== undefined) problems.push({ kind: 'size', message: `slot ${slot} takes no size` });
  } else if (typeof size !== 'string' || !spec.sizes.includes(size)) {
    problems.push({ kind: 'size', message: `slot ${slot} needs a size of ${spec.sizes.join(', ')}` });
  }
  if (spec.route === 'none' && hasRoute) problems.push({ kind: 'route', message: `slot ${slot} takes no route` });
  if (spec.route !== 'none' && !hasRoute) problems.push({ kind: 'route', message: `slot ${slot} needs a route` });
  return problems;
}

export interface SlotExtras {
  readonly subtree: boolean;
  readonly placement: boolean;
  readonly links: boolean;
}

export function slotExtrasProblems(slot: string, spec: { readonly route: string }, extras: SlotExtras): string[] {
  const problems: string[] = [];
  if (extras.subtree && spec.route !== 'page') problems.push(`slot ${slot} takes no subtree route`);
  if (extras.placement && slot !== 'nav.entry') problems.push(`slot ${slot} takes no placement`);
  if (extras.links && slot !== 'nav.entry') problems.push(`slot ${slot} takes no links`);
  return problems;
}

export function isPathWithin(path: string, base: string): boolean {
  return path === base || path.startsWith(`${base}/`);
}

export function isCoreRailSlotId(value: unknown): value is CoreRailSlotId {
  return typeof value === 'string' && (CORE_RAIL_SLOT_IDS as readonly string[]).includes(value);
}

const CONTRIBUTION_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const PANEL_PATH = /^\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/;

export function isPanelSlot(value: unknown): value is PanelSlot {
  return typeof value === 'string' && (PANEL_SLOTS as readonly string[]).includes(value);
}

export function isPanelComponentKey(value: unknown): value is PanelComponentKey {
  return typeof value === 'string' && (PANEL_COMPONENT_KEYS as readonly string[]).includes(value);
}

export function panelContributionProblems(contribution: PanelContribution): string[] {
  const problems: string[] = [];
  const { id, extensionId, slot, component, titleKey, order, size, route, placement, links } = contribution;
  const label = `panel contribution ${String(id)} of ${extensionId}`;
  if (typeof id !== 'string' || !CONTRIBUTION_ID.test(id)) problems.push(`${label}: invalid id`);
  if (!isPanelSlot(slot)) {
    problems.push(`${label}: unknown slot ${String(slot)}`);
    return problems;
  }
  if (!isPanelComponentKey(component)) problems.push(`${label}: unknown component key ${String(component)}`);
  else {
    if (PANEL_COMPONENT_SLOTS[component] !== slot) {
      problems.push(`${label}: component ${component} renders in ${PANEL_COMPONENT_SLOTS[component]}, not ${slot}`);
    }
    if (panelComponentOwner(component) !== extensionId) {
      problems.push(`${label}: component ${component} does not belong to ${extensionId}`);
    }
  }
  if (typeof titleKey !== 'string' || titleKey.length === 0) problems.push(`${label}: missing titleKey`);
  if (!Number.isInteger(order)) problems.push(`${label}: order must be an integer`);
  const spec: SlotSpec = PANEL_SLOT_SPECS[slot];
  const shape = slotShapeProblems(slot, spec, size, route !== undefined);
  problems.push(...shape.map((problem) => `${label}: ${problem.message}`));
  problems.push(
    ...slotExtrasProblems(slot, spec, {
      subtree: route?.subtree !== undefined,
      placement: placement !== undefined,
      links: links !== undefined,
    }).map((message) => `${label}: ${message}`),
  );
  if (placement !== undefined && slot === 'nav.entry' && !isCoreRailSlotId(placement?.after)) {
    problems.push(`${label}: placement.after ${String(placement?.after)} is not a core slot`);
  }
  if (links !== undefined && slot === 'nav.entry') {
    if (!Array.isArray(links) || links.length === 0) problems.push(`${label}: links must be a non-empty list`);
    else {
      for (const link of links) {
        if (typeof link?.path !== 'string' || !PANEL_PATH.test(link.path)) {
          problems.push(`${label}: link path ${String(link?.path)} is not a panel path`);
        } else if (!isPathWithin(link.path, panelModulePathRoot(extensionId))) {
          problems.push(`${label}: link path ${link.path} must be ${panelModulePathRoot(extensionId)} or below it`);
        }
        if (typeof link?.titleKey !== 'string' || link.titleKey.length === 0) {
          problems.push(`${label}: link ${String(link?.path)} needs a titleKey`);
        }
      }
    }
  }
  if (route?.subtree !== undefined && route.subtree !== true) problems.push(`${label}: subtree must be true`);
  if (spec.route === 'none' || !route || shape.some((problem) => problem.kind === 'route')) return problems;
  const root = panelModulePathRoot(extensionId);
  if (typeof route.path !== 'string' || !PANEL_PATH.test(route.path)) {
    problems.push(`${label}: route path ${String(route.path)} is not a panel path`);
  } else if (spec.route === 'page' && route.path !== root && !route.path.startsWith(`${root}/`)) {
    problems.push(`${label}: a page path must be ${root} or below it`);
  }
  if (spec.route === 'page' && (typeof route.boardRoute !== 'string' || route.boardRoute.length === 0)) {
    problems.push(`${label}: a page names the board route it reads`);
  } else if (spec.route === 'link' && route.boardRoute !== undefined) {
    problems.push(`${label}: a link names no board route`);
  }
  return problems;
}

export function panelCompositionProblems(
  contributions: readonly PanelContribution[],
  context: {
    readonly boardRoutes: readonly { readonly extensionId: string; readonly name: string }[];
    readonly isTitleKey: (key: string) => boolean;
  },
): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const pages = new Map<string, PanelContribution>();
  for (const contribution of contributions) {
    problems.push(...panelContributionProblems(contribution));
    if (ids.has(contribution.id)) problems.push(`duplicate panel contribution id ${contribution.id}`);
    ids.add(contribution.id);
    if (
      typeof contribution.titleKey === 'string' &&
      contribution.titleKey &&
      !context.isTitleKey(contribution.titleKey)
    ) {
      problems.push(
        `panel contribution ${contribution.id}: titleKey ${contribution.titleKey} is not a message without parameters`,
      );
    }
    if (contribution.slot !== 'page' || !contribution.route) continue;
    const path = contribution.route.path;
    if (pages.has(path)) problems.push(`duplicate panel page path ${path}`);
    pages.set(path, contribution);
    const registered = context.boardRoutes.some(
      (route) => route.extensionId === contribution.extensionId && route.name === contribution.route?.boardRoute,
    );
    if (!registered) {
      problems.push(
        `panel page ${contribution.id}: ${contribution.extensionId} registers no board route ${String(contribution.route.boardRoute)}`,
      );
    }
  }
  for (const [path, page] of pages) {
    for (const [otherPath, other] of pages) {
      if (other.route?.subtree && otherPath !== path && path.startsWith(`${otherPath}/`)) {
        problems.push(`panel page ${page.id}: ${path} is below the subtree page ${other.id} at ${otherPath}`);
      }
    }
  }
  const ownsPath = (extensionId: string, path: string): boolean => {
    for (const [pagePath, page] of pages) {
      if (page.extensionId !== extensionId) continue;
      if (pagePath === path || (page.route?.subtree && path.startsWith(`${pagePath}/`))) return true;
    }
    return false;
  };
  for (const contribution of contributions) {
    if (PANEL_SLOT_SPECS[contribution.slot]?.route !== 'link' || !contribution.route) continue;
    if (!ownsPath(contribution.extensionId, contribution.route.path)) {
      problems.push(
        `panel contribution ${contribution.id}: ${contribution.extensionId} contributes no page at ${contribution.route.path}`,
      );
    }
    for (const link of Array.isArray(contribution.links) ? contribution.links : []) {
      if (typeof link?.path !== 'string') continue;
      if (!ownsPath(contribution.extensionId, link.path)) {
        problems.push(
          `panel contribution ${contribution.id}: ${contribution.extensionId} contributes no page at link ${link.path}`,
        );
      }
      if (typeof link.titleKey === 'string' && link.titleKey && !context.isTitleKey(link.titleKey)) {
        problems.push(
          `panel contribution ${contribution.id}: link titleKey ${link.titleKey} is not a message without parameters`,
        );
      }
    }
  }
  return problems;
}

export function comparePanelContributions(
  a: { readonly order: number; readonly id: string },
  b: { readonly order: number; readonly id: string },
): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function panelModulesResponse(contributions: readonly PanelContribution[]): PanelModulesResponse {
  const modules = new Map<string, PanelContributionInput[]>();
  for (const { extensionId, ...contribution } of contributions) {
    const list = modules.get(extensionId) ?? [];
    list.push(contribution);
    modules.set(extensionId, list);
  }
  return {
    contractVersion: panelContractVersion(),
    modules: [...modules].map(([id, list]) => ({ id, contributions: list })),
  };
}
