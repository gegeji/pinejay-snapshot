import { useMessage } from '../i18n';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';

const STROKE = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 } as const;

const NAV_ICONS = {
  overview: <path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" {...STROKE} />,
  ops: (
    <>
      <rect x="4" y="4" width="16" height="6" rx="2" {...STROKE} />
      <rect x="4" y="14" width="16" height="6" rx="2" {...STROKE} />
    </>
  ),
  sessions: (
    <>
      <path d="M12 8V4H8" {...STROKE} />
      <rect x="4" y="8" width="16" height="12" rx="2" {...STROKE} />
      <path d="M2 14h2M20 14h2M15 13v2M9 13v2" {...STROKE} />
    </>
  ),
  chronicle: (
    <>
      <path d="M6 4h10l3 3v13H6z" {...STROKE} />
      <path d="M9 10h7M9 14h7" {...STROKE} />
    </>
  ),
  serverLogin: <path d="M10 17l5-5-5-5M15 12H3M14 4h5v16h-5" {...STROKE} />,
  more: (
    <>
      <circle cx="5" cy="12" r="1.6" fill="currentColor" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" />
      <circle cx="19" cy="12" r="1.6" fill="currentColor" />
    </>
  ),
} as const;

type NavIconId = keyof typeof NAV_ICONS;

const NAV_ITEMS: readonly { id: NavIconId; label: MessageRef }[] = [
  { id: 'overview', label: message('shell.nav.overview', {}) },
  { id: 'ops', label: message('shell.nav.ops', {}) },
  { id: 'sessions', label: message('shell.nav.groups', {}) },
  { id: 'chronicle', label: message('shell.nav.chronicle', {}) },
  { id: 'serverLogin', label: message('serverLogin.title', {}) },
  { id: 'more', label: message('shell.morePages', {}) },
];

function NavIcon({ id }: { id: NavIconId }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden className="shrink-0">
      {NAV_ICONS[id]}
    </svg>
  );
}

const BAR = 'shrink-0 bg-[var(--skeleton-bar)]';
const TITLE = 'shrink-0 bg-[var(--skeleton-title)]';
const BLOCK = 'shrink-0 bg-[var(--skeleton-block)]';

export function ContentSkeleton() {
  return (
    <div aria-hidden className="min-h-0 flex-1 overflow-hidden">
      <div className="flex flex-col md:hidden">
        <div className="flex flex-col gap-[10px] px-[16px] pb-[16px] pt-[28px]">
          <div className={`${BAR} h-[10px] w-[44px] rounded-xs`} />
          <div className={`${TITLE} h-[20px] w-[96px] rounded-xs`} />
        </div>
        <div className="flex flex-col gap-[14px] px-[16px] py-[8px]">
          <div className={`${BLOCK} h-[160px] rounded-lg`} />
          <div className={`${BAR} h-[12px] w-[220px] max-w-full rounded-xs`} />
          <div className={`${BAR} h-[12px] w-[280px] max-w-full rounded-xs`} />
          <div className={`${BAR} h-[12px] w-[180px] max-w-full rounded-xs`} />
          <div className={`${BLOCK} h-[88px] rounded-lg`} />
        </div>
      </div>
      <div className="hidden flex-col gap-[16px] px-[32px] py-[26px] md:flex">
        <div className={`${BAR} h-[10px] w-[40px] rounded-xs`} />
        <div className={`${TITLE} h-[22px] w-[120px] rounded-xs`} />
        <div className={`${BLOCK} h-[36px] rounded-md`} />
        <div className={`${BLOCK} h-[200px] rounded-lg`} />
        <div className={`${BAR} h-[12px] w-[420px] max-w-full rounded-xs`} />
        <div className={`${BAR} h-[12px] w-[560px] max-w-full rounded-xs`} />
      </div>
    </div>
  );
}

export function ShellSkeleton() {
  const m = useMessage();
  return (
    <div data-testid="shell-skeleton" className="flex h-dvh bg-canvas text-text-muted">
      <div
        aria-hidden
        className="hidden w-[64px] shrink-0 flex-col items-center gap-[14px] border-r border-border bg-surface pt-[18px] md:flex"
      >
        {NAV_ITEMS.slice(0, 5).map((item) => (
          <NavIcon key={item.id} id={item.id} />
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <ContentSkeleton />
        <div
          aria-hidden
          className="grid h-[70px] shrink-0 grid-cols-6 items-start border-t border-border bg-surface pt-[10px] md:hidden"
        >
          {NAV_ITEMS.map((item) => (
            <div key={item.id} className="flex min-w-0 flex-col items-center gap-[3px]">
              <NavIcon id={item.id} />
              <span className="w-full truncate text-center text-[11px] leading-[14px]">{m(item.label)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
