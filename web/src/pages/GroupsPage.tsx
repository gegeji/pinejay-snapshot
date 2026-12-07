import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { InlineAction } from '../components/ui/InlineAction';
import { StatusDot } from '../components/ui/StatusDot';
import { StatusGlyph } from '../components/ui/StatusGlyph';
import { Table, TableCell, TableHead, TableRow } from '../components/ui/ListRow';
import { ApiError, groupActionError, groupActionUnknown, readApiBody } from '../lib/apiError';
import type { ProductFailure } from '../../../src/shared/i18n/product-errors';
import { apiFetch } from '../lib/apiFetch.js';
import { cn } from '../lib/cn';
import { routeProblemText } from './groups/routeProblem';
import { formatDayTime, groupCategoryLabel } from '../lib/format';
import { groupConfigPath, groupPath } from '../lib/links';
import { useGroupsList, type GroupListItem } from '../hooks/useGroupsList';
import { useSnapshotV2 } from '../hooks/useSnapshotV2';
import { useLegacyMessage, useLocale, useMessage } from '../i18n';
import type { MessageRef } from '../../../src/shared/i18n/messages';

type DeleteError = ProductFailure;

const VISIBLE_DESKTOP = 12;
const VISIBLE_NARROW = 8;

function useIsNarrow(): boolean {
  const query = '(max-width: 767px)';
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const update = () => setNarrow(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, []);
  return narrow;
}

function deleteEndpoint(agentGroupId: string): string {
  return `/api/runtime-board/groups/${encodeURIComponent(agentGroupId)}/delete`;
}

function GroupState({ running, sessions }: { running: number; sessions: number }) {
  const m = useMessage();
  if (running > 0) {
    return (
      <StatusDot tone="positive" data-group-state="running">
        {m({ key: 'groups.statusRunning', params: { n: running } })}
      </StatusDot>
    );
  }
  return (
    <StatusDot tone="idle" data-group-state={sessions === 0 ? 'not-started' : 'idle'}>
      {sessions === 0 ? m({ key: 'groups.statusNotStarted', params: {} }) : m({ key: 'groups.statusIdle', params: {} })}
    </StatusDot>
  );
}

function GroupModel({ group }: { group: GroupListItem }) {
  const m = useMessage();
  if (group.routeError) {
    return (
      <span data-route-error={group.routeError.reason} className="flex min-w-0 flex-col gap-[2px]">
        <span className="flex items-center gap-[6px]">
          <StatusGlyph level="error" size={14} />
          <span className="truncate font-medium text-text">{m({ key: 'groups.routeInvalid', params: {} })}</span>
        </span>
        <span className="pl-[20px] text-meta text-text-muted [overflow-wrap:anywhere]">
          {m(routeProblemText(group.routeError, 'short'))}
        </span>
      </span>
    );
  }
  const first = group.modelRoutes[0];
  const all = group.modelRoutes.map((route) => `${route.provider} ${route.model ?? ''}`.trim()).join('\n');
  return (
    <span
      data-provider={group.provider}
      data-model-routes
      title={all}
      className="flex min-w-0 items-baseline gap-[6px] text-text-secondary"
    >
      {first ? (
        <span data-model-route={first.provider} className={cn('truncate', !first.model && 'text-text-muted')}>
          {first.model ?? m({ key: 'groups.modelUnconfigured', params: {} })}
        </span>
      ) : (
        <span className="text-text-muted">{m({ key: 'groups.modelUnconfigured', params: {} })}</span>
      )}
      {group.modelRoutes.length > 1 ? (
        <span className="shrink-0 text-text-muted">
          {m({ key: 'groups.modelMore', params: { n: group.modelRoutes.length } })}
        </span>
      ) : null}
    </span>
  );
}

function GroupActions({
  group,
  busy,
  onDelete,
}: {
  group: GroupListItem;
  busy: boolean;
  onDelete: (group: GroupListItem) => void;
}) {
  const m = useMessage();
  const link =
    'inline-flex shrink-0 whitespace-nowrap rounded-xs text-[13px] leading-[18px] text-text-secondary outline-none hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
  return (
    <span className="relative z-10 flex items-center justify-end gap-[14px] max-md:justify-start">
      <Link to={groupConfigPath(group.agentGroupId)} className={link}>
        {m({ key: 'groups.config', params: {} })}
      </Link>
      <Link to={groupPath(group.agentGroupId)} className={link}>
        {m({ key: 'groups.conversations', params: {} })}
      </Link>
      <InlineAction data-delete-group={group.agentGroupId} disabled={busy} onClick={() => onDelete(group)}>
        {m({ key: 'groups.delete', params: {} })}
      </InlineAction>
    </span>
  );
}

function GroupRow({
  group,
  running,
  busy,
  selected,
  error,
  onDelete,
}: {
  group: GroupListItem;
  running: number;
  busy: boolean;
  selected: boolean;
  error: DeleteError | null;
  onDelete: (group: GroupListItem) => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  const never = m({ key: 'groups.neverActive', params: {} });
  const when = group.lastActive ? formatDayTime(group.lastActive, new Date(), locale) : never;
  const type = groupCategoryLabel(group.category, m);
  return (
    <div data-group-row={group.agentGroupId} data-selected={selected ? 'true' : undefined}>
      <TableRow
        className={cn(
          'relative max-md:flex-wrap max-md:gap-x-[12px] max-md:gap-y-[2px] max-md:py-[9px]',
          selected ? 'bg-accent-soft hover:bg-accent-soft' : 'hover:bg-hover',
        )}
      >
        <TableCell width={96} className="max-md:order-2 max-md:!w-[88px]">
          <GroupState running={running} sessions={group.sessions} />
        </TableCell>
        <TableCell className="max-md:order-1">
          <Link
            to={groupPath(group.agentGroupId)}
            title={group.name}
            className="block truncate font-medium text-text outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:outline-2 focus-visible:after:outline-accent md:after:hidden"
          >
            {group.name}
          </Link>
          <span className="block truncate text-meta text-text-muted md:hidden">
            {m({ key: 'groups.rowMeta', params: { type, sessions: group.sessions, when } })}
          </span>
        </TableCell>
        <TableCell className="max-md:hidden" width={88}>
          <span className="block truncate text-text-secondary" title={type}>
            {type}
          </span>
        </TableCell>
        <TableCell className="max-lg:hidden" width={200}>
          <GroupModel group={group} />
        </TableCell>
        <TableCell className="max-lg:hidden" width={72}>
          <span className={cn('block truncate', group.effort ? 'text-text-secondary' : 'text-text-muted')}>
            {group.effort ?? m({ key: 'groups.configPage.effortUnset', params: {} })}
          </span>
        </TableCell>
        <TableCell className="max-md:hidden" width={64} align="right" kind="number">
          {group.boundChannels}
        </TableCell>
        <TableCell className="max-md:hidden" width={48} align="right" kind="number">
          {group.sessions}
        </TableCell>
        <TableCell className="text-text-muted max-md:hidden" width={96} align="right">
          {when}
        </TableCell>
        <TableCell width={168} className="max-md:order-3 max-md:!w-full max-md:flex-none">
          <GroupActions group={group} busy={busy} onDelete={onDelete} />
        </TableCell>
      </TableRow>
      {error && (
        <p data-delete-error className="px-[12px] pb-[6px] text-meta text-danger-text" role="alert">
          {m(error.message)}
        </p>
      )}
    </div>
  );
}

function DeleteConfirmDialog({
  group,
  summary: { message: summaryMessage, raw: summary },
  busy,
  onConfirm,
  onCancel,
  m,
  legacy,
}: {
  group: GroupListItem;
  summary: { raw: string; message?: MessageRef };
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  m: ReturnType<typeof useMessage>;
  legacy: ReturnType<typeof useLegacyMessage>;
}) {
  return (
    <ConfirmDialog
      title={m({ key: 'groups.deleteDialogTitle', params: { name: group.name } })}
      ariaLabel={m({ key: 'groups.deleteDialogAria', params: { name: group.name } })}
      description={<span data-confirm-summary>{legacy(summaryMessage, summary)}</span>}
      confirmLabel={m({ key: 'groups.confirmDelete', params: {} })}
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
      rootData={{ 'data-delete-confirm': group.agentGroupId }}
      confirmData={{ 'data-confirm-delete': '' }}
    />
  );
}

interface PendingDelete {
  group: GroupListItem;
  summary: { raw: string; message?: MessageRef };
  opId: string;
}

export default function GroupsPage() {
  const { groups, loading, error, refresh } = useGroupsList();
  const snapshot = useSnapshotV2();
  const m = useMessage();
  const legacy = useLegacyMessage();
  const narrow = useIsNarrow();
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: DeleteError } | null>(null);
  const [expanded, setExpanded] = useState(false);

  const runningByGroup = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of snapshot.data?.entities.sessions ?? []) {
      const running = (session.healthStatus ?? (session.currentTool ? 'running' : 'idle')) === 'running';
      if (running) counts.set(session.agentGroupId, (counts.get(session.agentGroupId) ?? 0) + 1);
    }
    return counts;
  }, [snapshot.data]);

  const requestDelete = useCallback(async (group: GroupListItem) => {
    setRowError(null);
    setBusyId(group.agentGroupId);
    const opId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}`;
    try {
      const res = await apiFetch(deleteEndpoint(group.agentGroupId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId }),
      });
      const json = ((await readApiBody(res)) ?? {}) as {
        ok?: boolean;
        requiresConfirm?: boolean;
        summary?: string;
        summaryMessage?: MessageRef;
        detail?: string;
        detailMessage?: MessageRef;
        error?: string;
      };
      if (!res.ok || json.ok === false) throw groupActionError(res, json, group.agentGroupId, 'delete-check');
      if (res.ok && json.requiresConfirm === true && typeof json.summary === 'string') {
        setPending({ group, summary: { raw: json.summary, message: json.summaryMessage }, opId });
        return;
      }
      setRowError({ id: group.agentGroupId, message: groupActionUnknown(group.agentGroupId, 'delete-check') });
    } catch (err) {
      setRowError({
        id: group.agentGroupId,
        message: err instanceof ApiError ? err.failure : groupActionUnknown(group.agentGroupId, 'delete-check'),
      });
    } finally {
      setBusyId(null);
    }
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!pending) return;
    const { group, opId } = pending;
    setBusyId(group.agentGroupId);
    try {
      const res = await apiFetch(deleteEndpoint(group.agentGroupId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId, confirm: true }),
      });
      const json = ((await readApiBody(res)) ?? {}) as {
        ok?: boolean;
        deleted?: boolean;
        detail?: string;
        detailMessage?: MessageRef;
        error?: string;
      };
      setPending(null);
      if (!res.ok || json.ok === false) throw groupActionError(res, json, group.agentGroupId, 'delete');
      if (res.ok && json.deleted === true) {
        await refresh();
        return;
      }
      setRowError({ id: group.agentGroupId, message: groupActionUnknown(group.agentGroupId, 'delete') });
    } catch (err) {
      setPending(null);
      setRowError({
        id: group.agentGroupId,
        message: err instanceof ApiError ? err.failure : groupActionUnknown(group.agentGroupId, 'delete'),
      });
    } finally {
      setBusyId(null);
    }
  }, [pending, refresh]);

  const limit = narrow ? VISIBLE_NARROW : VISIBLE_DESKTOP;
  const shown = expanded ? groups : groups.slice(0, limit);
  const hidden = groups.length - shown.length;

  return (
    <PageScaffold data-lens="groups" className="h-full">
      <PageHeader
        eyebrow={m({ key: 'groups.eyebrow', params: {} })}
        title={m({ key: 'groups.title', params: {} })}
        count={groups.length > 0 ? groups.length : undefined}
      />
      {loading && groups.length === 0 ? (
        <p className="px-[16px] py-[24px] text-meta text-text-muted md:px-[32px]">
          {m({ key: 'groups.loading', params: {} })}
        </p>
      ) : error && groups.length === 0 ? (
        <PageBody className="py-[48px] text-center text-body text-text-muted">
          {m({ key: 'groups.loadFailed', params: { error } })}
        </PageBody>
      ) : groups.length === 0 ? (
        <PageBody className="py-[48px] text-center text-body text-text-muted">
          {m({ key: 'groups.empty', params: {} })}
        </PageBody>
      ) : (
        <PageBody className="min-h-0 overflow-y-auto">
          <Table data-groups-list>
            <TableHead className="max-md:hidden">
              <TableCell head width={96}>
                {m({ key: 'groups.colStatus', params: {} })}
              </TableCell>
              <TableCell head>{m({ key: 'groups.colAgent', params: {} })}</TableCell>
              <TableCell head width={88}>
                {m({ key: 'groups.colType', params: {} })}
              </TableCell>
              <TableCell head width={200} className="max-lg:hidden">
                {m({ key: 'groups.colModel', params: {} })}
              </TableCell>
              <TableCell head width={72} className="max-lg:hidden">
                {m({ key: 'groups.colEffort', params: {} })}
              </TableCell>
              <TableCell head width={64} align="right">
                {m({ key: 'groups.boundChannels', params: {} })}
              </TableCell>
              <TableCell head width={48} align="right">
                {m({ key: 'groups.sessions', params: {} })}
              </TableCell>
              <TableCell head width={96} align="right">
                {m({ key: 'groups.lastActive', params: {} })}
              </TableCell>
              <TableCell head width={168} align="right">
                {m({ key: 'groups.colActions', params: {} })}
              </TableCell>
            </TableHead>
            <div className="flex flex-col gap-[2px]">
              {shown.map((g) => (
                <GroupRow
                  key={g.agentGroupId}
                  group={g}
                  running={runningByGroup.get(g.agentGroupId) ?? 0}
                  busy={busyId === g.agentGroupId}
                  selected={pending?.group.agentGroupId === g.agentGroupId}
                  error={rowError?.id === g.agentGroupId ? rowError.message : null}
                  onDelete={requestDelete}
                />
              ))}
            </div>
            {hidden > 0 || expanded ? (
              <div className="px-[12px] py-[8px]">
                <button
                  type="button"
                  data-groups-more
                  aria-expanded={expanded}
                  onClick={() => setExpanded((open) => !open)}
                  className="rounded-xs text-row text-accent-text outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  {expanded
                    ? m({ key: 'groups.showLess', params: {} })
                    : m({ key: 'groups.showMore', params: { n: hidden } })}
                </button>
              </div>
            ) : null}
          </Table>
        </PageBody>
      )}
      {pending && (
        <DeleteConfirmDialog
          group={pending.group}
          summary={pending.summary}
          busy={busyId === pending.group.agentGroupId}
          onConfirm={confirmDelete}
          onCancel={() => setPending(null)}
          m={m}
          legacy={legacy}
        />
      )}
    </PageScaffold>
  );
}
