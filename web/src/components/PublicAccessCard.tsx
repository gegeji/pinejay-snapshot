import { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';

import { apiFetch } from '../lib/apiFetch';
import { useMessage } from '../i18n';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { buttonClass } from './ui/Button';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { FormField } from './ui/FormField';
import { Notice } from './ui/Notice';
import { Panel } from './ui/Panel';
import { TextField } from './ui/TextField';

export const RESTART_COMMAND = 'bash stop.sh && bash start.sh';

export function restartCommand(installDir: string | undefined): string {
  if (!installDir) return RESTART_COMMAND;
  return `cd '${installDir.replaceAll("'", "'\\''")}' && ${RESTART_COMMAND}`;
}

interface Values {
  origin: string;
  port: number;
}
interface AccessState {
  status: 'enabled' | 'disabled' | 'pending';
  configured: Values | null;
  fromEnvironment: boolean;
  rehearsal: boolean;
  localPort: number;
  installDir?: string;
}
interface Confirmation extends Values {
  opId: string;
}

const FIELD_ERRORS: Record<string, 'origin' | 'port'> = {
  origin_invalid: 'origin',
  origin_not_https: 'origin',
  origin_not_bare: 'origin',
  origin_host_invalid: 'origin',
  port_invalid: 'port',
  port_conflict: 'port',
};

export function PublicAccessCard({ fallback }: { fallback: React.ReactNode }) {
  const m = useMessage();
  const [state, setState] = useState<AccessState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [editing, setEditing] = useState(false);
  const [origin, setOrigin] = useState('');
  const [port, setPort] = useState('');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<Confirmation | null>(null);
  const [copied, setCopied] = useState(false);
  const opId = useRef(crypto.randomUUID());

  const load = useCallback(async () => {
    try {
      const response = await apiFetch('/api/runtime-board/public-access');
      if (!response.ok) {
        setUnavailable(true);
        return;
      }
      setState((await response.json()) as AccessState);
    } catch {
      setUnavailable(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (unavailable) return <>{fallback}</>;
  if (!state) return null;

  const openForm = () => {
    setOrigin(state.configured?.origin ?? '');
    setPort(state.configured ? String(state.configured.port) : '');
    setErrorCode(null);
    setFailed(false);
    setEditing(true);
  };

  const send = async (confirm: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      const response = await apiFetch('/api/runtime-board/public-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin, port, opId: opId.current, confirm }),
      });
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (response.ok && body?.requiresConfirm === true) {
        setErrorCode(null);
        setConfirming({ origin: String(body.origin), port: Number(body.port), opId: opId.current });
        return;
      }
      if (response.ok && body?.ok === true) {
        setConfirming(null);
        setEditing(false);
        opId.current = crypto.randomUUID();
        await load();
        return;
      }
      setConfirming(null);
      const code = typeof body?.error === 'string' ? body.error : null;
      if (code && FIELD_ERRORS[code]) setErrorCode(code);
      else setFailed(true);
    } catch {
      setConfirming(null);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: 'origin' | 'port'): string | undefined => {
    if (!errorCode || FIELD_ERRORS[errorCode] !== field) return undefined;
    const key = {
      origin_invalid: 'errOriginInvalid',
      origin_not_https: 'errOriginNotHttps',
      origin_not_bare: 'errOriginNotBare',
      origin_host_invalid: 'errOriginHost',
      port_invalid: 'errPortInvalid',
      port_conflict: 'errPortConflict',
    }[errorCode] as 'errOriginInvalid';
    return m(message(`passkeys.devices.access.${key}`, { port: String(state.localPort) } as never) as MessageRef);
  };

  const command = restartCommand(state.installDir);
  const canEdit = !state.fromEnvironment && !state.rehearsal && state.status !== 'enabled';

  return (
    <div className="flex flex-col gap-[12px]" data-public-access={state.status}>
      <Panel className="flex flex-col gap-[12px] px-[20px] py-[16px]">
        <div className="flex flex-col gap-[12px] sm:flex-row sm:items-center sm:gap-[16px]">
          <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-text [overflow-wrap:anywhere]">
            {state.rehearsal
              ? m(message('passkeys.devices.access.unsupported', {}))
              : state.fromEnvironment
                ? m(
                    message(
                      state.status === 'enabled'
                        ? 'passkeys.devices.access.fromEnvironmentRunning'
                        : 'passkeys.devices.access.fromEnvironment',
                      {},
                    ),
                  )
                : state.status === 'pending' && state.configured
                  ? m(
                      message('passkeys.devices.access.pending', {
                        origin: state.configured.origin,
                        port: String(state.configured.port),
                      }),
                    )
                  : m(message('passkeys.devices.access.off', {}))}
          </p>
          {canEdit && !editing && (
            <button
              type="button"
              className={buttonClass({ variant: 'primary', className: 'shrink-0 max-sm:self-start' })}
              onClick={openForm}
            >
              {state.status === 'pending'
                ? m(message('passkeys.devices.access.change', {}))
                : m(message('passkeys.devices.access.enable', {}))}
            </button>
          )}
        </div>
        {state.status === 'pending' && !editing && !state.rehearsal && (
          <div className="flex flex-col gap-[8px]" data-restart-hint>
            <p className="text-[13px] leading-[18px] text-text-secondary">
              {m(message('passkeys.devices.access.pendingRestart', {}))}
            </p>
            {!state.installDir && (
              <p className="text-[12px] leading-[16px] text-text-muted">
                {m(message('passkeys.devices.access.restartDirNote', {}))}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-[8px]">
              <code className="rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[10px] py-[6px] font-mono text-[12px] leading-[16px] text-text">
                {command}
              </code>
              <button
                type="button"
                className={buttonClass({ size: 'sm' })}
                onClick={() => void navigator.clipboard?.writeText(command).then(() => setCopied(true))}
              >
                {copied
                  ? m(message('passkeys.devices.access.copied', {}))
                  : m(message('passkeys.devices.access.copyCommand', {}))}
              </button>
            </div>
          </div>
        )}
        {editing && (
          <form
            className="flex flex-col gap-[12px] border-t border-border pt-[16px]"
            onSubmit={(event) => {
              event.preventDefault();
              void send(false);
            }}
          >
            <FormField
              label={m(message('passkeys.devices.access.originLabel', {}))}
              htmlFor="public-access-origin"
              hint={m(message('passkeys.devices.access.originHint', {}))}
              error={fieldError('origin')}
            >
              <TextField
                id="public-access-origin"
                value={origin}
                placeholder={m(message('passkeys.devices.access.originPlaceholder', {}))}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                invalid={fieldError('origin') !== undefined}
                onChange={(event) => setOrigin(event.target.value)}
              />
            </FormField>
            <FormField
              label={m(message('passkeys.devices.access.portLabel', {}))}
              htmlFor="public-access-port"
              hint={m(message('passkeys.devices.access.portHint', { port: String(state.localPort) }))}
              error={fieldError('port')}
            >
              <TextField
                id="public-access-port"
                value={port}
                inputMode="numeric"
                autoComplete="off"
                wrapperClassName="w-[140px]"
                invalid={fieldError('port') !== undefined}
                onChange={(event) => setPort(event.target.value)}
              />
            </FormField>
            {failed && <Notice tone="error">{m(message('passkeys.devices.access.saveFailed', {}))}</Notice>}
            <div className="flex items-center gap-[8px]">
              <button
                type="submit"
                disabled={busy || !origin.trim() || !port.trim()}
                className={buttonClass({ variant: 'primary' })}
              >
                <ShieldCheck size={14} aria-hidden />
                {m(message('passkeys.devices.access.save', {}))}
              </button>
              <button
                type="button"
                disabled={busy}
                className={buttonClass({ variant: 'ghost' })}
                onClick={() => setEditing(false)}
              >
                {m(message('passkeys.devices.access.cancel', {}))}
              </button>
            </div>
          </form>
        )}
      </Panel>
      {confirming && (
        <ConfirmDialog
          tone="accent"
          ariaLabel={m(message('passkeys.devices.access.confirmTitle', {}))}
          title={m(message('passkeys.devices.access.confirmTitle', {}))}
          description={m(
            message('passkeys.devices.access.confirmBody', {
              origin: confirming.origin,
              port: String(confirming.port),
            }),
          )}
          confirmLabel={m(message('passkeys.devices.access.confirmAction', {}))}
          busy={busy}
          onConfirm={() => void send(true)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </div>
  );
}
