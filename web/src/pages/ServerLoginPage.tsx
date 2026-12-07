import { Link } from 'react-router-dom';
import { Fragment, useEffect, useRef, useState } from 'react';
import { usePolling } from '../hooks/usePolling';
import {
  AtSign,
  Clock,
  CodeXml,
  ExternalLink,
  Globe,
  KeyRound,
  Monitor,
  Square,
  KeySquare,
  SquareTerminal,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { PageScaffold, PageHeader } from '../components/ui/PageScaffold';
import { useMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';
import { apiFetch } from '../lib/apiFetch';
import { buttonClass } from '../components/ui/Button';
import { TAB_SELECTED } from '../components/ui/TabCount';
import { Notice } from '../components/ui/Notice';
import { StatusDot } from '../components/ui/StatusDot';
import { cn } from '../lib/cn';

interface Session {
  id: string;
  purpose: 'x' | 'claude' | 'terminal' | 'claude-code' | 'claude-code-token' | 'browser' | 'claude-desktop';
  expiresAt: string | null;
  canExtend?: boolean;
  account?: string;
  viewerUrl: string;
}
const TOOL = buttonClass({
  variant: 'ghost',
  className: 'shrink-0 gap-[8px] border-transparent px-[10px] text-[14px] leading-[20px] md:px-[12px]',
});
const TAB = cn(TOOL, 'hover:bg-transparent active:bg-transparent enabled:hover:text-text');
const SELECTED = cn(TAB_SELECTED, 'rounded-none');
const END = buttonClass({ variant: 'secondary', className: 'shrink-0 gap-[8px] px-[10px] md:px-[14px]' });
const LABEL = 'hidden md:inline';
const ICON = { size: 15, 'aria-hidden': true } as const;

const TOOLS: ReadonlyArray<{
  purpose: Session['purpose'];
  label:
    | 'serverLogin.browser'
    | 'serverLogin.terminal'
    | 'serverLogin.x'
    | 'serverLogin.claude'
    | 'serverLogin.claudeCode'
    | 'serverLogin.claudeCodeToken';
  Icon: LucideIcon;
  temporary: boolean;
}> = [
  { purpose: 'browser', label: 'serverLogin.browser', Icon: Globe, temporary: false },
  { purpose: 'terminal', label: 'serverLogin.terminal', Icon: SquareTerminal, temporary: false },
  { purpose: 'x', label: 'serverLogin.x', Icon: AtSign, temporary: true },
  { purpose: 'claude', label: 'serverLogin.claude', Icon: KeyRound, temporary: true },
  { purpose: 'claude-code', label: 'serverLogin.claudeCode', Icon: CodeXml, temporary: true },
  { purpose: 'claude-code-token', label: 'serverLogin.claudeCodeToken', Icon: KeySquare, temporary: true },
];

async function isPublicOnlyError(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  try {
    return ((await response.clone().json()) as { error?: unknown }).error === 'login_public_required';
  } catch {
    return false;
  }
}

export default function ServerLoginPage() {
  const m = useMessage();
  const [session, setSession] = useState<Session | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [publicOnly, setPublicOnly] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [terminalVisit, setTerminalVisit] = useState(0);
  const [loadedFrame, setLoadedFrame] = useState<string | null>(null);
  const [viewerConnection, setViewerConnection] = useState<{
    key: string;
    state: 'connected' | 'connecting' | 'disconnected';
  } | null>(null);
  const [terminalConnection, setTerminalConnection] = useState<{
    key: string;
    state: 'connecting' | 'connected' | 'reconnecting' | 'stopped';
  } | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [skippedSave, setSkippedSave] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLButtonElement>(null);
  const refocusEnd = useRef(false);
  const loadRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await apiFetch('/api/server-login', { signal: controller.signal });
        if (!response.ok) {
          if (await isPublicOnlyError(response)) {
            if (!controller.signal.aborted) setPublicOnly(true);
            return;
          }
          throw new Error('status');
        }
        const body = (await response.json()) as { session: Session | null; sessions?: Session[] };
        if (!controller.signal.aborted) {
          const next = (body.sessions ?? (body.session ? [body.session] : [])).filter(
            (s) => s.purpose !== 'claude-desktop',
          );
          setSessions(next);
          setSession(
            (current) =>
              next.find((s) => s.id === current?.id) ??
              (current?.purpose === 'terminal'
                ? (next.find((s) => s.purpose === 'terminal') ?? current)
                : body.session?.purpose === 'claude-desktop'
                  ? null
                  : body.session),
          );
          setLoaded(true);
          setNow(Date.now());
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    };
    loadRef.current = load;
    void load();
    return () => {
      controller.abort();
      loadRef.current = null;
    };
  }, [busy]);
  usePolling(() => void loadRef.current?.(), 5000, { enabled: !busy && !publicOnly });

  const act = async (action: string) => {
    setBusy(true);
    setFailed(false);
    setSaved(false);
    setConfirming(null);
    try {
      const response = await apiFetch(`/api/server-login/${action}`, { method: 'POST' });
      if (!response.ok) {
        if (await isPublicOnlyError(response)) {
          setPublicOnly(true);
          return;
        }
        throw new Error('action');
      }
      const body = (await response.json()) as { session: Session | null; sessions?: Session[] };
      setSessions(body.sessions ?? (body.session ? [body.session] : []));
      setSession(body.session?.purpose === 'claude-desktop' ? null : body.session);
      if (action === 'start/terminal') setTerminalVisit((visit) => visit + 1);
      setSaved(action.startsWith('save-x/'));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const open = (purpose: Session['purpose']) => {
    setConfirming(null);
    const existing = sessions.find((s) => s.purpose === purpose);
    if (existing) {
      setSession(existing);
      if (purpose === 'terminal') setTerminalVisit((visit) => visit + 1);
    } else void act(`start/${purpose}`);
  };
  const temporary = sessions.find((s) => s.expiresAt !== null);
  const remaining = (s: Session) =>
    m(
      message('serverLogin.remaining', {
        minutes: Math.max(0, Math.ceil((Date.parse(s.expiresAt!) - now) / 60000)),
      }),
    );
  const persistent = session !== null && (session.purpose === 'browser' || session.purpose === 'terminal');
  const askingToEnd = session !== null && confirming === session.id;
  useEffect(() => {
    if (askingToEnd) {
      cancelRef.current?.focus();
      cancelRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    } else if (refocusEnd.current) endRef.current?.focus();
    refocusEnd.current = false;
  }, [askingToEnd]);
  const cancelEnd = () => {
    refocusEnd.current = true;
    setConfirming(null);
  };

  const status = failed
    ? null
    : busy
      ? m(message('serverLogin.busy', {}))
      : saved
        ? m(message('serverLogin.saved', {}))
        : !loaded
          ? m(message('serverLogin.loading', {}))
          : null;

  const frameKey = session ? (session.purpose === 'terminal' ? `terminal-${terminalVisit}` : session.viewerUrl) : null;
  useEffect(() => {
    if (!frameKey || loadedFrame !== frameKey || session?.purpose === 'terminal') return;
    const root = frameRef.current?.contentDocument?.documentElement;
    if (!root) return;
    const update = () => {
      const state = root.classList.contains('noVNC_connected')
        ? 'connected'
        : root.classList.contains('noVNC_connecting') || root.classList.contains('noVNC_reconnecting')
          ? 'connecting'
          : 'disconnected';
      setViewerConnection({ key: frameKey, state });
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, [frameKey, loadedFrame, session?.purpose]);
  useEffect(() => {
    if (!frameKey || session?.purpose !== 'terminal') return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; state?: unknown } | null;
      if (data?.type !== 'terminal-connection') return;
      if (
        data.state === 'connecting' ||
        data.state === 'connected' ||
        data.state === 'reconnecting' ||
        data.state === 'stopped'
      )
        setTerminalConnection({ key: frameKey, state: data.state });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameKey, session?.purpose]);
  const terminalState = terminalConnection?.key === frameKey ? terminalConnection?.state : 'connecting';
  const connected =
    session?.purpose === 'terminal'
      ? terminalState === 'connected'
      : viewerConnection?.key === frameKey && viewerConnection?.state === 'connected';
  const connection = !session
    ? m(message('serverLogin.notConnected', {}))
    : connected
      ? m(message('serverLogin.connected', {}))
      : session.purpose === 'terminal'
        ? terminalState === 'reconnecting'
          ? m(message('serverLogin.reconnecting', {}))
          : terminalState === 'stopped'
            ? m(message('serverLogin.notConnected', {}))
            : m(message('serverLogin.connecting', {}))
        : viewerConnection?.key === frameKey && viewerConnection?.state === 'disconnected'
          ? m(message('serverLogin.notConnected', {}))
          : m(message('serverLogin.connecting', {}));

  if (publicOnly) {
    return (
      <PageScaffold>
        <PageHeader title={m(message('serverLogin.title', {}))} />
        <div className="flex min-w-0 flex-col gap-[16px] px-[16px] pb-[32px] md:px-[32px]">
          <Notice tone="neutral">{m(message('serverLogin.publicOnly', {}))}</Notice>
        </div>
      </PageScaffold>
    );
  }

  return (
    <PageScaffold>
      <PageHeader title={m(message('serverLogin.title', {}))} />
      <div className="flex min-w-0 flex-col gap-[16px] px-[16px] pb-[32px] md:px-[32px]">
        <div data-server-login-row className="flex min-w-0 flex-nowrap items-center gap-[4px] overflow-x-auto">
          {TOOLS.map(({ purpose, label, Icon, temporary: isTemporary }, index) => {
            const text = m(message(label, {}));
            const own = sessions.find((s) => s.purpose === purpose && s.expiresAt !== null);
            const selected = session?.purpose === purpose;
            const badgeId = own && !selected ? `server-login-remaining-${purpose}` : undefined;
            return (
              <Fragment key={purpose}>
                {index === 2 && (
                  <>
                    <Link
                      to="/server-login/claude-desktop"
                      state={{ startDesktop: true }}
                      className={TOOL}
                      aria-label={m(message('serverLogin.desktop', {}))}
                      title={m(message('serverLogin.desktop', {}))}
                    >
                      <Monitor {...ICON} />
                      <span className={LABEL}>{m(message('serverLogin.desktop', {}))}</span>
                    </Link>
                    <div aria-hidden className="mx-[8px] h-[20px] w-px shrink-0 bg-border-strong" />
                  </>
                )}
                <button
                  className={cn(TAB, selected && SELECTED)}
                  disabled={!loaded || busy || (isTemporary && !!temporary && temporary.purpose !== purpose)}
                  aria-pressed={selected}
                  aria-label={text}
                  aria-describedby={badgeId}
                  title={isTemporary ? `${text}\n${m(message('serverLogin.lifetime', {}))}` : text}
                  onClick={() => open(purpose)}
                >
                  <Icon {...ICON} />
                  <span className={LABEL}>{text}</span>
                  {badgeId && own ? (
                    <span id={badgeId} className="font-mono text-[12px] leading-[16px] text-text-muted">
                      {remaining(own)}
                    </span>
                  ) : null}
                </button>
              </Fragment>
            );
          })}
          <div className="ml-auto flex shrink-0 items-center gap-[8px] pl-[12px]">
            <span
              role="status"
              aria-live="polite"
              className="whitespace-nowrap text-[13px] text-text-muted empty:hidden"
            >
              {status}
            </span>
            {session ? (
              <>
                <a
                  className="inline-flex shrink-0 items-center gap-[6px] whitespace-nowrap px-[8px] py-[6px] text-[14px] leading-[20px] text-link"
                  href={session.viewerUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={m(message('serverLogin.open', {}))}
                  title={m(message('serverLogin.open', {}))}
                >
                  <ExternalLink size={14} aria-hidden />
                  <span className={LABEL}>{m(message('serverLogin.open', {}))}</span>
                </a>
                {(() => {
                  const endLabel = m(
                    message(
                      session.purpose === 'browser'
                        ? 'serverLogin.endBrowser'
                        : session.purpose === 'terminal'
                          ? 'serverLogin.endTerminal'
                          : 'serverLogin.close',
                      {},
                    ),
                  );
                  return (
                    <button
                      ref={endRef}
                      className={END}
                      disabled={busy}
                      aria-label={endLabel}
                      title={endLabel}
                      onClick={() => (persistent ? setConfirming(session.id) : void act(`stop/${session.id}`))}
                    >
                      {persistent ? (
                        <Square size={13} className="text-danger-text" aria-hidden />
                      ) : (
                        <X size={14} aria-hidden />
                      )}
                      <span className={LABEL}>{endLabel}</span>
                    </button>
                  );
                })()}
              </>
            ) : null}
          </div>
        </div>
        {failed && <Notice tone="error">{m(message('serverLogin.failed', {}))}</Notice>}
        {session && askingToEnd && (
          <Notice tone="warn">
            <div className="flex flex-col gap-[8px]">
              <p id="server-login-end-hint">
                {m(
                  message(
                    session.purpose === 'browser' ? 'serverLogin.endBrowserConfirm' : 'serverLogin.endTerminalConfirm',
                    {},
                  ),
                )}
              </p>
              <div className="flex items-center gap-[8px]">
                <button
                  className={buttonClass({ variant: 'danger-confirm' })}
                  disabled={busy}
                  aria-describedby="server-login-end-hint"
                  onKeyDown={(event) => event.key === 'Escape' && cancelEnd()}
                  onClick={() => void act(`stop/${session.id}`)}
                >
                  {m(message('serverLogin.confirmEnd', {}))}
                </button>
                <button
                  ref={cancelRef}
                  className={buttonClass({ variant: 'secondary' })}
                  disabled={busy}
                  aria-describedby="server-login-end-hint"
                  onKeyDown={(event) => event.key === 'Escape' && cancelEnd()}
                  onClick={cancelEnd}
                >
                  {m(message('serverLogin.cancel', {}))}
                </button>
              </div>
            </div>
          </Notice>
        )}
        {session?.purpose === 'x' && skippedSave !== session.id && (
          <Notice
            tone="info"
            action={
              <div className="flex items-center gap-[8px]">
                <button className={buttonClass({ size: 'sm' })} onClick={() => setSkippedSave(session.id)}>
                  {m(message('serverLogin.skipSave', {}))}
                </button>
                <button
                  className={buttonClass({ variant: 'primary', size: 'sm' })}
                  disabled={busy}
                  aria-label={m(message('serverLogin.save', {}))}
                  title={m(message('serverLogin.save', {}))}
                  onClick={() => void act(`save-x/${session.id}`)}
                >
                  {m(message('serverLogin.save', {}))}
                </button>
              </div>
            }
          >
            {session.account
              ? m(message('serverLogin.savePromptAccount', { account: session.account }))
              : m(message('serverLogin.savePrompt', {}))}
          </Notice>
        )}
        <div className="h-[70vh] min-h-[400px] w-full overflow-hidden rounded-md border border-border bg-sidebar">
          {!session ? (
            <div className="flex h-full flex-col items-center justify-center gap-[8px] px-[24px] text-center">
              <h2 className="text-[15px] font-semibold text-text">{m(message('serverLogin.empty', {}))}</h2>
              <p className="max-w-[480px] text-[13px] leading-[20px] text-text-secondary">
                {m(message('serverLogin.help', {}))}
              </p>
            </div>
          ) : (
            <iframe
              ref={frameRef}
              key={frameKey!}
              className={`size-full border-0 ${session.purpose === 'terminal' ? 'bg-[#101214]' : 'bg-transparent'}`}
              title={m(message('serverLogin.viewer', {}))}
              src={session.viewerUrl}
              allow="clipboard-read; clipboard-write; fullscreen"
              onLoad={() => setLoadedFrame(frameKey)}
            />
          )}
        </div>
        <div className="flex items-center gap-[8px] px-[4px]">
          <StatusDot tone={session && connected ? 'positive' : 'idle'}>{connection}</StatusDot>
          {session?.expiresAt ? (
            <>
              <span className="ml-auto inline-flex items-center gap-[6px] text-[13px] font-medium leading-[18px] text-warning">
                <Clock size={14} aria-hidden />
                {remaining(session)}
              </span>
              {session.canExtend === false && (session.purpose === 'x' || session.purpose === 'claude') && (
                <span id="server-login-extend-limit" className="text-meta text-text-muted">
                  {m(message('serverLogin.extendLimit', {}))}
                </span>
              )}
              {(session.purpose === 'x' || session.purpose === 'claude') && (
                <button
                  className={buttonClass({ variant: 'secondary', size: 'sm' })}
                  disabled={busy || session.canExtend === false}
                  aria-describedby={session.canExtend === false ? 'server-login-extend-limit' : undefined}
                  onClick={() => void act(`extend/${session.id}`)}
                >
                  {m(message('serverLogin.extend', {}))}
                </button>
              )}
            </>
          ) : null}
        </div>
      </div>
    </PageScaffold>
  );
}
