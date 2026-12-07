import { useEffect, useMemo, useState, type ComponentType } from 'react';
import { ChartNoAxesColumnIncreasing, Ellipsis, Home, ListTodo, LogIn, Bot, ServerCog, X } from 'lucide-react';
import { NavLink, useLocation } from 'react-router-dom';
import { cn } from '../lib/cn';
import { ThemeMenu, ThemeSegment } from './ui/ThemeMenu';
import { LanguageMenu } from './ui/LanguageMenu';
import { LanguageSelect } from './ui/LanguageSelect';
import { useMessage } from '../i18n';
import { isParameterlessMessageKey, message, type MessageRef } from '../../../src/shared/i18n/messages';
import { useApprovalQueue, useConfirmationQueue } from '../hooks/useApprovalQueue';
import { useModules } from '../hooks/useModules';
import { StatusDot } from './ui/StatusDot';
import { PanelContributionView, PanelSlot } from '../panel/PanelSlot';
import { contributionTitle } from '../panel/contributionTitle';
import type { WebPanelContribution } from '../panel/contributions';
import { panelModulePathRoot, type CoreRailSlotId } from '../../../src/shared/contracts/shared/panel';

export interface AppHostStatus {
  state: 'healthy' | 'degraded' | 'unknown';
  label: MessageRef;
}

interface NavItem {
  to: string;
  count?: boolean;
  label: MessageRef;
  end?: boolean;
  matches?: (pathname: string) => boolean;
}

interface SlotGroupLink extends NavItem {
  text?: string;
}

interface SlotGroup {
  links: readonly SlotGroupLink[];
}

type RailIcon = ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;

interface RailItem extends NavItem {
  id: CoreRailSlotId;
  icon: RailIcon;
}

interface ModuleRailItem extends Omit<RailItem, 'id' | 'label' | 'icon'> {
  id: string;
  label: string;
  contribution: WebPanelContribution;
  group?: SlotGroup;
}

type AnyRailItem = RailItem | ModuleRailItem;

function ownsAny(bases: readonly string[]): (pathname: string) => boolean {
  return (pathname) => bases.some((base) => pathname === base || pathname.startsWith(`${base}/`));
}

const RAIL_LINKS: readonly RailItem[] = [
  { id: 'overview', to: '/', label: message('shell.nav.overview', {}), icon: Home, end: true },
  {
    id: 'ops',
    to: '/problems',
    label: message('shell.nav.ops', {}),
    icon: ServerCog,
    matches: ownsAny(['/problems', '/usage', '/access-requests', '/settings']),
  },
  {
    id: 'sessions',
    to: '/agents',
    label: message('shell.nav.groups', {}),
    icon: Bot,
    matches: ownsAny(['/agents', '/groups']),
  },
  { id: 'serverLogin', to: '/server-login', label: message('serverLogin.title', {}), icon: LogIn },
  {
    id: 'development',
    to: '/development',
    label: message('shell.nav.development', {}),
    icon: ListTodo,
    matches: ownsAny(['/development']),
  },
  { id: 'widgets', to: '/widgets', label: message('shell.nav.widgets', {}), icon: ChartNoAxesColumnIncreasing },
  {
    id: 'other',
    to: '/word',
    label: message('shell.nav.other', {}),
    icon: Ellipsis,
    matches: ownsAny(['/word', '/view', '/docs', '/memory', '/review-runs', '/courses']),
  },
] as const;

const SLOT_GROUPS: Readonly<Partial<Record<CoreRailSlotId, SlotGroup>>> = {
  ops: {
    links: [
      { to: '/problems', label: message('shell.nav.problems', {}) },
      { to: '/usage', label: message('shell.nav.usage', {}) },
      { to: '/access-requests', label: message('shell.nav.accessRequests', {}) },
      { to: '/settings/passkeys', label: message('shell.nav.accessDevices', {}) },
    ],
  },
  development: {
    links: [
      { to: '/development/approvals', label: message('development.approval.title', {}), count: true },
      { to: '/development', label: message('shell.nav.workItems', {}), end: true },
    ],
  },
  other: {
    links: [
      { to: '/word', label: message('shell.nav.word', {}) },
      { to: '/view', label: message('shell.nav.viewpoints', {}) },
      { to: '/docs', label: message('shell.nav.handbook', {}) },
      { to: '/memory', label: message('shell.nav.memory', {}), end: true },
      { to: '/review-runs', label: message('shell.nav.reviewRuns', {}) },
      { to: '/memory/settings', label: message('shell.nav.memorySettings', {}) },
      { to: '/courses', label: message('shell.nav.courses', {}) },
    ],
  },
};

const MOBILE_PRIMARY_COUNT = 5;

function itemIsActive(item: Pick<NavItem, 'to' | 'end' | 'matches'>, pathname: string): boolean {
  if (item.matches) return item.matches(pathname);
  if (item.end) return pathname === item.to;
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

function moduleLink(link: { path: string; titleKey: string }): SlotGroupLink {
  const parameterless = isParameterlessMessageKey as (key: string) => boolean;
  return parameterless(link.titleKey)
    ? { to: link.path, label: { key: link.titleKey, params: {} } as never }
    : { to: link.path, label: message('shell.nav.overview', {}), text: link.path };
}

function moduleRailItems(entries: readonly WebPanelContribution[], m: (ref: MessageRef) => string): ModuleRailItem[] {
  return entries
    .filter((entry) => entry.route)
    .map((entry) => ({
      id: `module:${entry.id}`,
      to: entry.route!.path,
      label: contributionTitle(entry, m),
      contribution: entry,
      matches: ownsAny([panelModulePathRoot(entry.extensionId)]),
      ...(entry.links?.length ? { group: { links: entry.links.map(moduleLink) } } : {}),
    }));
}

function mergeRailItems(modules: readonly ModuleRailItem[]): AnyRailItem[] {
  const after = new Map<string, ModuleRailItem[]>();
  const floating: ModuleRailItem[] = [];
  for (const item of modules) {
    const slot = item.contribution.placement?.after;
    if (!slot) floating.push(item);
    else after.set(slot, [...(after.get(slot) ?? []), item]);
  }
  const last = RAIL_LINKS.length - 1;
  return RAIL_LINKS.flatMap((item, index): AnyRailItem[] => [
    ...(index === last ? floating : []),
    item,
    ...(after.get(item.id) ?? []),
  ]);
}

function useRailItems(): { modules: ModuleRailItem[]; all: AnyRailItem[]; primary: AnyRailItem[] } {
  const m = useMessage();
  const { forSlot, modules: loaded } = useModules();
  return useMemo(() => {
    const modules = moduleRailItems(forSlot('nav.entry'), m);
    const all = mergeRailItems(modules);
    return { modules, all, primary: all.slice(0, MOBILE_PRIMARY_COUNT) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forSlot, loaded, m]);
}

function groupOf(item: AnyRailItem): SlotGroup | undefined {
  return 'contribution' in item ? item.group : SLOT_GROUPS[item.id];
}

function itemLabel(item: AnyRailItem, m: (ref: MessageRef) => string): string {
  return typeof item.label === 'string' ? item.label : m(item.label);
}

function RailIconView({ item, size, className }: { item: AnyRailItem; size: number; className?: string }) {
  if ('contribution' in item) {
    return (
      <PanelContributionView<'nav.entry'>
        contribution={item.contribution}
        props={{ size, className }}
        loadingFallback={<span aria-hidden style={{ width: size, height: size }} />}
        failedFallback={<span aria-hidden style={{ width: size, height: size }} />}
      />
    );
  }
  const Icon = item.icon;
  return <Icon size={size} aria-hidden className={className} />;
}

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent outline-none';

function RailLink({
  item,
  hasGroup = false,
  onOpenGroup,
}: {
  item: AnyRailItem;
  hasGroup?: boolean;
  onOpenGroup?: () => void;
}) {
  const m = useMessage();
  const location = useLocation();
  const active = itemIsActive(item, location.pathname);
  const label = itemLabel(item, m);
  return (
    <NavLink
      to={item.to}
      end={item.end}
      aria-label={label}
      onClick={hasGroup ? onOpenGroup : undefined}
      title={active ? m({ key: 'shell.current', params: { label } }) : label}
      className={cn(
        'relative grid size-[40px] shrink-0 place-items-center rounded-md transition-[background-color,color,transform] duration-100 active:scale-95',
        FOCUS_RING,
        active ? 'bg-nav-current text-accent-text' : 'text-text-muted hover:bg-hover hover:text-text-secondary',
      )}
    >
      <RailIconView item={item} size={17} />
      {item.id === 'development' && <ApprovalCount />}
    </NavLink>
  );
}

function usePendingCount(): number | null {
  const approvals = useApprovalQueue();
  const confirmations = useConfirmationQueue();
  if (approvals.error || confirmations.error || !approvals.data || !confirmations.data) return null;
  return approvals.data.length + confirmations.data.length;
}

function CountBadge({ count, className }: { count: number | null; className?: string }) {
  const m = useMessage();
  if (!count) return null;
  return (
    <span
      aria-label={m(message('development.approval.count', { count }))}
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent-text px-[5px] text-[11px] font-semibold leading-[14px] text-on-accent',
        className,
      )}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

function PendingCountText() {
  const m = useMessage();
  const count = usePendingCount();
  if (!count) return null;
  return (
    <span
      aria-label={m(message('development.approval.count', { count }))}
      className="shrink-0 text-[13px] font-medium leading-[18px] text-accent-text"
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

function ApprovalCount({ inline = false }: { inline?: boolean }) {
  const count = usePendingCount();
  return (
    <CountBadge
      count={count}
      className={
        inline
          ? 'ml-0'
          : cn(
              'absolute top-[-3px] shadow-[0_0_0_2px_var(--bg-surface)]',
              (count ?? 0) > 99 ? 'right-[-10px]' : 'right-[-4px]',
            )
      }
    />
  );
}

function SlotGroupPanel({ slot, group, onClose }: { slot: AnyRailItem; group: SlotGroup; onClose: () => void }) {
  const m = useMessage();
  const title = itemLabel(slot, m);
  return (
    <div
      data-slot-group-panel={slot.id}
      className="absolute left-[76px] top-[12px] z-50 flex max-h-[calc(100%-24px)] w-[304px] flex-col gap-[12px] rounded-lg border border-border bg-surface p-[16px] shadow-menu"
    >
      <header className="flex items-center">
        <h2 className="grow text-[15px] font-semibold leading-[20px] text-text">{title}</h2>
        <button
          type="button"
          aria-label={m({ key: 'shell.closeSlotGroup', params: {} })}
          onClick={onClose}
          className={cn(
            'grid size-[28px] shrink-0 place-items-center rounded-sm text-text-muted transition-[color,background-color,transform] duration-100 hover:bg-hover hover:text-text active:scale-95',
            FOCUS_RING,
          )}
        >
          <X size={15} aria-hidden />
        </button>
      </header>
      <nav aria-label={title} className="flex min-h-0 flex-col gap-[2px] overflow-y-auto">
        {group.links.map((link) => (
          <NavLink
            key={link.to}
            to={link.to}
            end={link.end}
            onClick={onClose}
            className={({ isActive }) =>
              cn(
                'flex h-[34px] shrink-0 items-center rounded-sm px-[10px] text-[13px] leading-[18px] transition-[background-color,color,transform] duration-100 active:scale-[0.98]',
                FOCUS_RING,
                isActive
                  ? 'bg-nav-current font-medium text-accent-text'
                  : 'text-text-secondary hover:bg-hover hover:text-text',
              )
            }
          >
            <span className="grow">{link.text ?? m(link.label)}</span>
            {link.count ? <PendingCountText /> : null}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

export function AppSidebar({
  hostStatus = { state: 'unknown', label: message('shell.host.unknown', {}) },
}: {
  hostStatus?: AppHostStatus;
}) {
  const location = useLocation();
  const m = useMessage();
  const { all } = useRailItems();
  const hostLine = `${m({ key: 'shell.runtimeStatus', params: {} })} ${m(hostStatus.label)}`;
  const [openSlot, setOpenSlot] = useState<string | null>(null);

  useEffect(() => {
    setOpenSlot((current) => {
      if (!current) return current;
      const slot = all.find((item) => item.id === current);
      return slot && itemIsActive(slot, location.pathname) ? current : null;
    });
  }, [location.pathname, all]);

  useEffect(() => {
    if (!openSlot) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenSlot(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [openSlot]);

  const openSlotItem = all.find((item) => item.id === openSlot) ?? null;
  const openGroup = openSlotItem ? groupOf(openSlotItem) : undefined;

  return (
    <aside className="relative z-40 hidden h-dvh w-[64px] shrink-0 flex-col items-center border-r border-border bg-surface py-[18px] md:flex">
      <nav
        aria-label={m({ key: 'shell.primaryViews', params: {} })}
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-[8px] overflow-y-auto py-[4px] [scrollbar-width:none] [@media(max-height:560px)]:gap-[4px]"
      >
        {all.map((item) => (
          <RailLink
            key={item.id}
            item={item}
            hasGroup={Boolean(groupOf(item))}
            onOpenGroup={() => setOpenSlot((value) => (value === item.id ? null : item.id))}
          />
        ))}
      </nav>
      <div className="flex shrink-0 flex-col items-center gap-[8px] pt-[8px]">
        <LanguageMenu />
        <ThemeMenu />
        <span
          data-host-status={hostStatus.state}
          className={cn(
            'size-[9px] rounded-full',
            hostStatus.state === 'healthy'
              ? 'bg-positive'
              : hostStatus.state === 'degraded'
                ? 'bg-warning'
                : 'shadow-[inset_0_0_0_1.5px_var(--idle)]',
          )}
          title={hostLine}
          aria-label={hostLine}
        />
      </div>
      {openSlotItem && openGroup ? (
        <SlotGroupPanel slot={openSlotItem} group={openGroup} onClose={() => setOpenSlot(null)} />
      ) : null}
    </aside>
  );
}

function MobileSheetLink({ link, onClose }: { link: SlotGroupLink; onClose: () => void }) {
  const m = useMessage();
  return (
    <NavLink
      to={link.to}
      end={link.end}
      onClick={onClose}
      className={({ isActive }) =>
        cn(
          'flex h-[40px] w-[calc(50%-2px)] min-w-0 items-center gap-[6px] rounded-sm px-[10px] text-[14px] leading-[20px] active:scale-[0.98]',
          FOCUS_RING,
          isActive ? 'bg-nav-current font-medium text-accent-text' : 'text-text',
        )
      }
    >
      <span className="min-w-0 truncate">{link.text ?? m(link.label)}</span>
      {link.to === '/development/approvals' && <ApprovalCount inline />}
    </NavLink>
  );
}

interface MoreSection {
  id: string;
  title: string | null;
  links: readonly SlotGroupLink[];
}

function useMoreSections(): MoreSection[] {
  const m = useMessage();
  const { all } = useRailItems();
  const sections: MoreSection[] = [];
  all.forEach((item, index) => {
    const title = itemLabel(item, m);
    if ('contribution' in item) {
      if (item.group) sections.push({ id: item.id, title, links: item.group.links });
      else if (index >= MOBILE_PRIMARY_COUNT) {
        sections.push({
          id: item.id,
          title: null,
          links: [{ to: item.to, label: message('shell.nav.overview', {}), text: title, end: item.end }],
        });
      }
    } else if (item.id === 'development') {
      sections.push({
        id: item.id,
        title: m({ key: 'shell.more.development', params: {} }),
        links: [
          { to: '/development/approvals', label: message('development.approval.title', {}) },
          { to: '/development', label: message('shell.nav.workItems', {}), end: true },
        ],
      });
    } else if (item.id === 'widgets') {
      sections.push({ id: item.id, title: null, links: [item] });
    } else if (item.id === 'ops' || item.id === 'other') {
      sections.push({ id: item.id, title, links: SLOT_GROUPS[item.id]?.links ?? [] });
    }
  });
  return sections;
}

function MobileAllPages({ onClose, hostStatus }: { onClose: () => void; hostStatus: AppHostStatus }) {
  const m = useMessage();
  const { modules } = useModules();
  const sections = useMoreSections();
  const cardClass = 'flex flex-wrap gap-[4px] rounded-md border border-border bg-surface p-[4px]';
  const rowClass = 'flex min-h-[44px] items-center gap-[12px] px-[12px] text-[14px] leading-[20px] text-text';
  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-canvas px-[16px] pb-[94px] pt-[20px] md:hidden"
      data-mobile-menu
    >
      <div className="mx-auto flex max-w-[512px] flex-col gap-[8px]">
        <header className="flex items-center pb-[8px]">
          <h2 className="grow text-[17px] font-semibold leading-[24px] text-text">
            {m({ key: 'shell.morePages', params: {} })}
          </h2>
          <button
            type="button"
            aria-label={m({ key: 'shell.closeMorePages', params: {} })}
            onClick={onClose}
            className={cn(
              'grid size-[32px] shrink-0 place-items-center rounded-sm text-text-secondary active:scale-95',
              FOCUS_RING,
            )}
          >
            <X size={16} aria-hidden />
          </button>
        </header>
        <h3 className="px-[4px] text-[12px] leading-[16px] text-text-muted">
          {m({ key: 'shell.more.preferences', params: {} })}
        </h3>
        <div className="flex flex-col rounded-md border border-border bg-surface">
          <div className={cn(rowClass, 'border-b border-tag')}>
            <span className="grow">{m({ key: 'shell.runtimeStatus', params: {} })}</span>
            <StatusDot
              data-host-status={hostStatus.state}
              tone={hostStatus.state === 'healthy' ? 'positive' : hostStatus.state === 'degraded' ? 'warning' : 'idle'}
              className="text-[13px] leading-[18px]"
            >
              {m(hostStatus.label)}
            </StatusDot>
          </div>
          <div className={cn(rowClass, 'border-b border-tag')}>
            <span className="grow">{m({ key: 'shell.languageLabel', params: {} })}</span>
            <LanguageSelect variant="row" />
          </div>
          <div className={cn(rowClass, 'min-h-[48px] pr-[8px]')}>
            <span className="grow">{m({ key: 'shell.themeLabel', params: {} })}</span>
            <ThemeSegment />
          </div>
        </div>
        <nav aria-label={m({ key: 'shell.mobileMorePages', params: {} })} className="flex flex-col gap-[8px]">
          {sections.map((section) => (
            <section
              key={section.id}
              data-more-section={section.id}
              aria-label={section.title ?? undefined}
              className="flex flex-col gap-[8px]"
            >
              {section.title ? (
                <h3 className="px-[4px] pt-[12px] text-[12px] leading-[16px] text-text-muted">{section.title}</h3>
              ) : (
                <div className="h-[12px]" aria-hidden />
              )}
              <div className={cardClass}>
                {section.links.map((link) => (
                  <MobileSheetLink key={link.to} link={link} onClose={onClose} />
                ))}
              </div>
            </section>
          ))}
        </nav>
        <PanelSlot slot="more.section" modules={modules} props={{}} className="pt-[12px]" />
      </div>
    </div>
  );
}

function MobileSlotGroup({ slot, group, onClose }: { slot: AnyRailItem; group: SlotGroup; onClose: () => void }) {
  const m = useMessage();
  const title = itemLabel(slot, m);
  return (
    <>
      <button
        type="button"
        aria-label={m({ key: 'shell.closeSlotGroup', params: {} })}
        onClick={onClose}
        className="fixed inset-x-0 top-0 bottom-[70px] z-[55] cursor-default bg-scrim md:hidden"
      />
      <div
        id={`mobile-slot-group-${slot.id}`}
        data-mobile-slot-group={slot.id}
        className="fixed inset-x-[12px] bottom-[82px] z-[56] mx-auto flex max-h-[min(60dvh,420px)] max-w-[480px] flex-col gap-[8px] rounded-lg border border-border bg-surface p-[12px] shadow-menu md:hidden"
      >
        <h2 className="px-[10px] text-[12px] leading-[16px] text-text-muted">{title}</h2>
        <nav aria-label={title} className="flex min-h-0 flex-col overflow-y-auto">
          {group.links.map((link) => (
            <NavLink
              key={link.to}
              to={link.to}
              end={link.end}
              onClick={onClose}
              className={({ isActive }) =>
                cn(
                  'flex h-[40px] shrink-0 items-center rounded-sm px-[10px] text-[13px] leading-[18px] active:scale-[0.98]',
                  isActive ? 'bg-nav-current font-medium text-accent-text' : 'text-text-secondary',
                )
              }
            >
              {link.text ?? m(link.label)}
            </NavLink>
          ))}
        </nav>
      </div>
    </>
  );
}

const MOBILE_CELL = 'flex min-w-0 flex-col items-center gap-[2px] text-[11px] leading-[14px] active:scale-95';
const MOBILE_PILL = 'relative grid h-[26px] w-[40px] place-items-center rounded-full';

export function MobileNav({
  hostStatus = { state: 'unknown', label: message('shell.host.unknown', {}) },
}: {
  hostStatus?: AppHostStatus;
}) {
  const [open, setOpen] = useState(false);
  const [openSlot, setOpenSlot] = useState<string | null>(null);
  const location = useLocation();
  const m = useMessage();
  const { primary } = useRailItems();
  const pending = usePendingCount();
  const moreActive = open || !primary.some((item) => itemIsActive(item, location.pathname));

  useEffect(() => {
    setOpenSlot((current) => {
      if (!current) return current;
      const slot = primary.find((item) => item.id === current);
      return slot && itemIsActive(slot, location.pathname) ? current : null;
    });
  }, [location.pathname, primary]);

  useEffect(() => {
    if (!openSlot) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenSlot(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [openSlot]);

  const openSlotItem = primary.find((item) => item.id === openSlot) ?? null;
  const openGroup = openSlotItem ? groupOf(openSlotItem) : undefined;
  return (
    <>
      {open ? <MobileAllPages onClose={() => setOpen(false)} hostStatus={hostStatus} /> : null}
      {openSlotItem && openGroup ? (
        <MobileSlotGroup slot={openSlotItem} group={openGroup} onClose={() => setOpenSlot(null)} />
      ) : null}
      <nav
        aria-label={m({ key: 'shell.mobilePrimaryViews', params: {} })}
        className="fixed inset-x-0 bottom-0 z-[60] grid h-[70px] grid-cols-6 items-start bg-surface shadow-rule-top pb-[env(safe-area-inset-bottom)] pt-[8px] md:hidden"
      >
        {primary.map((item) => {
          const active = !open && itemIsActive(item, location.pathname);
          const hasGroup = Boolean(groupOf(item));
          const label = itemLabel(item, m);
          return (
            <NavLink
              key={item.id}
              to={item.to}
              end={item.end}
              aria-label={label}
              aria-expanded={hasGroup ? openSlot === item.id : undefined}
              aria-controls={hasGroup && openSlot === item.id ? `mobile-slot-group-${item.id}` : undefined}
              onClick={() => {
                setOpen(false);
                setOpenSlot((value) => (hasGroup && value !== item.id ? item.id : null));
              }}
              className={cn(MOBILE_CELL, active ? 'font-semibold text-accent-text' : 'text-text-muted')}
            >
              <span className={cn(MOBILE_PILL, active && 'bg-nav-current')}>
                <RailIconView item={item} size={17} />
              </span>
              <span className="w-full truncate text-center">{label}</span>
            </NavLink>
          );
        })}
        <button
          type="button"
          aria-label={m({ key: 'shell.openMorePages', params: {} })}
          aria-expanded={open}
          onClick={() => {
            setOpenSlot(null);
            setOpen((value) => !value);
          }}
          className={cn(MOBILE_CELL, moreActive ? 'font-semibold text-accent-text' : 'text-text-muted')}
        >
          <span className={cn(MOBILE_PILL, moreActive && 'bg-nav-current')}>
            <Ellipsis size={17} aria-hidden />
            {pending ? (
              <span
                data-more-dot
                aria-hidden
                className="absolute right-[2px] top-[-2px] size-[8px] rounded-full bg-accent-text shadow-[0_0_0_2px_var(--bg-surface)]"
              />
            ) : null}
          </span>
          <span className="w-full truncate text-center">{m({ key: 'shell.morePages', params: {} })}</span>
        </button>
      </nav>
    </>
  );
}
