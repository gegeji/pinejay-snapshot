import { useMessage, useLegacyMessage } from '../i18n';
import { message, parseMessageRef, type MessageRef } from '../../../src/shared/i18n/messages';
import { type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { apiErrorFromBody, requestFailure } from '../lib/apiError';
import { ImageOff, LayoutGrid, List, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';

import { InlineNotice, PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { Button } from '../components/ui/Button';
import { Segment } from '../components/ui/Segment';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../components/ui/TabCount';
import { cn } from '../lib/cn';
import { apiFetch } from '../lib/apiFetch.js';
import { useWidgets, type GalleryWidget } from '../hooks/useWidgets';

type ViewMode = 'grid' | 'list';
type GroupMode = 'time' | 'session' | 'channel';

const VIEW_STORAGE_KEY = 'nanoclaw.widgets.view';

function loadViewMode(): ViewMode {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function formatWhen(ms: number): string {
  const t = new Date(ms);
  if (Number.isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}

function dayOf(ms: number): string {
  const t = new Date(ms);
  if (Number.isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

function formatClock(ms: number): string {
  const t = new Date(ms);
  if (Number.isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(t.getHours())}:${p(t.getMinutes())}`;
}

function formatDayName(ms: number, locale: string): string {
  const t = new Date(ms);
  const sameYear = t.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(locale, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'long',
    day: 'numeric',
  }).format(t);
}

interface WidgetGroup {
  key: string;
  label: string;
  sub?: string;
  items: GalleryWidget[];
  count: number;
}

function groupWidgets(
  items: GalleryWidget[],
  mode: GroupMode,
  m: ReturnType<typeof useMessage>,
  locale: string,
  channelCounts: Record<string, number>,
  names: Record<string, string>,
): WidgetGroup[] {
  const nameOf = (id: string) => names[id] ?? id;
  const todayKey = dayOf(Date.now());
  const yesterdayKey = dayOf(Date.now() - 86_400_000);
  const groups = new Map<string, WidgetGroup>();
  for (const w of items) {
    let key: string;
    let label: string;
    let sub: string | undefined;
    if (mode === 'time') {
      key = dayOf(w.createdAt);
      if (!key) label = m(message('tools.unknownDate', {}));
      else if (key === todayKey || key === yesterdayKey) {
        label = m(message(key === todayKey ? 'tools.today' : 'tools.yesterday', {}));
        sub = formatDayName(w.createdAt, locale);
      } else label = formatDayName(w.createdAt, locale);
    } else if (mode === 'channel') {
      key = w.createdByAgentGroup;
      label = nameOf(w.createdByAgentGroup);
    } else {
      key = w.createdBySession ?? `__nosession__:${w.createdByAgentGroup}`;
      label = w.createdBySession
        ? m(
            message('tools.session', {
              channel: nameOf(w.createdByAgentGroup),
              date: dayOf(w.createdAt) || m(message('tools.unknownDate', {})),
              id: w.createdBySession.slice(-8),
            }),
          )
        : m(message('tools.noSession', { channel: nameOf(w.createdByAgentGroup) }));
    }
    const existing = groups.get(key);
    if (existing) existing.items.push(w);
    else groups.set(key, { key, label, ...(sub ? { sub } : {}), items: [w], count: 0 });
  }
  for (const g of groups.values()) {
    g.count = mode === 'channel' ? (channelCounts[g.key] ?? g.items.length) : g.items.length;
  }
  return [...groups.values()];
}

function deleteEndpoint(id: string): string {
  return `/api/runtime-board/widgets/${encodeURIComponent(id)}/delete`;
}

function DeleteButton({
  widget,
  busy,
  onDelete,
  card = false,
}: {
  widget: GalleryWidget;
  busy: boolean;
  onDelete: (w: GalleryWidget) => void;
  card?: boolean;
}) {
  const m = useMessage();
  return (
    <button
      type="button"
      aria-label={m(message('tools.deleteLabel', { title: widget.title || widget.id }))}
      data-widget-delete={widget.id}
      disabled={busy}
      onClick={() => onDelete(widget)}
      className={cn(
        'focus-ring inline-flex h-[28px] w-[28px] items-center justify-center rounded-sm border border-border bg-surface text-text-secondary outline-none transition-opacity hover:text-danger-text disabled:opacity-50',
        card && 'md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100',
      )}
    >
      {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Trash2 size={14} aria-hidden />}
    </button>
  );
}

function WidgetCard({
  widget,
  base,
  busy,
  onDelete,
  confirm,
  clock,
  agentName,
}: {
  widget: GalleryWidget;
  base: string | null;
  busy: boolean;
  onDelete: (w: GalleryWidget) => void;
  confirm?: ReactNode;
  clock: boolean;
  agentName: string;
}) {
  const m = useMessage();
  const title = widget.title || 'Widget';
  const meta = [clock ? formatClock(widget.createdAt) : formatWhen(widget.createdAt), agentName].filter(Boolean);
  const href = `/widgets/${encodeURIComponent(widget.id)}`;
  const thumb = `/api/widgets/${encodeURIComponent(widget.id)}.png`;

  return (
    <article
      className={cn(
        'group relative flex flex-col overflow-hidden rounded-[12px] bg-surface transition-colors hover:border-border-strong',
        confirm ? 'border-2 border-accent' : 'border border-border',
      )}
    >
      <div className="relative aspect-[16/10] w-full overflow-hidden bg-inset">
        {thumb ? (
          <img src={thumb} alt={title} loading="lazy" className="h-full w-full object-cover object-top" />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-text-muted">
            <ImageOff size={20} aria-hidden />
          </div>
        )}
        {widget.status === 'draft' ? (
          <span className="absolute right-[8px] top-[8px] inline-flex items-center gap-[6px] rounded-pill bg-surface px-[8px] py-[2px] text-[12px] leading-[16px] text-text shadow-[inset_0_0_0_1px_var(--border)]">
            <span className="h-[7px] w-[7px] rounded-full bg-info" aria-hidden />
            {m(message('tools.generating', {}))}
          </span>
        ) : null}
        <span className="absolute left-[8px] top-[8px]">
          <DeleteButton widget={widget} busy={busy} onDelete={onDelete} card />
        </span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-[4px] px-[14px] pb-[14px] pt-[12px]">
        <div className="flex items-start gap-1">
          <Link
            to={href}
            title={title}
            className="min-w-0 flex-1 truncate text-[14px] font-semibold leading-[20px] text-text"
          >
            {title}
          </Link>
        </div>
        {widget.description ? (
          <p
            className="line-clamp-2 min-h-[32px] text-[12px] leading-[16px] text-text-muted"
            title={widget.description}
          >
            {widget.description}
          </p>
        ) : (
          <p className="min-h-[32px] text-[12px] leading-[16px] text-text-muted">
            {m(message('tools.noDescription', {}))}
          </p>
        )}
        <span className="mt-auto flex flex-wrap gap-x-[12px] pt-[4px] text-[12px] leading-[16px] text-text-muted">
          {meta.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </span>
      </div>
      {confirm}
    </article>
  );
}

function WidgetListRow({
  widget,
  base,
  busy,
  onDelete,
  confirm,
  clock,
  agentName,
}: {
  widget: GalleryWidget;
  base: string | null;
  busy: boolean;
  onDelete: (w: GalleryWidget) => void;
  confirm?: ReactNode;
  clock: boolean;
  agentName: string;
}) {
  const m = useMessage();
  const title = widget.title || 'Widget';
  const href = `/widgets/${encodeURIComponent(widget.id)}`;
  return (
    <div
      data-widget-row={widget.id}
      className="group grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-3 py-2 transition-colors hover:bg-hover sm:grid-cols-[13rem_auto_minmax(0,1fr)_auto_auto_auto] sm:items-center"
    >
      <Link
        to={href}
        title={title}
        className="min-w-0 truncate text-body font-semibold text-text group-hover:text-accent-text"
      >
        {title}
      </Link>
      {widget.status === 'draft' ? (
        <span className="inline-flex items-center gap-1 text-caption font-medium text-text-secondary">
          <span className="h-1.5 w-1.5 rounded-full bg-info" aria-hidden />
          {m(message('tools.generating', {}))}
        </span>
      ) : (
        <span />
      )}
      <span
        title={widget.description ?? undefined}
        className={cn('col-span-2 min-w-0 truncate text-caption text-text-muted sm:col-span-1')}
      >
        {widget.description || m(message('tools.noDescription', {}))}
      </span>
      <span className="hidden flex-none text-caption text-text-muted sm:inline">{agentName}</span>
      <span className="col-span-2 text-caption tabular-nums text-text-muted sm:col-span-1">
        {clock ? formatClock(widget.createdAt) : formatWhen(widget.createdAt)}
      </span>
      <DeleteButton widget={widget} busy={busy} onDelete={onDelete} />
      {confirm}
    </div>
  );
}

function InlineDeleteConfirm({
  widget,
  summary,
  summaryMessage,
  busy,
  onConfirm,
  onCancel,
}: {
  widget: GalleryWidget;
  summary: string;
  summaryMessage?: MessageRef;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const m = useMessage();
  const lm = useLegacyMessage();
  return (
    <div
      className="flex flex-col gap-[6px] px-[14px] pb-[14px] pt-[12px] text-[12px] leading-[16px] shadow-[inset_0_1px_0_var(--border)]"
      data-delete-confirm={widget.id}
    >
      <strong className="block text-[13px] font-semibold leading-[18px] text-text">
        {m(message('widgetDetail.deleteConfirmTitle', { title: widget.title || widget.id }))}
      </strong>
      <p className="text-text-secondary" data-confirm-summary>
        {lm(summaryMessage, summary)}
      </p>
      <p className="text-text-muted">{m(message('widgetDetail.deleteConfirmWarning', {}))}</p>
      <div className="flex justify-end gap-[8px] pt-[6px]">
        <Button size="sm" onClick={onCancel}>
          {m(message('widgetDetail.deleteCancel', {}))}
        </Button>
        <Button size="sm" variant="danger-confirm" disabled={busy} onClick={onConfirm} data-confirm-delete>
          {busy ? m(message('widgetDetail.deleting', {})) : m(message('widgetDetail.deleteConfirm', {}))}
        </Button>
      </div>
    </div>
  );
}

interface PendingDelete {
  widget: GalleryWidget;
  summary: string;
  summaryMessage?: MessageRef;
  opId: string;
}

export default function WidgetsPage() {
  const m = useMessage();
  const { i18n } = useTranslation();
  const [view, setView] = useState<ViewMode>(loadViewMode);
  const [searchParams, setSearchParams] = useSearchParams();
  const groupParam = searchParams.get('group');
  const groupMode: GroupMode = groupParam === 'session' || groupParam === 'channel' ? groupParam : 'time';
  const channel = searchParams.get('channel');
  const setParam = useCallback(
    (key: string, value: string | null) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      ),
    [setSearchParams],
  );
  const setGroupMode = (mode: GroupMode) => setParam('group', mode === 'time' ? null : mode);
  const setChannel = (next: string | null) => setParam('channel', next);
  const { items, nextCursor, counts, loading, loadingMore, error, refresh, loadMore, removeItem } = useWidgets({
    agentGroupId: channel,
  });
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ProductFailure | null>(null);

  const setViewPersistent = useCallback((next: ViewMode) => {
    setView(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {}
  }, []);

  const channels = useMemo(
    () =>
      Object.entries(counts.byAgentGroup)
        .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
        .map(([id]) => id),
    [counts],
  );
  const filteredTotal = channel === null ? counts.total : (counts.byAgentGroup[channel] ?? 0);

  const groups = useMemo(
    () => groupWidgets(items, groupMode, m, i18n.language, counts.byAgentGroup, counts.names),
    [items, groupMode, m, i18n.language, counts.byAgentGroup],
  );

  const requestDelete = useCallback(async (widget: GalleryWidget) => {
    setActionError(null);
    setBusyId(widget.id);
    const opId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}`;
    try {
      const res = await apiFetch(deleteEndpoint(widget.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        requiresConfirm?: boolean;
        summary?: string;
        summaryMessage?: unknown;
        error?: string;
      };
      if (res.ok && json.requiresConfirm && typeof json.summary === 'string') {
        const next: PendingDelete = { widget, summary: json.summary, opId };
        const ref = parseMessageRef(json.summaryMessage);
        if (ref) next.summaryMessage = ref;
        setPending(next);
        return;
      }
      setActionError(apiErrorFromBody(res, json).failure);
    } catch (err) {
      setActionError(requestFailure(err));
    } finally {
      setBusyId(null);
    }
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!pending) return;
    const { widget, opId } = pending;
    setBusyId(widget.id);
    try {
      const res = await apiFetch(deleteEndpoint(widget.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId, confirm: true }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      setPending(null);
      if (res.ok && json.ok) {
        removeItem(widget.id);
        return;
      }
      setActionError(apiErrorFromBody(res, json).failure);
    } catch (err) {
      setPending(null);
      setActionError(requestFailure(err));
    } finally {
      setBusyId(null);
    }
  }, [pending, removeItem]);

  return (
    <PageScaffold data-lens="widgets" className="h-full">
      <PageHeader
        title={m(message('tools.widgets', {}))}
        note={m(message('tools.widgetDescription', { n: counts.total }))}
        actions={
          <Button data-widgets-refresh onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} aria-hidden />
            {m(message('tools.refresh', {}))}
          </Button>
        }
      >
        <div className="flex flex-col gap-[14px]">
          <div className="flex flex-wrap items-center gap-[12px]">
            <div role="group" aria-label={m(message('tools.view', {}))}>
              <Segment<ViewMode>
                size="sm"
                value={view}
                onChange={setViewPersistent}
                options={[
                  {
                    value: 'grid',
                    label: (
                      <span className="inline-flex items-center gap-[5px]">
                        <LayoutGrid size={14} aria-hidden />
                        {m(message('tools.thumbnails', {}))}
                      </span>
                    ),
                  },
                  {
                    value: 'list',
                    label: (
                      <span className="inline-flex items-center gap-[5px]">
                        <List size={14} aria-hidden />
                        {m(message('tools.list', {}))}
                      </span>
                    ),
                  },
                ]}
              />
            </div>
            <div role="group" aria-label={m(message('tools.group', {}))}>
              <Segment<GroupMode>
                size="sm"
                value={groupMode}
                onChange={setGroupMode}
                options={[
                  { value: 'time', label: m(message('tools.byTime', {})) },
                  { value: 'session', label: m(message('tools.bySession', {})) },
                  { value: 'channel', label: m(message('tools.byChannel', {})) },
                ]}
              />
            </div>
          </div>
          {channels.length > 1 ? (
            <div
              role="group"
              aria-label={m(message('tools.channelFilter', {}))}
              className="-mx-[4px] flex items-end gap-[24px] overflow-x-auto px-[4px]"
            >
              <button
                type="button"
                aria-pressed={channel === null}
                onClick={() => setChannel(null)}
                className={cn(TAB_WITH_COUNT, tabClass(channel === null))}
              >
                {m(message('tools.allChannels', {}))}
                <TabCount>{counts.total}</TabCount>
              </button>
              {channels.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={channel === c}
                  data-channel-chip={c}
                  onClick={() => setChannel(channel === c ? null : c)}
                  className={cn(TAB_WITH_COUNT, tabClass(channel === c))}
                >
                  {counts.names[c] ?? c}
                  <TabCount>{counts.byAgentGroup[c]}</TabCount>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </PageHeader>
      {loading && items.length === 0 ? (
        <p className="px-4 py-6 text-caption text-text-muted">{m(message('tools.loadingWidgets', {}))}</p>
      ) : error && items.length === 0 ? (
        <PageBody className="px-4 py-12 text-center text-body text-text-muted">
          {m(message('tools.readFailed', { error: m(error.message) }))}
        </PageBody>
      ) : items.length === 0 ? (
        <PageBody className="px-4 py-12">
          <InlineNotice tone="neutral">{m(message('tools.noWidgets', {}))}</InlineNotice>
        </PageBody>
      ) : (
        <PageBody className="flex flex-col gap-[28px] pt-[8px]" data-view={view} data-group-mode={groupMode}>
          {error ? (
            <InlineNotice tone="error">{m(message('tools.staleFailed', { error: m(error.message) }))}</InlineNotice>
          ) : null}
          {actionError ? (
            <div className="mb-3">
              <InlineNotice tone="error">{m(actionError.message)}</InlineNotice>
            </div>
          ) : null}
          {groups.map((g) => (
            <section key={g.key} data-widget-group={g.key}>
              <h2 className="mb-[12px] flex items-baseline gap-[8px] text-[17px] font-semibold leading-[24px] text-text">
                {g.label}
                {g.sub ? <span className="text-[13px] font-normal leading-[18px] text-text-muted">{g.sub}</span> : null}
                <span className="text-[13px] font-normal leading-[18px] tabular-nums text-text-muted">{g.count}</span>
              </h2>
              {view === 'grid' ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-[16px]">
                  {g.items.map((w) => (
                    <WidgetCard
                      key={w.id}
                      widget={w}
                      base=""
                      busy={busyId === w.id}
                      onDelete={requestDelete}
                      clock={groupMode === 'time'}
                      agentName={counts.names[w.createdByAgentGroup] ?? w.createdByAgentGroup}
                      confirm={
                        pending?.widget.id === w.id ? (
                          <InlineDeleteConfirm
                            widget={pending.widget}
                            summary={pending.summary}
                            summaryMessage={pending.summaryMessage}
                            busy={busyId === w.id}
                            onConfirm={() => void confirmDelete()}
                            onCancel={() => setPending(null)}
                          />
                        ) : null
                      }
                    />
                  ))}
                </div>
              ) : (
                <div className="divide-y divide-border overflow-hidden rounded-[12px] border border-border bg-surface">
                  {g.items.map((w) => (
                    <WidgetListRow
                      key={w.id}
                      widget={w}
                      base=""
                      busy={busyId === w.id}
                      onDelete={requestDelete}
                      clock={groupMode === 'time'}
                      agentName={counts.names[w.createdByAgentGroup] ?? w.createdByAgentGroup}
                      confirm={
                        pending?.widget.id === w.id ? (
                          <InlineDeleteConfirm
                            widget={pending.widget}
                            summary={pending.summary}
                            summaryMessage={pending.summaryMessage}
                            busy={busyId === w.id}
                            onConfirm={() => void confirmDelete()}
                            onCancel={() => setPending(null)}
                          />
                        ) : null
                      }
                    />
                  ))}
                </div>
              )}
            </section>
          ))}
          {nextCursor != null ? (
            <div className="flex flex-col items-center gap-[8px] pt-[4px]">
              <Button onClick={() => void loadMore()} busy={loadingMore} disabled={loadingMore}>
                {m(message('tools.next', {}))}
              </Button>
              <p className="text-caption text-text-muted" data-widgets-shown>
                {m(message('tools.shownOf', { shown: items.length, total: filteredTotal }))}
              </p>
            </div>
          ) : null}
        </PageBody>
      )}
    </PageScaffold>
  );
}
