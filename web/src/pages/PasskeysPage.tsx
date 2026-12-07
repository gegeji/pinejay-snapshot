import { InlineAction } from '../components/ui/InlineAction';
import { useCallback, useEffect, useState } from 'react';

import { PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { Checkbox } from '../components/ui/Choice';
import { Notice } from '../components/ui/Notice';
import { Panel } from '../components/ui/Panel';
import { Pill } from '../components/ui/Pill';
import { TextField } from '../components/ui/TextField';
import { QrCode, ReauthPanel } from '../components/AuthFallbackPanels';
import { PublicAccessCard } from '../components/PublicAccessCard';
import {
  confirmTotpSetup,
  readFallbackStatus,
  regenerateRecoveryCodes,
  startTotpSetup,
  type FallbackStatus,
  type RecentAuthFetch,
  type TotpSetup,
} from '../lib/auth-fallbacks';
import { useMessage } from '../i18n';
import { cn } from '../lib/cn';
import { parseRuntimeTimestamp } from '../lib/format';
import {
  fetchWithRecentAuth,
  loginWithPasskey,
  rememberedPasskey,
  syncAcceptedPasskeys,
  passkeyFetch,
  readPasskeyResponse,
  isRecord,
  isWriteConfirmation,
  passkeyPresentation,
  type PasskeyPresentation,
  type PasskeyOperation,
} from '../lib/passkeys';
import { useSessionContext } from '../lib/session-context';
import { message } from '../../../src/shared/i18n/messages';
import { buttonClass } from '../components/ui/Button';

class PasskeyCancelled extends Error {
  constructor() {
    super('reauth_cancelled');
    this.name = 'PasskeyCancelled';
  }
}

interface PasskeySummary {
  credentialId: string;
  deviceLabel: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface EnrollmentLink {
  url: string;
  expiresAt: number;
}

const PLAIN_BUTTON = buttonClass({ variant: 'secondary' });
const ACCENT_BUTTON = buttonClass({ variant: 'primary', className: 'shrink-0' });
const GRID_COLUMNS = 'md:grid-cols-[minmax(0,1fr)_170px_170px_300px] md:gap-[16px]';
const GRID = cn('grid items-center px-[12px]', GRID_COLUMNS);

export default function PasskeysPage() {
  const m = useMessage();
  const session = useSessionContext();
  const [devices, setDevices] = useState<PasskeySummary[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<PasskeyPresentation | null>(null);
  const [writeConfirmed, setWriteConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);
  const [removing, setRemoving] = useState<PasskeySummary | null>(null);
  const [link, setLink] = useState<EnrollmentLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [remembered, setRemembered] = useState(() => rememberedPasskey());
  const [reauth, setReauth] = useState<{
    resolve: () => void;
    reject: (err: unknown) => void;
    operation?: PasskeyOperation;
  } | null>(null);
  const [codesSaved, setCodesSaved] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [fallbacks, setFallbacks] = useState<FallbackStatus | null>(null);
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [confirmingRegenerate, setConfirmingRegenerate] = useState(false);
  const [freshCodes, setFreshCodes] = useState<string[] | null>(null);
  const publicEntry = session.provider !== 'local';
  const methods = session.methods ?? { passkey: true, totp: false, recovery: false };

  const requestReauth = useCallback(
    (operation?: PasskeyOperation) =>
      new Promise<void>((resolve, reject) => {
        setReauth({ resolve, reject, operation });
      }),
    [],
  );
  useEffect(() => {
    if (!link) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [link]);
  const secondsLeft = link ? Math.max(0, Math.ceil((link.expiresAt * 1000 - now) / 1000)) : 0;
  const finishReauth = (ok: boolean) => {
    const pending = reauth;
    setReauth(null);
    if (!pending) return;
    if (ok) {
      setRemembered(rememberedPasskey());
      void session.refresh();
      pending.resolve();
    } else pending.reject(new PasskeyCancelled());
  };
  const fetchRecent: RecentAuthFetch = (path, init, operation) =>
    fetchWithRecentAuth(path, init, requestReauth, operation);

  const load = useCallback(async () => {
    try {
      const res = await passkeyFetch('/api/auth/passkeys', 'list');
      const body = await readPasskeyResponse(
        res,
        'list',
        (value): value is { passkeys: PasskeySummary[] } =>
          isRecord(value) &&
          Array.isArray(value.passkeys) &&
          value.passkeys.every(
            (item: unknown) =>
              isRecord(item) &&
              typeof item.credentialId === 'string' &&
              typeof item.deviceLabel === 'string' &&
              typeof item.createdAt === 'string' &&
              (item.lastUsedAt === null || typeof item.lastUsedAt === 'string'),
          ),
      );
      setUnavailable(false);
      setDevices(body.passkeys);
      setError(null);
      setWriteConfirmed(false);
      return true;
    } catch (err) {
      const presentation = passkeyPresentation(err, 'list');
      const noListener = presentation.failure.code === 'passkey_management_unavailable';
      setUnavailable(noListener);
      setError(noListener ? null : presentation);
      return false;
    }
  }, []);

  const loadFallbacks = useCallback(async () => {
    try {
      setFallbacks(await readFallbackStatus());
    } catch (err) {
      const presentation = passkeyPresentation(err, 'fallbacks');
      if (presentation.failure.code !== 'passkey_management_unavailable') setError(presentation);
    }
  }, []);

  useEffect(() => {
    void load();
    void loadFallbacks();
  }, [load, loadFallbacks]);

  const mutate = async (path: string, init: RequestInit, operation: PasskeyOperation) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetchWithRecentAuth(path, init, requestReauth);
      await readPasskeyResponse(res, operation, isWriteConfirmation);
      if (!(await load())) setWriteConfirmed(true);
      return true;
    } catch (err) {
      if (!(err instanceof PasskeyCancelled)) setError(passkeyPresentation(err, operation));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const run = async (operation: PasskeyOperation, work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (!(err instanceof PasskeyCancelled)) setError(passkeyPresentation(err, operation));
    } finally {
      setBusy(false);
    }
  };

  const onMakeDefault = (credentialId: string) =>
    run('login', async () => {
      await loginWithPasskey({ credentialId });
      setRemembered(rememberedPasskey());
      await session.refresh();
    });

  const onBind = () =>
    run('totpSetup', async () => {
      setSetupCode('');
      setSetup(await startTotpSetup(fetchRecent));
    });

  const onConfirmBind = () =>
    run('totpSetup', async () => {
      if (!setup) return;
      const codes = await confirmTotpSetup(fetchRecent, setup.setupId, setupCode);
      setSetup(null);
      setSetupCode('');
      if (codes) setFreshCodes(codes);
      await loadFallbacks();
      await session.refresh();
    });

  const onRegenerate = () =>
    run('regenerate', async () => {
      setFreshCodes(await regenerateRecoveryCodes(fetchRecent));
      setConfirmingRegenerate(false);
      await loadFallbacks();
    });

  const onRename = async (id: string, deviceLabel: string) => {
    const ok = await mutate(
      `/api/auth/passkeys/${id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceLabel }),
      },
      'rename',
    );
    if (ok) setRenaming(null);
  };

  const onRemove = async (id: string) => {
    const ok = await mutate(`/api/auth/passkeys/${id}`, { method: 'DELETE' }, 'remove');
    if (ok) {
      setRemoving(null);
      void syncAcceptedPasskeys();
      await session.refresh();
    }
  };

  const onIssueLink = async () => {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const res = await fetchWithRecentAuth('/api/auth/passkeys/enroll-link', { method: 'POST' }, requestReauth);
      setLink(
        await readPasskeyResponse(
          res,
          'link',
          (value): value is EnrollmentLink =>
            isRecord(value) &&
            typeof value.url === 'string' &&
            typeof value.expiresAt === 'number' &&
            Number.isFinite(value.expiresAt),
        ),
      );
    } catch (err) {
      if (!(err instanceof PasskeyCancelled)) setError(passkeyPresentation(err, 'link'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PageScaffold>
      <PageHeader eyebrow={m(message('shell.nav.ops', {}))} title={m(message('passkeys.devices.title', {}))} />
      <div className="flex min-w-0 flex-col gap-[24px] px-[16px] pb-[40px] md:px-[32px]">
        {reauth && (
          <ReauthPanel
            methods={methods}
            operation={reauth.operation}
            onPasskey={async () => {
              await loginWithPasskey({ credentialId: rememberedPasskey() ?? undefined });
            }}
            onVerified={() => finishReauth(true)}
            onCancel={() => finishReauth(false)}
          />
        )}

        {(session.logoutFailure || session.error) && (
          <Notice
            tone="error"
            action={
              <button type="button" className={buttonClass({ size: 'sm' })} onClick={() => void session.refresh()}>
                {m(message('passkeys.retryRead', {}))}
              </button>
            }
          >
            {m((session.logoutFailure ?? session.error)!.message)}
          </Notice>
        )}
        {writeConfirmed && <Notice tone="info">{m(message('passkeys.writeConfirmed', {}))}</Notice>}
        {error && (
          <Notice
            tone="error"
            action={
              <button type="button" className={buttonClass({ size: 'sm' })} disabled={busy} onClick={() => void load()}>
                {m(message('passkeys.retryRead', {}))}
              </button>
            }
          >
            {m(error.failure.message)}
            {error.diagnostic && (
              <details>
                <summary>{m(message('passkeys.sdkDiagnostic', {}))}</summary>
                <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{error.diagnostic}</pre>
              </details>
            )}
          </Notice>
        )}

        {unavailable ? (
          <PublicAccessCard
            fallback={
              <Panel className="flex flex-col gap-[4px] p-[16px]">
                <p className="text-[13px] leading-[18px] text-text">{m(message('passkeys.devices.unavailable', {}))}</p>
                <p className="text-[13px] leading-[18px] text-text-secondary">
                  {m(message('passkeys.devices.unavailableDetail', {}))}
                </p>
              </Panel>
            }
          />
        ) : !devices ? (
          !error && <p className="text-[13px] text-text-muted">{m(message('passkeys.devices.loading', {}))}</p>
        ) : (
          <>
            <Panel className="flex flex-col gap-[2px] p-[4px]">
              <div className={cn(GRID, 'hidden py-[8px] md:grid')}>
                {(['device', 'createdAt', 'lastUsedAt', 'actions'] as const).map((key) => (
                  <span key={key} className="text-[12px] leading-[16px] text-text-muted">
                    {m(message(`passkeys.devices.column.${key}`, {}))}
                  </span>
                ))}
              </div>

              {devices.length === 0 && (
                <p className="px-[12px] py-[12px] text-[13px] leading-[18px] text-text-muted">
                  {m(message('passkeys.devices.empty', {}))}
                </p>
              )}

              {devices.map((device) => {
                const renamingThis = renaming?.id === device.credentialId;
                return (
                  <div key={device.credentialId} className="flex flex-col gap-[2px]">
                    <div
                      className={cn(
                        'flex flex-col gap-[8px] rounded-sm px-[12px] py-[12px] hover:bg-hover md:min-h-[44px] md:grid md:items-center md:py-0',
                        GRID_COLUMNS,
                      )}
                    >
                      {renamingThis ? (
                        <TextField
                          wrapperClassName="w-full max-w-[260px]"
                          value={renaming.label}
                          onChange={(e) => setRenaming({ id: device.credentialId, label: e.target.value })}
                          autoFocus
                        />
                      ) : (
                        <span className="flex min-w-0 items-center gap-[8px]">
                          <span className="truncate text-[13px] font-medium leading-[18px] text-text">
                            {device.deviceLabel}
                          </span>
                          {publicEntry && remembered === device.credentialId && (
                            <Pill className="shrink-0">{m(message('passkeys.defaults.chip', {}))}</Pill>
                          )}
                        </span>
                      )}
                      <span className="text-[13px] leading-[18px] text-text-secondary">
                        <span className="mr-[6px] text-text-muted md:hidden">
                          {m(message('passkeys.devices.column.createdAt', {}))}
                        </span>
                        {formatDeviceTime(device.createdAt)}
                      </span>
                      <span className="text-[13px] leading-[18px] text-text-secondary">
                        <span className="mr-[6px] text-text-muted md:hidden">
                          {m(message('passkeys.devices.column.lastUsedAt', {}))}
                        </span>
                        {device.lastUsedAt
                          ? formatDeviceTime(device.lastUsedAt)
                          : m(message('passkeys.devices.neverUsed', {}))}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-[20px] gap-y-[4px] pt-[4px] md:pt-0">
                        {renamingThis ? (
                          <>
                            <button
                              type="button"
                              className={buttonClass({ variant: 'primary', size: 'sm' })}
                              disabled={busy}
                              onClick={() => void onRename(device.credentialId, renaming.label)}
                            >
                              {m(message('passkeys.devices.renameSave', {}))}
                            </button>
                            <button
                              type="button"
                              className={buttonClass({ size: 'sm' })}
                              onClick={() => setRenaming(null)}
                            >
                              {m(message('passkeys.devices.renameCancel', {}))}
                            </button>
                          </>
                        ) : (
                          <>
                            <InlineAction
                              disabled={busy}
                              onClick={() => setRenaming({ id: device.credentialId, label: device.deviceLabel })}
                            >
                              {m(message('passkeys.devices.rename', {}))}
                            </InlineAction>
                            <InlineAction disabled={busy} onClick={() => setRemoving(device)}>
                              {m(message('passkeys.devices.remove', {}))}
                            </InlineAction>
                            {publicEntry && remembered !== device.credentialId && (
                              <InlineAction disabled={busy} onClick={() => void onMakeDefault(device.credentialId)}>
                                {m(message('passkeys.defaults.make', {}))}
                              </InlineAction>
                            )}
                          </>
                        )}
                      </span>
                    </div>

                    {removing?.credentialId === device.credentialId && (
                      <div className="flex flex-col items-start gap-[12px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[14px] md:flex-row md:gap-[24px]">
                        <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
                          <p className="text-[13px] font-semibold leading-[18px] text-text">
                            {devices.length > 1
                              ? m(
                                  message('passkeys.devices.removeConfirmTitle', {
                                    device: device.deviceLabel,
                                    remaining: devices.length - 1,
                                  }),
                                )
                              : m(message('passkeys.devices.removeConfirmLastTitle', { device: device.deviceLabel }))}
                          </p>
                          <p className="text-[13px] leading-[18px] text-text-secondary">
                            {m(message('passkeys.devices.removeConfirmBody', {}))}
                          </p>
                          <p className="text-[13px] leading-[18px] text-text-secondary">
                            {m(message('passkeys.devices.removeConfirmRecovery', {}))}
                          </p>
                        </div>
                        <div className="flex shrink-0 gap-[8px]">
                          <button type="button" className={PLAIN_BUTTON} onClick={() => setRemoving(null)}>
                            {m(message('passkeys.devices.removeCancel', {}))}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            className={buttonClass({ variant: 'danger-confirm' })}
                            onClick={() => void onRemove(device.credentialId)}
                          >
                            {m(message('passkeys.devices.removeConfirm', {}))}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </Panel>
            <p className="-mt-[12px] text-[12px] leading-[16px] text-text-muted">
              {m(message('passkeys.defaults.cleanupNote', {}))}
            </p>

            <section className="flex flex-col gap-[12px]">
              <h2 className="text-[15px] font-semibold leading-[20px] text-text">
                {m(message('passkeys.add.title', {}))}
              </h2>
              <Panel className="flex items-center gap-[24px] p-[16px] max-md:flex-col max-md:items-stretch max-md:gap-[12px]">
                <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
                  <p className="text-[13px] leading-[18px] text-text">{m(message('passkeys.add.description', {}))}</p>
                  <p className="text-[12px] leading-[16px] text-text-muted">{m(message('passkeys.add.note', {}))}</p>
                </div>
                <button type="button" disabled={busy} onClick={() => void onIssueLink()} className={ACCENT_BUTTON}>
                  {busy ? m(message('passkeys.add.generating', {})) : m(message('passkeys.add.generate', {}))}
                </button>
              </Panel>

              {link && (
                <Panel className="flex items-center gap-[24px] p-[20px] max-md:flex-col max-md:p-[16px]">
                  <QrCode value={link.url} label={m(message('passkeys.add.scan', {}))} />
                  <div className="flex min-w-0 flex-col gap-[12px] max-md:items-center max-md:text-center">
                    <p className="text-[13px] leading-[18px] text-text">{m(message('passkeys.add.scan', {}))}</p>
                    {secondsLeft > 0 ? (
                      <p className="flex items-baseline gap-[8px] text-[13px] leading-[18px] text-text-muted">
                        {m(message('passkeys.add.remainingLabel', {}))}
                        <span className="font-mono text-[18px] leading-[24px] text-text" data-link-countdown>
                          {formatCountdown(secondsLeft)}
                        </span>
                      </p>
                    ) : (
                      <p className="text-[13px] leading-[18px] text-warning">
                        {m(message('passkeys.add.expired', {}))}
                      </p>
                    )}
                    <div className="flex items-center gap-[8px]">
                      <button type="button" disabled={busy} className={PLAIN_BUTTON} onClick={() => void onIssueLink()}>
                        {m(message('passkeys.add.regenerate', {}))}
                      </button>
                      <button
                        type="button"
                        className={PLAIN_BUTTON}
                        onClick={() => {
                          void navigator.clipboard?.writeText(link.url).then(() => setCopied(true));
                        }}
                      >
                        {copied ? m(message('passkeys.add.copied', {})) : m(message('passkeys.add.copyLink', {}))}
                      </button>
                    </div>
                    <p className="text-[12px] leading-[16px] text-text-muted">
                      {m(message('passkeys.add.linkNote', {}))}
                    </p>
                  </div>
                </Panel>
              )}
            </section>

            {fallbacks && (
              <section className="flex flex-col gap-[12px]">
                <h2 className="text-[15px] font-semibold leading-[20px] text-text">
                  {m(message('passkeys.totp.title', {}))}
                </h2>
                {setup ? (
                  <Panel className="flex flex-col gap-[20px] p-[16px]">
                    <div className="flex flex-col gap-[12px]">
                      <p className="text-[13px] font-medium leading-[18px] text-text">
                        {m(message('passkeys.totp.stepScan', {}))}
                      </p>
                      <QrCode value={setup.otpauthUri} label={m(message('passkeys.totp.qrLabel', {}))} />
                      <div className="flex flex-col gap-[6px]">
                        <p className="text-[13px] leading-[18px] text-text-muted">
                          {m(message('passkeys.totp.manualKey', {}))}
                        </p>
                        <code className="flex min-h-[36px] w-fit max-w-full items-center rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] font-mono text-[13px] leading-[18px] text-text [overflow-wrap:anywhere]">
                          {setup.manualKey}
                        </code>
                      </div>
                    </div>
                    <form
                      className="flex flex-col gap-[12px] border-t border-border pt-[20px]"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void onConfirmBind();
                      }}
                    >
                      <p className="text-[13px] font-medium leading-[18px] text-text">
                        {m(message('passkeys.totp.stepCode', {}))}
                      </p>
                      <div className="flex flex-wrap items-center gap-[12px]">
                        <TextField
                          wrapperClassName="h-[36px] w-[200px] shrink-0"
                          value={setupCode}
                          onChange={(event) => setSetupCode(event.target.value)}
                          placeholder={m(message('passkeys.code.totpPlaceholder', {}))}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={8}
                        />
                        <button
                          type="submit"
                          disabled={busy || !setupCode.trim()}
                          className={cn(ACCENT_BUTTON, 'h-[36px]')}
                        >
                          {m(message('passkeys.totp.confirm', {}))}
                        </button>
                        <button
                          type="button"
                          className={cn(PLAIN_BUTTON, 'h-[36px]')}
                          onClick={() => {
                            setSetup(null);
                            setSetupCode('');
                          }}
                        >
                          {m(message('passkeys.totp.cancel', {}))}
                        </button>
                      </div>
                      <p className="text-[12px] leading-[16px] text-text-muted">
                        {m(message('passkeys.totp.note', {}))}
                      </p>
                    </form>
                  </Panel>
                ) : !fallbacks.available ? (
                  <Notice tone="info">{m(message('passkeys.totp.unavailable', {}))}</Notice>
                ) : (
                  <Panel className="flex items-center gap-[24px] p-[16px] max-md:flex-col max-md:items-stretch max-md:gap-[12px]">
                    {fallbacks.totp.enabled && fallbacks.totp.enabledAt ? (
                      <p className="flex min-w-0 flex-1 items-center gap-[8px] text-[13px] leading-[18px] text-text">
                        <span className="size-[8px] shrink-0 rounded-full bg-positive" aria-hidden />
                        {m(
                          message('passkeys.totp.enabled', {
                            enabledAt: formatDeviceTime(fallbacks.totp.enabledAt),
                          }),
                        )}
                      </p>
                    ) : (
                      <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-text">
                        {m(message('passkeys.totp.none', {}))}
                      </p>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onBind()}
                      className={fallbacks.totp.enabled ? PLAIN_BUTTON : ACCENT_BUTTON}
                    >
                      {m(message(fallbacks.totp.enabled ? 'passkeys.totp.rebind' : 'passkeys.totp.bind', {}))}
                    </button>
                  </Panel>
                )}
              </section>
            )}

            {fallbacks && (
              <section className="flex flex-col gap-[12px]">
                <h2 className="text-[15px] font-semibold leading-[20px] text-text">
                  {m(message('passkeys.recovery.title', {}))}
                </h2>
                {freshCodes && (
                  <Panel className="flex flex-col gap-[16px] p-[20px] max-md:p-[16px]">
                    <div className="flex items-start gap-[12px] max-md:flex-col">
                      <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
                        <p className="text-[13px] font-medium leading-[18px] text-text">
                          {m(message('passkeys.recovery.savedTitle', { n: freshCodes.length }))}
                        </p>
                        <p className="text-[13px] leading-[18px] text-text-secondary">
                          {m(message('passkeys.recovery.savedBody', {}))}
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-[8px]">
                        <button
                          type="button"
                          className={buttonClass({ size: 'sm' })}
                          onClick={() => void navigator.clipboard?.writeText(freshCodes.join('\n'))}
                        >
                          {m(message('passkeys.recovery.copyAll', {}))}
                        </button>
                        <button
                          type="button"
                          className={buttonClass({ size: 'sm' })}
                          onClick={() => downloadCodes(freshCodes)}
                        >
                          {m(message('passkeys.recovery.download', {}))}
                        </button>
                      </div>
                    </div>
                    <ul className="grid grid-cols-2 gap-[8px] md:grid-cols-4">
                      {freshCodes.map((code) => (
                        <li
                          key={code}
                          className="flex h-[40px] items-center rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] font-mono text-[13px] leading-[18px] text-text"
                        >
                          {code}
                        </li>
                      ))}
                    </ul>
                    <div className="flex items-center justify-between gap-[12px]">
                      <Checkbox checked={codesSaved} onCheckedChange={setCodesSaved}>
                        {m(message('passkeys.recovery.savedCheck', {}))}
                      </Checkbox>
                      <button
                        type="button"
                        disabled={!codesSaved}
                        className={buttonClass({ variant: 'primary' })}
                        onClick={() => {
                          setFreshCodes(null);
                          setCodesSaved(false);
                        }}
                      >
                        {m(message('passkeys.recovery.done', {}))}
                      </button>
                    </div>
                  </Panel>
                )}
                {confirmingRegenerate ? (
                  <div className="flex items-center gap-[24px] rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-[16px] max-md:flex-col max-md:items-stretch max-md:gap-[12px]">
                    <p className="min-w-0 flex-1 text-[13px] font-semibold leading-[18px] text-text">
                      {m(message('passkeys.recovery.confirmTitle', {}))}
                    </p>
                    <div className="flex shrink-0 gap-[8px]">
                      <button type="button" className={PLAIN_BUTTON} onClick={() => setConfirmingRegenerate(false)}>
                        {m(message('passkeys.recovery.cancel', {}))}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        className={buttonClass({ variant: 'danger-confirm' })}
                        onClick={() => void onRegenerate()}
                      >
                        {m(message('passkeys.recovery.confirm', {}))}
                      </button>
                    </div>
                  </div>
                ) : (
                  <Panel className="flex items-center gap-[24px] p-[16px] max-md:flex-col max-md:items-stretch max-md:gap-[12px]">
                    <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-text">
                      {m(message('passkeys.recovery.remaining', { n: fallbacks.recovery.unused }))}
                    </p>
                    <button
                      type="button"
                      disabled={busy}
                      className={PLAIN_BUTTON}
                      onClick={() => setConfirmingRegenerate(true)}
                    >
                      {m(message('passkeys.recovery.regenerate', {}))}
                    </button>
                  </Panel>
                )}
              </section>
            )}

            {session.provider !== 'local' && (
              <section className="flex flex-col items-start gap-[12px] border-t border-border pt-[20px]">
                <h2 className="text-[15px] font-semibold leading-[20px] text-text">
                  {m(message('passkeys.signOut.title', {}))}
                </h2>
                <p className="text-[13px] leading-[18px] text-text-secondary">
                  {m(message('passkeys.signOut.description', {}))}
                </p>
                <button
                  type="button"
                  className={cn(PLAIN_BUTTON, 'max-md:w-full')}
                  disabled={signingOut}
                  onClick={() => {
                    setSigningOut(true);
                    void session.logout().finally(() => setSigningOut(false));
                  }}
                >
                  {m(message(signingOut ? 'passkeys.signOut.submitting' : 'passkeys.signOut.submit', {}))}
                </button>
              </section>
            )}
          </>
        )}
      </div>
    </PageScaffold>
  );
}

const pad = (n: number) => String(n).padStart(2, '0');

function formatDeviceTime(iso: string): string {
  const d = parseRuntimeTimestamp(iso);
  if (!d) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCountdown(seconds: number): string {
  return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
}

function downloadCodes(codes: string[]) {
  const url = URL.createObjectURL(new Blob([`${codes.join('\n')}\n`], { type: 'text/plain' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'pinejay-recovery-codes.txt';
  anchor.click();
  URL.revokeObjectURL(url);
}
