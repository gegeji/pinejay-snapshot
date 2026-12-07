import { BackLink } from '../components/ui/BackLink';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { MoveRight } from 'lucide-react';

import { Button } from '../components/ui/Button';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { Notice } from '../components/ui/Notice';
import { InlineNotice, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { StatusGlyph } from '../components/ui/StatusGlyph';
import { apiFetch } from '../lib/apiFetch.js';
import { cn } from '../lib/cn';
import { formatShortDateTime } from '../lib/format';
import {
  RUNTIME_CHANNELS,
  useGroupConfigs,
  type GroupConfigRevision,
  type GroupConfigView,
  type RuntimeChannel,
} from '../hooks/useGroupConfigs';
import { groupPath } from '../lib/links';
import { renderDefaultMessage, useLegacyMessage, useLocale, useMessage } from '../i18n';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { channelDisplayName, GroupConfigEditor } from './groups/config-editor/GroupConfigEditor';
import {
  SENSITIVE_FIELDS,
  changedFields,
  draftFromView,
  savePayload,
  validateDraft,
  type ChangeField,
  type ConfigDraft,
  type FieldError,
} from './groups/config-editor/draft';

function rebuildEndpoint(agentGroupId: string): string {
  return `/api/runtime-board/groups/${encodeURIComponent(agentGroupId)}/rebuild`;
}

function configEndpoint(agentGroupId: string): string {
  return `/api/runtime-board/group-configs/${encodeURIComponent(agentGroupId)}`;
}

function nearestField(field: string): string | null {
  let path = field;
  for (;;) {
    if (document.getElementById(`field-${path}`)) return path;
    const cut = path.lastIndexOf('.');
    if (cut < 0) return null;
    path = path.slice(0, cut);
  }
}

function newOpId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}`;
}

const FIELD_LABEL: Record<ChangeField, MessageRef> = {
  name: message('groups.configPage.name', {}),
  assistantName: message('groups.configPage.assistantName', {}),
  imageTag: message('groups.configPage.containerImage', {}),
  effort: message('groups.configPage.reasoningEffort', {}),
  maxMessagesPerPrompt: message('groups.configPage.maxMessages', {}),
  cliScope: message('groups.configPage.cliScope', {}),
  runtimeRoutes: message('groups.configPage.routes', {}),
  skills: message('groups.configPage.skills', {}),
  packagesApt: message('groups.configPage.aptPackages', {}),
  packagesNpm: message('groups.configPage.npmPackages', {}),
  mcpServers: message('groups.configPage.mcpServices', {}),
  additionalMounts: message('groups.configPage.additionalMounts', {}),
  skillUsageRetentionDays: message('groups.configPage.skillUsageRetention', {}),
  agentlyMailEnabled: message('groups.configPage.agentlyMail', {}),
};

type ChangeKind =
  | 'route-channel'
  | 'route-outlet'
  | 'route-added'
  | 'route-removed'
  | 'default-route'
  | 'mounts-added'
  | 'mounts-changed'
  | 'mcp-added'
  | 'mcp-removed'
  | 'mcp-changed';

interface ConfirmChange {
  kind: string;
  target?: string;
  before?: unknown;
  after?: unknown;
}

function changeLabel(change: ConfirmChange): MessageRef | null {
  const target = change.target ?? '';
  switch (change.kind as ChangeKind) {
    case 'route-channel':
      return message('groups.configPage.change.routeChannel', { target });
    case 'route-outlet':
      return message('groups.configPage.change.routeOutlet', { target });
    case 'route-added':
      return message('groups.configPage.change.routeAdded', { target });
    case 'route-removed':
      return message('groups.configPage.change.routeRemoved', { target });
    case 'default-route':
      return message('groups.configPage.change.defaultRoute', {});
    case 'mounts-added':
      return message('groups.configPage.change.mountsAdded', {});
    case 'mounts-changed':
      return message('groups.configPage.change.mountsChanged', {});
    case 'mcp-added':
      return message('groups.configPage.change.mcpAdded', { target });
    case 'mcp-removed':
      return message('groups.configPage.change.mcpRemoved', { target });
    case 'mcp-changed':
      return message('groups.configPage.change.mcpChanged', { target });
    default:
      return null;
  }
}

function display(value: unknown, m: (reference: MessageRef) => string): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((entry) => display(entry, m)).join(', ');
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.hostPath === 'string') {
      const access =
        typeof record.readonly === 'boolean'
          ? m(message(record.readonly ? 'groups.configPage.readonly' : 'groups.configPage.readwrite', {}))
          : '';
      return [record.hostPath, access].filter(Boolean).join(' ');
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function changeValue(change: ConfirmChange, value: unknown, m: (reference: MessageRef) => string): string {
  if (
    change.kind === 'route-channel' &&
    typeof value === 'string' &&
    (RUNTIME_CHANNELS as readonly string[]).includes(value)
  )
    return channelDisplayName(value as RuntimeChannel, m);
  if (change.kind === 'route-outlet' && (value === null || value === undefined || value === ''))
    return m(message('groups.configPage.noOutlet', {}));
  return display(value, m);
}

function draftValue(draft: ConfigDraft, field: ChangeField, m: (reference: MessageRef) => string): string {
  const join = m(message('groups.configPage.listSeparator', {}));
  const onOff = (on: boolean) =>
    on ? m(message('groups.configPage.enabled', {})) : m(message('groups.configPage.disabled', {}));
  switch (field) {
    case 'name':
      return draft.name;
    case 'assistantName':
      return draft.assistantName;
    case 'imageTag':
      return draft.imageTag;
    case 'effort':
      return draft.effort ?? m(message('groups.configPage.effortUnset', {}));
    case 'maxMessagesPerPrompt':
      return draft.maxMessages;
    case 'cliScope':
      return m(
        message(
          draft.cliScope === 'disabled'
            ? 'groups.configPage.cliDisabled'
            : draft.cliScope === 'global'
              ? 'groups.configPage.cliGlobal'
              : 'groups.configPage.cliGroup',
          {},
        ),
      );
    case 'skills':
      return draft.skillsMode === 'all' ? m(message('groups.configPage.allSkills', {})) : draft.skills.join(join);
    case 'packagesApt':
      return draft.packagesApt.join(join);
    case 'packagesNpm':
      return draft.packagesNpm.join(join);
    case 'skillUsageRetentionDays':
      return draft.skillUsageRetentionDays;
    case 'agentlyMailEnabled':
      return onOff(draft.agentlyMailEnabled);
    default:
      return '';
  }
}

interface PendingRebuild {
  group: GroupConfigView;
  summary: DisplayMessage;
  opId: string;
}

interface DisplayMessage {
  message?: MessageRef;
  raw: string;
}

interface PendingSave {
  opId: string;
  changes: ConfirmChange[];
  summary: string;
}

interface SendBasis {
  base: ConfigDraft;
  draft: ConfigDraft;
  revision: GroupConfigRevision | null | undefined;
}

type SaveOutcome =
  | { kind: 'saved'; revisionNumber: number | null; newRevision: boolean }
  | { kind: 'rejected'; raw: string; located: boolean }
  | { kind: 'conflict'; latest: GroupConfigRevision | null; baseNumber: number | null }
  | { kind: 'rebased'; fields: ChangeField[] }
  | { kind: 'failed'; raw: string };

async function readRevision(agentGroupId: string): Promise<GroupConfigRevision | null | undefined> {
  try {
    const res = await apiFetch(configEndpoint(agentGroupId));
    if (!res.ok) return undefined;
    const json = (await res.json()) as { revision?: GroupConfigRevision | null };
    return json.revision;
  } catch {
    return undefined;
  }
}

export default function GroupConfigPage() {
  const { groups, outlets, loading, error, refresh } = useGroupConfigs();
  const m = useMessage();
  const legacy = useLegacyMessage();
  const locale = useLocale();
  const navigate = useNavigate();
  const { id: selectedId } = useParams();
  const [pending, setPending] = useState<PendingRebuild | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: DisplayMessage } | null>(null);
  const [rowResult, setRowResult] = useState<{ id: string; message: DisplayMessage } | null>(null);

  const selected = useMemo(() => groups.find((g) => g.agentGroupId === selectedId) ?? null, [groups, selectedId]);

  const [base, setBase] = useState<ConfigDraft | null>(null);
  const [draft, setDraft] = useState<ConfigDraft | null>(null);
  const [revision, setRevision] = useState<GroupConfigRevision | null | undefined>(undefined);
  const [serverErrors, setServerErrors] = useState<Record<string, FieldError>>({});
  const [saving, setSaving] = useState(false);
  const [pendingSave, setPendingSave] = useState<PendingSave | null>(null);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const loadedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!selected || loadedFor.current === selected.agentGroupId) return;
    loadedFor.current = selected.agentGroupId;
    const next = draftFromView(selected);
    setBase(next);
    setDraft(next);
    setRevision(selected.revision);
    setServerErrors({});
    setOutcome(null);
    if (selected.revision === undefined) {
      void readRevision(selected.agentGroupId).then((value) => {
        if (value !== undefined) setRevision(value);
      });
    }
  }, [selected]);

  const changed = useMemo(() => (base && draft ? changedFields(base, draft) : []), [base, draft]);
  const changedSet = useMemo(() => new Set(changed), [changed]);
  const clientErrors = useMemo(() => (draft ? validateDraft(draft) : {}), [draft]);
  const errors = useMemo(() => ({ ...serverErrors, ...clientErrors }), [serverErrors, clientErrors]);
  const errorCount = Object.keys(errors).length;
  const dirty = changed.length > 0;

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const editDraft = useCallback((next: ConfigDraft) => {
    setDraft(next);
    setServerErrors({});
    setOutcome((current) => (current?.kind === 'saved' ? null : current));
  }, []);

  const reloadBase = useCallback(
    async (agentGroupId: string) => {
      const list = await refresh();
      const fresh = list?.find((g) => g.agentGroupId === agentGroupId) ?? null;
      const rev = fresh?.revision !== undefined ? fresh.revision : await readRevision(agentGroupId);
      return { fresh, rev };
    },
    [refresh],
  );

  const send = useCallback(
    async (confirm: PendingSave | null, override?: SendBasis) => {
      const sendBase = override?.base ?? base;
      const sendDraft = override?.draft ?? draft;
      const sendRevision = override ? override.revision : revision;
      if (!selected || !sendBase || !sendDraft) return;
      setSaving(true);
      setOutcome(null);
      const opId = confirm?.opId ?? newOpId();
      const body: Record<string, unknown> = { opId, config: savePayload(sendBase, sendDraft) };
      body.expectedRevisionId = sendRevision?.id ?? null;
      if (confirm) body.confirm = true;
      try {
        const res = await apiFetch(configEndpoint(selected.agentGroupId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          field?: string;
          requiresConfirm?: boolean;
          summary?: string;
          changes?: ConfirmChange[];
          revisionId?: string;
          revisionNumber?: number;
        };
        if (res.ok && json.requiresConfirm) {
          setPendingSave({
            opId,
            changes: Array.isArray(json.changes) ? json.changes : [],
            summary: json.summary ?? '',
          });
          return;
        }
        setPendingSave(null);
        if (res.status === 409 && json.error === 'revision_conflict') {
          const latest = (await readRevision(selected.agentGroupId)) ?? null;
          setOutcome({ kind: 'conflict', latest, baseNumber: sendRevision?.number ?? null });
          return;
        }
        if (res.status === 400) {
          const raw = json.error ?? renderDefaultMessage(message('groups.configPage.saveFailed', { status: 400 }));
          const field = typeof json.field === 'string' ? json.field : null;
          const anchor = field === null ? null : nearestField(field);
          if (field) setServerErrors({ [anchor ?? field]: { raw } });
          setOutcome({ kind: 'rejected', raw, located: anchor !== null });
          if (anchor) document.getElementById(`field-${anchor}`)?.scrollIntoView?.({ block: 'center' });
          return;
        }
        if (res.ok && json.ok) {
          const { fresh, rev } = await reloadBase(selected.agentGroupId);
          if (fresh) {
            const next = draftFromView(fresh);
            setBase(next);
            setDraft(next);
          } else {
            setBase(sendDraft);
          }
          setRevision(rev);
          setServerErrors({});
          const revisionId = json.revisionId ?? rev?.id ?? null;
          setOutcome({
            kind: 'saved',
            revisionNumber: json.revisionNumber ?? rev?.number ?? null,
            newRevision: revisionId !== null && revisionId !== (sendRevision?.id ?? null),
          });
          return;
        }
        setOutcome({
          kind: 'failed',
          raw: json.error ?? renderDefaultMessage(message('groups.configPage.saveFailed', { status: res.status })),
        });
      } catch (err) {
        setPendingSave(null);
        setOutcome({ kind: 'failed', raw: err instanceof Error ? err.message : String(err) });
      } finally {
        setSaving(false);
      }
    },
    [selected, base, draft, revision, reloadBase],
  );

  const loadLatest = useCallback(async () => {
    if (!selected || !base || !draft) return null;
    const { fresh, rev } = await reloadBase(selected.agentGroupId);
    if (!fresh) return null;
    const latest = draftFromView(fresh);
    const theirs = changedFields(base, latest);
    const merged = { ...draft, ...pickRebased(latest, draft, base) };
    return { latest, merged, rev, theirs };
  }, [selected, base, draft, reloadBase]);

  const rebase = useCallback(async () => {
    setSaving(true);
    try {
      const next = await loadLatest();
      if (!next) return;
      setBase(next.latest);
      setDraft(next.merged);
      setRevision(next.rev);
      setOutcome({ kind: 'rebased', fields: next.theirs });
    } finally {
      setSaving(false);
    }
  }, [loadLatest]);

  const overwrite = useCallback(async () => {
    setSaving(true);
    let next: Awaited<ReturnType<typeof loadLatest>> = null;
    try {
      next = await loadLatest();
      if (!next) return;
      setBase(next.latest);
      setDraft(next.merged);
      setRevision(next.rev);
    } finally {
      setSaving(false);
    }
    await send(null, { base: next.latest, draft: next.merged, revision: next.rev });
  }, [loadLatest, send]);

  const discardMine = useCallback(async () => {
    if (!selected) return;
    setSaving(true);
    try {
      const { fresh, rev } = await reloadBase(selected.agentGroupId);
      if (!fresh) return;
      const latest = draftFromView(fresh);
      setBase(latest);
      setDraft(latest);
      setRevision(rev);
      setServerErrors({});
      setOutcome(null);
    } finally {
      setSaving(false);
    }
  }, [selected, reloadBase]);

  const discard = useCallback(() => {
    if (!base) return;
    setDraft(base);
    setServerErrors({});
    setOutcome(null);
  }, [base]);

  const [toastOpen, setToastOpen] = useState(false);
  useEffect(() => {
    if (outcome?.kind === 'saved' || rowResult) setToastOpen(true);
  }, [outcome, rowResult]);
  useEffect(() => {
    if (!toastOpen) return undefined;
    const timer = window.setTimeout(() => setToastOpen(false), 6000);
    return () => window.clearTimeout(timer);
  }, [toastOpen]);

  const requestRebuild = useCallback(async (group: GroupConfigView) => {
    setRowError(null);
    setRowResult(null);
    setBusyId(group.agentGroupId);
    const opId = newOpId();
    try {
      const res = await apiFetch(rebuildEndpoint(group.agentGroupId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        requiresConfirm?: boolean;
        summary?: string;
        summaryMessage?: MessageRef;
        error?: string;
      };
      if (res.ok && json.requiresConfirm && typeof json.summary === 'string') {
        setPending({ group, summary: { raw: json.summary, message: json.summaryMessage }, opId });
        return;
      }
      setRowError({
        id: group.agentGroupId,
        message:
          typeof json.error === 'string'
            ? { raw: json.error }
            : {
                raw: renderDefaultMessage(message('groups.configPage.rebuildFailed', { status: res.status })),
                message: message('groups.configPage.rebuildFailed', { status: res.status }),
              },
      });
    } catch (err) {
      setRowError({ id: group.agentGroupId, message: { raw: err instanceof Error ? err.message : String(err) } });
    } finally {
      setBusyId(null);
    }
  }, []);

  const confirmRebuild = useCallback(async () => {
    if (!pending) return;
    const { group, opId } = pending;
    setBusyId(group.agentGroupId);
    try {
      const res = await apiFetch(rebuildEndpoint(group.agentGroupId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId, confirm: true }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        stoppedCount?: number;
        summary?: string;
        summaryMessage?: MessageRef;
        error?: string;
      };
      setPending(null);
      if (res.ok && json.ok) {
        const n = json.stoppedCount ?? 0;
        let resultReference: MessageRef;
        if (json.summaryMessage) {
          resultReference = json.summaryMessage;
        } else if (n > 0) {
          resultReference = message('operation.result.groupRebuild', { group: group.agentGroupId, count: n });
        } else {
          resultReference = message('operation.result.groupRebuildIdle', { group: group.agentGroupId });
        }
        setRowResult({
          id: group.agentGroupId,
          message: { raw: json.summary ?? renderDefaultMessage(resultReference), message: resultReference },
        });
        return;
      }
      setRowError({
        id: group.agentGroupId,
        message:
          typeof json.error === 'string'
            ? { raw: json.error }
            : {
                raw: renderDefaultMessage(message('groups.configPage.rebuildFailed', { status: res.status })),
                message: message('groups.configPage.rebuildFailed', { status: res.status }),
              },
      });
    } catch (err) {
      setPending(null);
      setRowError({ id: group.agentGroupId, message: { raw: err instanceof Error ? err.message : String(err) } });
    } finally {
      setBusyId(null);
    }
  }, [pending]);

  let fallback: string | null = null;
  if (!selected) {
    if (loading && groups.length === 0) fallback = m(message('groups.configPage.loading', {}));
    else if (error && groups.length === 0) fallback = m(message('groups.configPage.loadFailed', { error }));
    else if (groups.length === 0) fallback = m(message('groups.configPage.empty', {}));
    else fallback = m(message('groups.detail.notFound', {}));
  }

  const busy = selected ? busyId === selected.agentGroupId : false;
  const confirming = selected && pending?.group.agentGroupId === selected.agentGroupId ? pending : null;
  const selectedError = selected && rowError?.id === selected.agentGroupId ? rowError.message : null;
  const selectedResult = selected && rowResult?.id === selected.agentGroupId ? rowResult.message : null;
  const separator = m(message('groups.configPage.listSeparator', {}));
  const fieldNames = (fields: ChangeField[]) => fields.map((field) => m(FIELD_LABEL[field])).join(separator);
  const quietRows = useMemo(
    () =>
      base && draft
        ? changed
            .filter((field) => !SENSITIVE_FIELDS.has(field))
            .map((field) => ({
              kind: field,
              label: m(FIELD_LABEL[field]),
              before: draftValue(base, field, m) || m(message('groups.configPage.none', {})),
              after: draftValue(draft, field, m) || m(message('groups.configPage.none', {})),
            }))
        : [],
    [base, draft, changed, m],
  );

  const revisionLine = (() => {
    if (revision && revision.number !== null && revision.savedAt) {
      const time = formatShortDateTime(revision.savedAt, locale);
      return revision.savedBy
        ? m(message('groups.configPage.revisionBy', { number: revision.number, time, by: revision.savedBy }))
        : m(message('groups.configPage.revisionAt', { number: revision.number, time }));
    }
    if (selected?.updatedAt) {
      return m(
        message('groups.configPage.updatedAtSentence', { time: formatShortDateTime(selected.updatedAt, locale) }),
      );
    }
    return null;
  })();

  const leave = (event: MouseEvent, to: string) => {
    if (!dirty) return;
    event.preventDefault();
    if (window.confirm(m(message('groups.configPage.leaveConfirm', {})))) navigate(to);
  };

  return (
    <PageScaffold data-lens="group-config" className="min-h-0 bg-canvas">
      <main id="main-content" className="flex w-full flex-col">
        {selected && base && draft ? (
          <>
            <div className="px-[16px] pt-[20px] md:px-[32px]">
              <BackLink
                to={groupPath(selected.agentGroupId)}
                onClick={(event) => leave(event, groupPath(selected.agentGroupId))}
              >
                {m(message('groups.configPage.back', { name: selected.name }))}
              </BackLink>
            </div>
            <PageHeader
              stackActions
              className="pt-[12px] md:pt-[12px]"
              eyebrow={m(message('groups.eyebrow', {}))}
              title={m(message('groups.configPage.title', {}))}
              note={
                <span className="flex flex-wrap gap-x-[4px] text-text-secondary" data-revision-line="">
                  {revisionLine ? <span>{revisionLine}</span> : null}
                  <span>{m(message('groups.configPage.effectiveHint', {}))}</span>
                </span>
              }
              actions={
                <Button
                  data-rebuild-group={selected.agentGroupId}
                  aria-expanded={confirming !== null}
                  disabled={busy || confirming !== null}
                  onClick={() => void requestRebuild(selected)}
                  className="max-md:w-full"
                >
                  {busy && !confirming
                    ? m(message('groups.configPage.rebuilding', {}))
                    : m(message('groups.configPage.rebuild', {}))}
                </Button>
              }
            />

            <div className="flex flex-col gap-[20px] px-[16px] md:px-[32px]">
              {selectedError ? (
                <Notice tone="error" data-rebuild-error="">
                  {legacy(selectedError.message, selectedError.raw)}
                </Notice>
              ) : null}
              {!selected.hasConfigRow ? (
                <InlineNotice tone="warn">{m(message('groups.configPage.noConfigRow', {}))}</InlineNotice>
              ) : null}

              <div
                data-group-config
                data-group-id={selected.agentGroupId}
                data-has-config-row={selected.hasConfigRow ? 'true' : 'false'}
                className="pb-[4px]"
              >
                <GroupConfigEditor
                  base={base}
                  draft={draft}
                  onChange={editDraft}
                  changed={changedSet}
                  errors={errors}
                  folder={selected.folder}
                  outlets={outlets}
                />
              </div>

              <div
                data-save-region=""
                className="sticky bottom-0 z-10 -mx-[16px] flex flex-col gap-[12px] bg-canvas px-[16px] pb-[16px] pt-[4px] max-md:gap-0 max-md:px-0 max-md:pb-0 md:-mx-[32px] md:px-[32px]"
              >
                {outcome && outcome.kind !== 'saved' ? (
                  <SaveBanner
                    outcome={outcome}
                    fieldNames={fieldNames}
                    busy={saving || busy}
                    onRebase={() => void rebase()}
                    onDiscardMine={() => void discardMine()}
                    onOverwrite={() => void overwrite()}
                  />
                ) : null}
                <div
                  data-save-bar=""
                  className="flex flex-wrap items-center gap-[16px] rounded-md bg-surface px-[20px] py-[14px] shadow-[inset_0_0_0_1px_var(--border-strong)] max-md:gap-x-[8px] max-md:gap-y-[10px] max-md:rounded-none max-md:px-[16px] max-md:py-[12px] max-md:shadow-[inset_0_1px_0_var(--border-strong)]"
                >
                  <span
                    className={cn('size-[8px] shrink-0 rounded-full', dirty ? 'bg-accent' : 'bg-positive')}
                    aria-hidden
                  />
                  {dirty ? (
                    <>
                      <span className="text-row text-text">
                        {m(message('groups.configPage.unsaved', { n: changed.length }))}
                      </span>
                      <span className="min-w-0 text-row text-text-secondary max-md:hidden">{fieldNames(changed)}</span>
                    </>
                  ) : (
                    <span className="text-row text-text">{m(message('groups.configPage.noChanges', {}))}</span>
                  )}
                  {errorCount > 0 ? (
                    <span className="text-row text-danger-text max-md:ml-auto">
                      {m(message('groups.configPage.problems', { n: errorCount }))}
                    </span>
                  ) : null}
                  <div className="ml-auto flex gap-[8px] max-md:ml-0 max-md:w-full max-md:[&>*]:flex-1">
                    <Button disabled={!dirty || saving} onClick={discard}>
                      {m(message('groups.configPage.discard', {}))}
                    </Button>
                    <Button
                      variant="primary"
                      data-save=""
                      disabled={!dirty || saving || errorCount > 0}
                      onClick={() => void send(null)}
                    >
                      {saving ? m(message('groups.configPage.saving', {})) : m(message('groups.configPage.save', {}))}
                    </Button>
                  </div>
                </div>
              </div>
            </div>

            {toastOpen && (outcome?.kind === 'saved' || selectedResult) ? (
              <div className="pointer-events-none fixed left-1/2 top-[24px] z-30 w-[min(360px,calc(100vw-32px))] -translate-x-1/2">
                <Notice
                  tone="success"
                  className="pointer-events-auto shadow-[var(--shadow-e2)]"
                  data-save-result={outcome?.kind === 'saved' ? 'saved' : undefined}
                  data-rebuild-result={outcome?.kind !== 'saved' && selectedResult ? '' : undefined}
                >
                  {outcome?.kind === 'saved'
                    ? outcome.revisionNumber === null
                      ? m(message('groups.configPage.savedNoNumber', {}))
                      : outcome.newRevision
                        ? m(message('groups.configPage.savedToast', {}))
                        : m(message('groups.configPage.savedCurrent', { number: outcome.revisionNumber }))
                    : legacy(selectedResult!.message, selectedResult!.raw)}
                </Notice>
              </div>
            ) : null}

            {confirming ? (
              <ConfirmDialog
                title={m(message('groups.configPage.rebuildDialogTitle', { name: selected.name }))}
                ariaLabel={m(message('groups.configPage.rebuildDialogAria', { name: selected.name }))}
                confirmLabel={m(message('groups.configPage.confirmRebuild', {}))}
                busy={busy}
                rootData={{ 'data-rebuild-confirm': selected.agentGroupId }}
                confirmData={{ 'data-confirm-rebuild': '' }}
                onCancel={() => setPending(null)}
                onConfirm={() => void confirmRebuild()}
                description={
                  <span data-confirm-summary className="break-words">
                    {legacy(confirming.summary.message, confirming.summary.raw)}
                  </span>
                }
              />
            ) : null}

            {pendingSave ? (
              <ConfirmDialog
                tone="accent"
                title={
                  pendingSave.changes.length > 0 &&
                  pendingSave.changes.every((change) => change.kind === 'mounts-added')
                    ? m(message('groups.configPage.confirmMountsTitle', {}))
                    : m(message('groups.configPage.confirmTitle', { n: changed.length }))
                }
                ariaLabel={m(message('groups.configPage.confirmAria', { name: selected.name }))}
                confirmLabel={m(message('groups.configPage.confirmSave', {}))}
                busy={saving}
                rootData={{ 'data-save-confirm': '' }}
                confirmData={{ 'data-confirm-save': '' }}
                onCancel={() => setPendingSave(null)}
                onConfirm={() => void send(pendingSave)}
                description={
                  <span className="flex flex-col gap-[12px]">
                    <span className="flex flex-col">
                      {pendingSave.changes.length === 0 && quietRows.length === 0 ? (
                        <span className="border-y border-border py-[10px] text-text">{pendingSave.summary}</span>
                      ) : null}
                      {[
                        ...pendingSave.changes.map((change) => {
                          const label = changeLabel(change);
                          return {
                            kind: change.kind,
                            label: label ? m(label) : `${change.kind} ${change.target ?? ''}`,
                            before: changeValue(change, change.before, m),
                            after: changeValue(change, change.after, m),
                          };
                        }),
                        ...quietRows,
                      ].map((row, index, rows) => (
                        <span
                          key={index}
                          data-confirm-change={row.kind}
                          className={cn(
                            'flex flex-col gap-[4px] border-t border-border py-[10px] sm:flex-row sm:items-center sm:gap-[16px]',
                            index === rows.length - 1 && 'border-b',
                          )}
                        >
                          <span className="shrink-0 text-row text-text-secondary sm:w-[120px]">{row.label}</span>
                          <span className="flex min-w-0 flex-wrap items-center gap-[8px] font-mono text-[12px] leading-[16px] text-text">
                            {row.before ? <span className="text-text-muted">{row.before}</span> : null}
                            {row.before && row.after ? (
                              <MoveRight size={14} aria-hidden className="shrink-0 text-text-muted" />
                            ) : null}
                            {row.after ? <span>{row.after}</span> : null}
                          </span>
                        </span>
                      ))}
                    </span>
                    {pendingSave.changes.some((change) => change.kind === 'route-channel') ? (
                      <span data-channel-change-note="" className="text-row text-text-secondary">
                        {m(message('groups.configPage.channelChangeNote', {}))}
                      </span>
                    ) : null}
                  </span>
                }
              />
            ) : null}
          </>
        ) : (
          <p className="px-[16px] py-[24px] text-row text-text-muted md:px-[32px]">{fallback}</p>
        )}
      </main>
    </PageScaffold>
  );
}

function pickRebased(latest: ConfigDraft, current: ConfigDraft, oldBase: ConfigDraft): Partial<ConfigDraft> {
  const mine = new Set(changedFields(oldBase, current));
  const out: Partial<ConfigDraft> = { ...latest };
  const keep = (field: ChangeField, keys: (keyof ConfigDraft)[]) => {
    if (!mine.has(field)) return;
    for (const key of keys) (out as Record<string, unknown>)[key] = current[key];
  };
  keep('name', ['name']);
  keep('assistantName', ['assistantName']);
  keep('imageTag', ['imageTag']);
  keep('effort', ['effort']);
  keep('maxMessagesPerPrompt', ['maxMessages']);
  keep('cliScope', ['cliScope']);
  keep('runtimeRoutes', ['routes', 'defaultRouteKey']);
  keep('skills', ['skillsMode', 'skills']);
  keep('packagesApt', ['packagesApt']);
  keep('packagesNpm', ['packagesNpm']);
  keep('mcpServers', ['mcp']);
  keep('additionalMounts', ['mounts']);
  keep('skillUsageRetentionDays', ['skillUsageRetentionDays']);
  keep('agentlyMailEnabled', ['agentlyMailEnabled']);
  return out;
}

function BannerFrame({
  tone,
  role,
  data,
  children,
  actions,
}: {
  tone: 'warn' | 'error';
  role: 'status' | 'alert';
  data: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      role={role}
      data-notice={tone}
      data-save-result={data}
      className={cn(
        'flex flex-wrap items-center gap-x-[12px] gap-y-[10px] rounded-md px-[14px] py-[12px] max-md:rounded-none',
        tone === 'warn' ? 'bg-warning-soft' : 'bg-danger-soft',
      )}
    >
      <span className="flex shrink-0">
        <StatusGlyph level={tone} />
      </span>
      <div className="flex min-w-[220px] flex-1 flex-col gap-[2px]">{children}</div>
      {actions ? <div className="flex shrink-0 flex-wrap gap-[8px]">{actions}</div> : null}
    </div>
  );
}

function SaveBanner({
  outcome,
  fieldNames,
  busy,
  onRebase,
  onDiscardMine,
  onOverwrite,
}: {
  outcome: Exclude<SaveOutcome, { kind: 'saved' }>;
  fieldNames: (fields: ChangeField[]) => string;
  busy: boolean;
  onRebase: () => void;
  onDiscardMine: () => void;
  onOverwrite: () => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  if (outcome.kind === 'conflict' || outcome.kind === 'rebased') {
    const latest = outcome.kind === 'conflict' ? outcome.latest : null;
    const detail =
      outcome.kind === 'conflict'
        ? latest && latest.number !== null && latest.savedAt && outcome.baseNumber !== null
          ? latest.savedBy
            ? m(
                message('groups.configPage.conflictBy', {
                  by: latest.savedBy,
                  time: formatShortDateTime(latest.savedAt, locale),
                  latest: latest.number,
                  base: outcome.baseNumber,
                }),
              )
            : m(
                message('groups.configPage.conflictAt', {
                  time: formatShortDateTime(latest.savedAt, locale),
                  latest: latest.number,
                  base: outcome.baseNumber,
                }),
              )
          : m(message('groups.configPage.conflictHint', {}))
        : outcome.fields.length
          ? m(message('groups.configPage.rebased', { fields: fieldNames(outcome.fields) }))
          : m(message('groups.configPage.rebasedNone', {}));
    return (
      <BannerFrame
        tone="warn"
        role="status"
        data={outcome.kind}
        actions={
          outcome.kind === 'conflict' ? (
            <>
              <Button disabled={busy} onClick={onRebase}>
                {m(message('groups.configPage.viewDiff', {}))}
              </Button>
              <Button disabled={busy} onClick={onDiscardMine}>
                {m(message('groups.configPage.discardMine', {}))}
              </Button>
              <Button variant="primary" disabled={busy} onClick={onOverwrite}>
                {m(message('groups.configPage.overwriteSave', {}))}
              </Button>
            </>
          ) : undefined
        }
      >
        <span className="text-row font-semibold text-text">
          {outcome.kind === 'conflict'
            ? m(message('groups.configPage.conflict', {}))
            : m(message('groups.configPage.rebasedTitle', {}))}
        </span>
        <span className="text-row text-text-secondary">{detail}</span>
      </BannerFrame>
    );
  }
  return (
    <BannerFrame tone="error" role="alert" data={outcome.kind}>
      <span className="text-row font-semibold text-text">
        {outcome.kind === 'rejected'
          ? m(message('groups.configPage.rejected', {}))
          : m(message('groups.configPage.saveFailedTitle', {}))}
      </span>
      {outcome.kind === 'rejected' && outcome.located ? (
        <span className="text-row text-text-secondary">{m(message('groups.configPage.rejectedLocated', {}))}</span>
      ) : null}
      <span className="break-words font-mono text-[12px] leading-[16px] text-text-muted">{outcome.raw}</span>
    </BannerFrame>
  );
}
