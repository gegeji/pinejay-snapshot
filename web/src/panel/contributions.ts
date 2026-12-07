import {
  PANEL_COMPONENT_SLOTS,
  panelContractVersion,
  comparePanelContributions,
  isPanelComponentKey,
  isPanelSlot,
  panelContributionProblems,
  type PanelComponentKey,
  type PanelContribution,
  type PanelSize,
  type PanelSlot,
} from '../../../src/shared/contracts/shared/panel';

export type WebPanelContribution = PanelContribution & { readonly component: PanelComponentKey };

export interface PanelModules {
  readonly contractVersion: string | null;
  readonly contributions: readonly WebPanelContribution[];
}

export const NO_PANEL_MODULES: PanelModules = { contractVersion: null, contributions: [] };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parsePanelModules(json: unknown, warn: (text: string) => void = console.warn): PanelModules {
  const body = record(json);
  const contractVersion = typeof body?.contractVersion === 'string' ? body.contractVersion : null;
  const contributions: WebPanelContribution[] = [];
  for (const entry of Array.isArray(body?.modules) ? body.modules : []) {
    const module = record(entry);
    if (!module || typeof module.id !== 'string' || !Array.isArray(module.contributions)) continue;
    for (const item of module.contributions) {
      const value = record(item);
      if (!value || typeof value.id !== 'string') continue;
      const { slot, component } = value;
      if (!isPanelSlot(slot) || !isPanelComponentKey(component) || PANEL_COMPONENT_SLOTS[component] !== slot) {
        warn(
          `Panel contribution ${value.id} of ${module.id} skipped: unknown slot or component ${String(slot)}/${String(component)}`,
        );
        continue;
      }
      const contribution = { ...(value as unknown as PanelContribution), slot, component, extensionId: module.id };
      const problems = panelContributionProblems(contribution);
      if (problems.length > 0) {
        warn(`Panel contribution ${value.id} of ${module.id} skipped: ${problems.join('; ')}`);
        continue;
      }
      contributions.push(contribution);
    }
  }
  return { contractVersion, contributions };
}

export function panelContractStale(modules: PanelModules): boolean {
  return modules.contractVersion !== null && modules.contractVersion !== panelContractVersion();
}

export function contributionsFor(modules: PanelModules, slot: PanelSlot): WebPanelContribution[] {
  return modules.contributions.filter((entry) => entry.slot === slot).sort(comparePanelContributions);
}

/**
 * Column span on the 12-column grid. Below the `md` breakpoint every size
 * takes the full row. Literal class names, so Tailwind sees them.
 */
export const PANEL_SPAN_CLASS: Readonly<Record<PanelSize, string>> = {
  s3: 'col-span-12 md:col-span-3',
  m6: 'col-span-12 md:col-span-6',
  l12: 'col-span-12',
};

export const PANEL_SKELETON_CLASS: Readonly<Record<PanelSize | 'none', string>> = {
  s3: 'h-[112px]',
  m6: 'h-[144px]',
  l12: 'h-[144px]',
  none: 'h-[40px]',
};
