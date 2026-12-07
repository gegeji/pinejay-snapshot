import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useNavigationHistory } from '../lib/navigationHistory';
import { useTheme } from 'next-themes';
import { useKeyboardMap } from '../hooks/useKeyboardMap';
import { useSnapshotV2 } from '../hooks/useSnapshotV2';
import { useDocumentVisible } from '../hooks/useDocumentVisible';
import { CriticalAnnouncer } from './runtime-board/CriticalAnnouncer';
import { KbdCheatSheet } from './runtime-board/KbdCheatSheet';
import { SnapshotEmbed } from './SnapshotEmbed';
import { ContentSkeleton } from './ShellSkeleton';
import { AppSidebar, MobileNav, type AppHostStatus } from './AppSidebar';
import { ModulesProvider } from '../panel/ModulesProvider';
import { useMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';

const VIEW_LABELS = {
  overview: message('shell.nav.overview', {}),
  issues: message('shell.nav.problems', {}),
  sessions: message('shell.nav.groups', {}),
  courses: message('shell.nav.courses', {}),
} as const;

function lensFromPath(pathname: string): 'overview' | 'issues' | 'sessions' | 'courses' | null {
  if (pathname === '/') return 'overview';
  if (pathname.startsWith('/problems') || pathname.startsWith('/issues')) return 'issues';
  if (pathname.startsWith('/agents') || pathname.startsWith('/sessions')) return 'sessions';
  if (pathname.startsWith('/courses')) return 'courses';
  return null;
}

const SNAPSHOT_STALE_SECONDS = 15;

function ageSeconds(generatedAt: string | undefined): number | null {
  if (!generatedAt) return null;
  const parsed = Date.parse(generatedAt);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.floor((Date.now() - parsed) / 1000));
}

export function agentCount(
  sessions: ReadonlyArray<{ agentGroupId: string; healthStatus?: string }> | undefined,
  states: readonly string[],
): number {
  return new Set((sessions ?? []).filter((s) => states.includes(s.healthStatus ?? '')).map((s) => s.agentGroupId)).size;
}

const THEME_CYCLE = ['light', 'dark', 'system'] as const;

export function deriveAppHostStatus({
  hasSnapshot,
  hasReadError,
  attentionCount,
  runningCount,
  ageSeconds: snapshotAgeSeconds,
  usageReadError = null,
}: {
  hasSnapshot: boolean;
  hasReadError: boolean;
  attentionCount: number;
  runningCount: number;
  ageSeconds: number | null;
  usageReadError?: string | null;
}): AppHostStatus {
  if (
    !hasSnapshot ||
    hasReadError ||
    usageReadError ||
    snapshotAgeSeconds === null ||
    snapshotAgeSeconds > SNAPSHOT_STALE_SECONDS
  ) {
    return { state: 'unknown', label: message('shell.host.unknown', {}) };
  }
  if (attentionCount > 0) {
    return { state: 'degraded', label: message('shell.host.attention', { n: attentionCount }) };
  }
  return { state: 'healthy', label: message('shell.host.healthy', { n: runningCount }) };
}

export default function AppLayout() {
  const m = useMessage();
  useNavigationHistory();
  const snap = useSnapshotV2();
  const navigate = useNavigate();
  const location = useLocation();
  const { theme, setTheme } = useTheme();
  const [cheatSheetOpen, setCheatSheetOpen] = useState(false);

  const view = lensFromPath(location.pathname);
  const immersive = /^\/courses\/[^/]+/.test(location.pathname);
  const viewLabel = view
    ? VIEW_LABELS[view]
    : location.pathname.startsWith('/usage')
      ? message('shell.nav.usage', {})
      : location.pathname.startsWith('/access-requests')
        ? message('shell.nav.accessRequests', {})
        : null;

  useEffect(() => {
    if (!view) return;
    document.body.setAttribute('data-view', view);
    return () => {
      document.body.removeAttribute('data-view');
    };
  }, [view]);

  const [, setStaleTick] = useState(0);
  const generatedAtRef = useRef<string | undefined>(undefined);
  generatedAtRef.current = snap.data?.generatedAt;
  const visible = useDocumentVisible();
  useEffect(() => {
    if (!visible) return;
    const isStale = () => {
      const age = ageSeconds(generatedAtRef.current);
      return age !== null && age > SNAPSHOT_STALE_SECONDS;
    };
    let last = isStale();
    setStaleTick((n) => n + 1);
    const id = window.setInterval(() => {
      const now = isStale();
      if (now !== last) {
        last = now;
        setStaleTick((n) => n + 1);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [visible]);

  const refresh = useCallback(() => {
    void snap.refresh();
  }, [snap]);

  const cycleTheme = useCallback(() => {
    const current = (theme as (typeof THEME_CYCLE)[number] | undefined) ?? 'system';
    const idx = THEME_CYCLE.indexOf(current);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    setTheme(next);
  }, [theme, setTheme]);

  const toggleCheatSheet = useCallback(() => setCheatSheetOpen((v) => !v), []);

  const closeCheatSheet = useCallback(() => {
    setCheatSheetOpen(false);
  }, []);

  useKeyboardMap({
    navigateTo: navigate,
    refresh,
    cycleTheme,
    toggleCheatSheet,
    onEscape: closeCheatSheet,
  });

  const generatedAt = snap.data?.generatedAt;
  const ageS = ageSeconds(generatedAt);
  const hostStatus = deriveAppHostStatus({
    hasSnapshot: Boolean(snap.data),
    hasReadError: Boolean(snap.error) || (snap.data?.readErrors.length ?? 0) > 0,
    attentionCount: agentCount(snap.data?.entities?.sessions, ['stuck', 'error']),
    runningCount: agentCount(snap.data?.entities?.sessions, ['running']),
    ageSeconds: ageS,
    usageReadError: snap.data?.usage.readError ?? null,
  });

  return (
    <ModulesProvider>
      <div className="flex h-screen bg-canvas">
        <CriticalAnnouncer />
        {immersive ? null : <AppSidebar hostStatus={hostStatus} />}
        <div
          className={
            immersive
              ? 'flex min-w-0 flex-1 flex-col'
              : 'flex min-w-0 flex-1 flex-col max-md:pb-[calc(70px+env(safe-area-inset-bottom))]'
          }
        >
          {snap.error && !snap.data ? (
            <div className="bg-danger/10 px-4 py-2 text-caption text-danger-text">
              {/HTTP 403/.test(snap.error.message)
                ? m({ key: 'shell.snapshot.accessDenied', params: {} })
                : m({ key: 'shell.snapshot.unavailable', params: {} })}
            </div>
          ) : null}
          <main
            role="main"
            aria-label={
              viewLabel
                ? m({ key: 'shell.main.view', params: { view: m(viewLabel) } })
                : m({ key: 'shell.main.overview', params: {} })
            }
            data-view={view ?? undefined}
            className={
              immersive ? 'min-h-0 flex-1 overflow-hidden bg-canvas' : 'min-h-0 flex-1 overflow-y-auto bg-canvas'
            }
          >
            <Suspense fallback={<ContentSkeleton />}>
              <Outlet context={snap} />
            </Suspense>
          </main>
        </div>
        {immersive ? null : <MobileNav hostStatus={hostStatus} />}
        <KbdCheatSheet open={cheatSheetOpen} onClose={closeCheatSheet} />
        <SnapshotEmbed snapshot={snap.data} />
      </div>
    </ModulesProvider>
  );
}
