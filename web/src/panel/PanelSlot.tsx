import { Component, Suspense, type ComponentType, type ErrorInfo, type ReactNode } from 'react';

import { message } from '../../../src/shared/i18n/messages';
import {
  PANEL_SLOT_SPECS,
  type PanelSlot as PanelSlotName,
  type PanelSlotProps,
} from '../../../src/shared/contracts/shared/panel';
import { useMessage } from '../i18n';
import { cn } from '../lib/cn';
import {
  contributionsFor,
  PANEL_SKELETON_CLASS,
  PANEL_SPAN_CLASS,
  type PanelModules,
  type WebPanelContribution,
} from './contributions';
import { contributionTitle } from './contributionTitle';
import { PANEL_COMPONENT_REGISTRY } from './registry';

export type PanelRegistry = Readonly<Record<string, ComponentType<never>>>;

function useContributionTitle(contribution: WebPanelContribution): string {
  const m = useMessage();
  return contributionTitle(contribution, m);
}

function ContributionSkeleton({ contribution }: { contribution: WebPanelContribution }) {
  const m = useMessage();
  const title = useContributionTitle(contribution);
  return (
    <div
      role="status"
      aria-label={m(message('shell.panel.loading', { title }))}
      className={cn('animate-pulse rounded-sm bg-hover', PANEL_SKELETON_CLASS[contribution.size ?? 'none'])}
    />
  );
}

function ContributionError({ contribution }: { contribution: WebPanelContribution }) {
  const m = useMessage();
  const title = useContributionTitle(contribution);
  return (
    <div
      role="alert"
      className="rounded-sm border border-border-strong bg-surface px-[18px] py-[14px] text-[13px] text-text-muted"
    >
      {m(message('shell.panel.failed', { title }))}
    </div>
  );
}

class ContributionBoundary extends Component<
  { contribution: WebPanelContribution; children: ReactNode; failedFallback?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const { id, extensionId } = this.props.contribution;
    console.error(`Panel contribution ${id} of ${extensionId} failed`, error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return this.props.failedFallback ?? <ContributionError contribution={this.props.contribution} />;
  }
}

export function PanelContributionView<Slot extends PanelSlotName>({
  contribution,
  props,
  registry = PANEL_COMPONENT_REGISTRY as unknown as PanelRegistry,
  loadingFallback,
  failedFallback,
}: {
  contribution: WebPanelContribution;
  props: PanelSlotProps[Slot];
  registry?: PanelRegistry;
  loadingFallback?: ReactNode;
  failedFallback?: ReactNode;
}) {
  const Rendered = registry[contribution.component] as unknown as ComponentType<PanelSlotProps[Slot]> | undefined;
  if (!Rendered) return null;
  return (
    <ContributionBoundary contribution={contribution} failedFallback={failedFallback}>
      <Suspense fallback={loadingFallback ?? <ContributionSkeleton contribution={contribution} />}>
        <Rendered {...(props as PanelSlotProps[Slot] & object)} />
      </Suspense>
    </ContributionBoundary>
  );
}

export function PanelSlot<Slot extends PanelSlotName>({
  slot,
  modules,
  props,
  registry,
  className,
}: {
  slot: Slot;
  modules: PanelModules;
  props: PanelSlotProps[Slot];
  registry?: PanelRegistry;
  className?: string;
}) {
  const entries = contributionsFor(modules, slot);
  if (entries.length === 0) return null;
  const sized = PANEL_SLOT_SPECS[slot].sizes.length > 0;
  return (
    <div
      data-panel-slot={slot}
      className={cn(
        sized ? 'grid grid-cols-12 gap-[16px]' : 'flex flex-col gap-[16px]',
        '[&:not(:has(>:not(:empty)))]:hidden',
        className,
      )}
    >
      {entries.map((entry) => (
        <div
          key={entry.id}
          data-panel-contribution={entry.id}
          className={cn('min-w-0 empty:hidden', sized && entry.size ? PANEL_SPAN_CLASS[entry.size] : undefined)}
        >
          <PanelContributionView<Slot> contribution={entry} props={props} registry={registry} />
        </div>
      ))}
    </div>
  );
}
