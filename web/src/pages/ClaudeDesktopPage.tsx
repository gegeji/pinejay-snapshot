import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ChevronLeft, ExternalLink, Maximize } from 'lucide-react';
import { PageScaffold } from '../components/ui/PageScaffold';
import { buttonClass } from '../components/ui/Button';
import { Notice } from '../components/ui/Notice';
import { StatusDot } from '../components/ui/StatusDot';
import { useMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';
import { apiFetch } from '../lib/apiFetch';
import { usePolling } from '../hooks/usePolling';

interface DesktopSession {
  id: string;
  purpose: string;
  viewerUrl: string;
}
interface Reply {
  session?: DesktopSession | null;
  sessions?: DesktopSession[];
}
async function request(action?: string): Promise<DesktopSession | null> {
  const response = await apiFetch(`/api/server-login${action ? `/${action}` : ''}`, action ? { method: 'POST' } : {});
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(error.error === 'login_public_required' ? error.error : 'login_failed');
  }
  const body = (await response.json()) as Reply;
  return (body.sessions ?? (body.session ? [body.session] : [])).find((s) => s.purpose === 'claude-desktop') ?? null;
}

export default function ClaudeDesktopPage() {
  const m = useMessage();
  const location = useLocation();
  const navigate = useNavigate();
  const startRequested = useRef(location.state?.startDesktop === true);
  const initial = useRef<Promise<DesktopSession | null> | null>(null);
  const [session, setSession] = useState<DesktopSession | null>(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [publicOnly, setPublicOnly] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [visit, setVisit] = useState(0);
  const [loadedFrame, setLoadedFrame] = useState<string | null>(null);
  const [connection, setConnection] = useState<{
    key: string;
    state: 'connected' | 'connecting' | 'disconnected';
  } | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const reading = useRef(false);
  const actionVersion = useRef(0);
  const fail = (error: unknown) => {
    if (error instanceof Error && error.message === 'login_public_required') setPublicOnly(true);
    else setFailed(true);
  };

  useEffect(() => {
    let mounted = true;
    if (!initial.current) {
      if (startRequested.current) navigate(location.pathname, { replace: true, state: null });
      initial.current = request(startRequested.current ? 'start/claude-desktop' : undefined);
    }
    void initial.current
      .then(
        (value) => {
          if (mounted) setSession(value);
        },
        (error) => {
          if (mounted) fail(error);
        },
      )
      .finally(() => {
        if (mounted) setBusy(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  usePolling(
    () => {
      if (pending.current || reading.current) return;
      reading.current = true;
      const version = actionVersion.current;
      void request()
        .then(
          (value) => {
            if (version === actionVersion.current) setSession(value);
          },
          (error) => {
            if (version === actionVersion.current) fail(error);
          },
        )
        .finally(() => {
          reading.current = false;
        });
    },
    5000,
    { enabled: !busy && !publicOnly },
  );

  const act = async (action: string) => {
    if (pending.current) return;
    pending.current = true;
    actionVersion.current++;
    setBusy(true);
    setFailed(false);
    setConfirming(false);
    try {
      setSession(await request(action));
      setVisit((value) => value + 1);
    } catch (error) {
      fail(error);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const frameKey = session ? `${session.id}:${visit}` : null;
  useEffect(() => {
    if (!frameKey || loadedFrame !== frameKey) return;
    const root = frame.current?.contentDocument?.documentElement;
    if (!root) return;
    const update = () =>
      setConnection({
        key: frameKey,
        state: root.classList.contains('noVNC_connected')
          ? 'connected'
          : root.classList.contains('noVNC_connecting') || root.classList.contains('noVNC_reconnecting')
            ? 'connecting'
            : 'disconnected',
      });
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, [frameKey, loadedFrame]);
  useEffect(() => {
    if (confirming) cancel.current?.focus();
  }, [confirming]);
  const cancelEnd = () => {
    setConfirming(false);
    end.current?.focus();
  };
  const connected = connection?.key === frameKey && connection?.state === 'connected';
  const disconnected = !!session && connection?.key === frameKey && connection?.state === 'disconnected';
  const status = busy
    ? 'serverLogin.desktopStarting'
    : failed
      ? 'serverLogin.notConnected'
      : !session
        ? 'serverLogin.desktopStopped'
        : connected
          ? 'serverLogin.connected'
          : disconnected
            ? 'serverLogin.notConnected'
            : 'serverLogin.connecting';

  return (
    <PageScaffold className="min-h-full gap-[16px] px-[16px] py-[20px] md:px-[32px] md:py-[24px]">
      <header className="flex flex-col gap-[16px]">
        <Link to="/server-login" className="inline-flex w-fit items-center text-[14px] leading-[20px] text-link">
          <ChevronLeft size={14} aria-hidden />
          {m(message('serverLogin.title', {}))}
        </Link>
        <h1 className="text-h1 text-text">{m(message('serverLogin.desktop', {}))}</h1>
      </header>
      {publicOnly ? (
        <Notice tone="neutral">{m(message('serverLogin.publicOnly', {}))}</Notice>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-[12px]">
            <div role="status" aria-live="polite">
              <StatusDot
                tone={connected ? 'positive' : 'idle'}
                className="gap-[6px] text-[14px] leading-[20px] text-text-muted"
              >
                {m(message(status, {}))}
              </StatusDot>
            </div>
            <div className="flex-1" />
            <button
              className="inline-flex items-center gap-[4px] text-[14px] leading-[20px] text-accent-text disabled:opacity-50"
              disabled={!session}
              onClick={() => void viewport.current?.requestFullscreen?.().catch(() => setFailed(true))}
            >
              <Maximize size={14} aria-hidden className="hidden md:block" />
              {m(message('serverLogin.fullscreen', {}))}
            </button>
            {session && (
              <a
                href={session.viewerUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-[4px] text-[14px] leading-[20px] text-link"
                aria-label={m(message('serverLogin.open', {}))}
                title={m(message('serverLogin.open', {}))}
              >
                <ExternalLink size={14} aria-hidden />
                <span className="hidden md:inline">{m(message('serverLogin.open', {}))}</span>
              </a>
            )}
            <button
              ref={end}
              className={buttonClass({
                variant: 'secondary',
                className: 'h-[32px] px-[12px] text-[14px] font-normal leading-[20px]',
              })}
              disabled={!session || busy}
              onClick={() => setConfirming(true)}
            >
              {m(message('serverLogin.desktopEnd', {}))}
            </button>
          </div>
          {(failed || disconnected) && (
            <Notice
              tone="error"
              action={
                <button
                  className={buttonClass({ variant: 'secondary' })}
                  disabled={busy}
                  onClick={() => void act('start/claude-desktop')}
                >
                  {m(message('serverLogin.desktopRetry', {}))}
                </button>
              }
            >
              {m(message('serverLogin.desktopFailed', {}))}
            </Notice>
          )}
          {confirming && session && (
            <Notice tone="warn">
              <p id="desktop-end-hint">{m(message('serverLogin.desktopEndConfirm', {}))}</p>
              <div
                className="mt-[12px] flex gap-[8px]"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') cancelEnd();
                }}
              >
                <button
                  className={buttonClass({ variant: 'danger-confirm' })}
                  aria-describedby="desktop-end-hint"
                  onClick={() => void act(`stop/${session.id}`)}
                >
                  {m(message('serverLogin.confirmEnd', {}))}
                </button>
                <button ref={cancel} className={buttonClass({ variant: 'secondary' })} onClick={cancelEnd}>
                  {m(message('serverLogin.cancel', {}))}
                </button>
              </div>
            </Notice>
          )}
          <div
            ref={viewport}
            className="relative min-h-[430px] flex-1 overflow-hidden rounded-[12px] border border-border bg-inset md:min-h-[650px]"
          >
            {session ? (
              <iframe
                ref={frame}
                key={frameKey}
                title={m(message('serverLogin.desktopViewer', {}))}
                src={session.viewerUrl}
                className="absolute inset-0 size-full border-0"
                allow="clipboard-read; clipboard-write; fullscreen"
                onLoad={() => setLoadedFrame(frameKey)}
              />
            ) : failed ? null : (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-[12px] px-[16px]">
                <p className="text-[14px] text-text-secondary">
                  {m(message(busy ? 'serverLogin.desktopStarting' : 'serverLogin.desktopStopped', {}))}
                </p>
                {!busy && (
                  <button
                    className={buttonClass({ variant: 'secondary' })}
                    onClick={() => void act('start/claude-desktop')}
                  >
                    {m(message('serverLogin.desktopReopen', {}))}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </PageScaffold>
  );
}
