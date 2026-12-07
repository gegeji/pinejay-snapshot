import { message, parseMessageRef, type MessageRef } from '../../../src/shared/i18n/messages';
import { BackLink } from '../components/ui/BackLink';
import { type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { apiErrorFromBody, httpError, requestFailure } from '../lib/apiError';
import { Loader2, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { matchPath, useNavigate, useParams } from 'react-router-dom';

import { InlineNotice, PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { apiFetch } from '../lib/apiFetch';
import { previousStep } from '../lib/navigationHistory';
import { useMessage, useLegacyMessage } from '../i18n';
import { Button } from '../components/ui/Button';

interface WidgetMeta {
  id: string;
  title: string | null;
  description: string | null;
  status: 'draft' | 'published';
  createdAt: number;
  createdByAgentGroup: string;
}

interface DeletePending {
  summary: string;
  summaryMessage?: MessageRef;
  opId: string;
}

function formatWhen(ms: number): string {
  const t = new Date(ms);
  if (Number.isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}

function deleteEndpoint(id: string): string {
  return `/api/runtime-board/widgets/${encodeURIComponent(id)}/delete`;
}

export default function WidgetDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const m = useMessage();
  const lm = useLegacyMessage();
  const [widget, setWidget] = useState<WidgetMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ProductFailure | null>(null);
  const [gone, setGone] = useState(false);
  const [pending, setPending] = useState<DeletePending | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<ProductFailure | null>(null);
  const [viewerHeight, setViewerHeight] = useState<number | null>(null);
  const viewerObserver = useRef<ResizeObserver | null>(null);

  useEffect(() => {
    if (!id) return;
    const widgetId = id;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setGone(false);

    async function load() {
      try {
        const res = await apiFetch(`/api/runtime-board/widgets/${encodeURIComponent(widgetId)}`);
        if (!res.ok) {
          if (res.status === 410) {
            if (!cancelled) setGone(true);
            return;
          }
          throw await httpError(res);
        }
        const json = (await res.json()) as { widget: WidgetMeta };
        if (!cancelled) setWidget(json.widget);
      } catch (err) {
        if (!cancelled) setError(requestFailure(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [id]);

  const requestDelete = useCallback(async () => {
    if (!id) return;
    setActionError(null);
    setBusy(true);
    const opId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}`;
    try {
      const res = await apiFetch(deleteEndpoint(id), {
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
        const next: DeletePending = { summary: json.summary, opId };
        const ref = parseMessageRef(json.summaryMessage);
        if (ref) next.summaryMessage = ref;
        setPending(next);
        return;
      }
      setActionError(apiErrorFromBody(res, json).failure);
    } catch (err) {
      setActionError(requestFailure(err));
    } finally {
      setBusy(false);
    }
  }, [id]);

  const returnToGallery = useCallback(() => {
    const previous = previousStep();
    if (previous && matchPath('/widgets', previous.pathname)) {
      void navigate(-1);
    } else {
      void navigate('/widgets');
    }
  }, [navigate]);

  const confirmDelete = useCallback(async () => {
    if (!id || !pending) return;
    setBusy(true);
    try {
      const res = await apiFetch(deleteEndpoint(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: pending.opId, confirm: true }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      setPending(null);
      if (res.ok && json.ok) {
        returnToGallery();
        return;
      }
      setActionError(apiErrorFromBody(res, json).failure);
    } catch (err) {
      setPending(null);
      setActionError(requestFailure(err));
    } finally {
      setBusy(false);
    }
  }, [id, pending, returnToGallery]);

  const followViewerHeight = useCallback((event: SyntheticEvent<HTMLIFrameElement>) => {
    viewerObserver.current?.disconnect();
    const body = event.currentTarget.contentDocument?.body;
    if (!body) return;
    const measure = () => setViewerHeight(body.offsetHeight);
    viewerObserver.current = new ResizeObserver(measure);
    viewerObserver.current.observe(body);
    measure();
  }, []);

  useEffect(() => () => viewerObserver.current?.disconnect(), []);

  const title = widget?.title || id || 'Widget';
  const iframeUrl = `/widget/${encodeURIComponent(id ?? '')}`;

  if (loading) {
    return (
      <PageScaffold data-lens="widget-detail" className="h-full">
        <PageHeader title={m({ key: 'widgetDetail.loading', params: {} })} />
        <PageBody className="flex items-center justify-center py-12">
          <div className="flex items-center gap-2 text-text-muted">
            <Loader2 size={16} className="animate-spin" aria-hidden />
            {m({ key: 'widgetDetail.loadingWidget', params: {} })}
          </div>
        </PageBody>
      </PageScaffold>
    );
  }

  if (gone) {
    return (
      <PageScaffold data-lens="widget-detail" className="h-full">
        <PageHeader title={m({ key: 'widgetDetail.deleted', params: {} })} />
        <PageBody className="px-4 py-12">
          <InlineNotice tone="neutral">
            {m({ key: 'widgetDetail.deletedMessage', params: {} })}
            <BackLink onClick={returnToGallery} className="ml-2">
              {m({ key: 'widgetDetail.backToList', params: {} })}
            </BackLink>
          </InlineNotice>
        </PageBody>
      </PageScaffold>
    );
  }

  if (error || !widget) {
    return (
      <PageScaffold data-lens="widget-detail" className="h-full">
        <PageHeader title={m({ key: 'widgetDetail.loadFailed', params: {} })} />
        <PageBody className="px-4 py-12">
          <InlineNotice tone="error">
            {error ? m(error.message) : m({ key: 'widgetDetail.notFound', params: {} })}
            <BackLink onClick={returnToGallery} className="ml-2">
              {m({ key: 'widgetDetail.backToList', params: {} })}
            </BackLink>
          </InlineNotice>
        </PageBody>
      </PageScaffold>
    );
  }

  return (
    <PageScaffold data-lens="widget-detail" className="h-full">
      <div className="px-[16px] pt-[16px] md:px-[32px] md:pt-[20px]">
        <BackLink to="/widgets">{m(message('tools.widgets', {}))}</BackLink>
      </div>
      <PageHeader
        stackActions
        className="pt-[12px] md:pt-[12px]"
        title={title}
        note={
          <span className="flex flex-col gap-[4px]">
            {widget.description ? <span className="text-text-secondary">{widget.description}</span> : null}
            <span className="flex flex-wrap gap-x-[12px] text-[12px] leading-[16px]">
              <span>{formatWhen(widget.createdAt)}</span>
              {widget.createdByAgentGroup ? (
                <span>{m(message('widgetDetail.from', { name: widget.createdByAgentGroup }))}</span>
              ) : null}
            </span>
          </span>
        }
        actions={
          <Button onClick={() => void requestDelete()} busy={busy} disabled={busy}>
            {busy ? null : <Trash2 size={14} aria-hidden />}
            {m({ key: 'widgetDetail.delete', params: {} })}
          </Button>
        }
      />
      <PageBody className="flex flex-col gap-[16px]">
        {actionError ? <InlineNotice tone="error">{m(actionError.message)}</InlineNotice> : null}
        {pending ? (
          <div
            className="flex flex-col gap-[6px] rounded-[12px] border border-border bg-surface px-[16px] py-[14px] text-[12px] leading-[16px]"
            data-delete-confirm={widget.id}
          >
            <strong className="block text-[13px] font-semibold leading-[18px] text-text">
              {m({ key: 'widgetDetail.deleteConfirmTitle', params: { title } })}
            </strong>
            <p className="text-text-secondary" data-confirm-summary>
              {lm(pending.summaryMessage, pending.summary)}
            </p>
            <p className="text-text-muted">{m({ key: 'widgetDetail.deleteConfirmWarning', params: {} })}</p>
            <div className="flex justify-end gap-[8px] pt-[6px]">
              <Button size="sm" onClick={() => setPending(null)}>
                {m({ key: 'widgetDetail.deleteCancel', params: {} })}
              </Button>
              <Button
                size="sm"
                variant="danger-confirm"
                disabled={busy}
                onClick={() => void confirmDelete()}
                data-confirm-delete
              >
                {busy
                  ? m({ key: 'widgetDetail.deleting', params: {} })
                  : m({ key: 'widgetDetail.deleteConfirm', params: {} })}
              </Button>
            </div>
          </div>
        ) : null}
        <div className="flex min-h-[420px] flex-[1_0_auto] overflow-hidden rounded-[12px] border border-border bg-surface">
          <iframe
            src={iframeUrl}
            title={title}
            className="w-full flex-1 border-0"
            style={viewerHeight === null ? undefined : { minHeight: viewerHeight }}
            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            onLoad={followViewerHeight}
          />
        </div>
      </PageBody>
    </PageScaffold>
  );
}
