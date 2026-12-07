import { FileText, Play, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { apiFetch } from '../../lib/apiFetch';
import { StatusDot } from '../../components/ui/StatusDot';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import {
  attachmentUrl,
  chartImageUrl,
  deliveryIssue,
  sizeText,
  type BubbleAttachment,
  type ChartAttachment,
  type FileAttachment,
} from './bubbleAttachments';

type Fetched = { state: 'loading' } | { state: 'ready'; url: string } | { state: 'gone' };

export function useServedFile(url: string | null, enabled = true): Fetched {
  const [fetched, setFetched] = useState<Fetched>({ state: 'loading' });
  useEffect(() => {
    if (!url || !enabled) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    setFetched({ state: 'loading' });
    void apiFetch(url)
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return response.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setFetched({ state: 'ready', url: objectUrl });
      })
      .catch(() => {
        if (!cancelled) setFetched({ state: 'gone' });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, enabled]);
  return url ? fetched : { state: 'gone' };
}

async function download(url: string, name: string): Promise<boolean> {
  let response: Response;
  try {
    response = await apiFetch(url);
  } catch {
    return false;
  }
  if (!response.ok) return false;
  const objectUrl = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  return true;
}

function DeliveryMark({ status }: { status: string | null }) {
  const m = useMessage();
  const issue = deliveryIssue(status);
  return issue ? (
    <span className="text-meta" data-delivery-issue>
      <StatusDot tone={issue.tone}>{m(issue.label)}</StatusDot>
    </span>
  ) : null;
}

const FILE_FRAME =
  'flex w-[640px] max-w-full flex-col divide-y divide-border rounded-md border border-border px-[12px]';
const LINK_ACTION = 'shrink-0 text-meta text-accent-text hover:underline';

function ChartCard({ chart, time }: { chart: ChartAttachment; time: string }) {
  const m = useMessage();
  const inRouter = useInRouterContext();
  const [broken, setBroken] = useState(false);
  const caption = chart.title ?? m({ key: 'sessions.reader.attachment.chartUntitled', params: { time } });
  const target = `/widgets/${encodeURIComponent(chart.widgetId)}`;
  const issue = deliveryIssue(chart.delivery) !== null;
  const label = m({ key: 'sessions.reader.attachment.chartOpen', params: { title: caption } });
  const body = (
    <>
      <span className="flex h-[180px] items-center justify-center border-b border-border">
        {broken ? null : (
          <img
            src={chartImageUrl(chart)}
            alt=""
            loading="lazy"
            onError={() => setBroken(true)}
            className="max-h-full max-w-full object-contain"
          />
        )}
      </span>
      <span
        className={cn(
          'block px-[12px] py-[8px] text-[13px] leading-[18px]',
          chart.title ? 'text-text' : 'text-text-secondary',
        )}
      >
        {caption}
      </span>
      {issue ? (
        <span className="px-[12px] pb-[8px]">
          <DeliveryMark status={chart.delivery} />
        </span>
      ) : null}
    </>
  );
  const className = 'flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-surface hover:bg-hover';
  return inRouter ? (
    <Link to={target} aria-label={label} className={className} data-attachment="chart">
      {body}
    </Link>
  ) : (
    <a href={target} aria-label={label} className={className} data-attachment="chart">
      {body}
    </a>
  );
}

function Lightbox({
  name,
  src,
  onDownload,
  onClose,
}: {
  name: string;
  src: string;
  onDownload: () => void;
  onClose: () => void;
}) {
  const m = useMessage();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key !== 'Tab') return;
      const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button') ?? []);
      if (controls.length === 0) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      const active = document.activeElement;
      if (!dialog.current?.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      data-image-lightbox
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col rounded-lg items-center justify-center gap-[12px] bg-[#18181B] p-[16px]"
    >
      <img
        src={src}
        alt={name}
        onClick={(event) => event.stopPropagation()}
        className="max-h-[calc(100%-48px)] max-w-full rounded-sm object-contain"
      />
      <div className="flex items-baseline gap-[16px] text-[13px] leading-[18px]" onClick={(e) => e.stopPropagation()}>
        <span className="break-all text-[#FAFAFA]">{name}</span>
        <button type="button" onClick={onDownload} className="text-[#D6C8F5] hover:underline">
          {m({ key: 'sessions.reader.attachment.download', params: {} })}
        </button>
      </div>
      <button
        ref={closeRef}
        type="button"
        onClick={onClose}
        aria-label={m({ key: 'sessions.reader.attachment.close', params: {} })}
        className="absolute right-[16px] top-[16px] text-[#FAFAFA]"
      >
        <X size={20} aria-hidden />
      </button>
    </div>
  );
}

export function useNearViewport(ref: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '600px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [near, ref]);
  return near;
}

export function AttachmentImage({
  attachment,
  sessionId,
  inline = false,
}: {
  attachment: FileAttachment;
  sessionId: string;
  inline?: boolean;
}) {
  const m = useMessage();
  const url = attachment.source ? attachmentUrl(sessionId, attachment.source) : null;
  const holder = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(holder);
  const file = useServedFile(url, near);
  const thumb = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [lost, setLost] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    setTimeout(() => thumb.current?.focus(), 0);
  }, []);
  if (file.state === 'gone' || lost) {
    if (inline) {
      return (
        <span className="font-mono text-[13px] text-text-secondary" data-attachment="file">
          {attachment.name}
        </span>
      );
    }
    return (
      <ul className={FILE_FRAME}>
        <FileRow attachment={attachment} sessionId={sessionId} gone={url !== null || lost} />
      </ul>
    );
  }
  return (
    <span ref={holder} className="flex min-w-0 max-w-full flex-col gap-[4px]" data-attachment="image">
      {file.state === 'ready' ? (
        <>
          <button
            ref={thumb}
            type="button"
            onClick={() => setOpen(true)}
            aria-label={m({ key: 'sessions.reader.attachment.imageOpen', params: { name: attachment.name } })}
            className="flex max-w-full items-center justify-center overflow-hidden rounded-md border border-border bg-inset p-[10px]"
          >
            <img
              src={file.url}
              alt={attachment.name}
              className="max-h-[220px] max-w-[300px] object-contain max-md:max-w-full"
            />
          </button>
          {open ? (
            <Lightbox
              name={attachment.name}
              src={file.url}
              onClose={close}
              onDownload={() =>
                void download(url!, attachment.name).then((ok) => {
                  if (!ok) {
                    setOpen(false);
                    setLost(true);
                  }
                })
              }
            />
          ) : null}
        </>
      ) : (
        <span className="h-[160px] w-[240px] max-w-full rounded-md border border-border bg-inset" aria-hidden />
      )}
      <DeliveryMark status={attachment.delivery} />
    </span>
  );
}

function VoicePlayer({ url, onGone }: { url: string; onGone: () => void }) {
  const file = useServedFile(url);
  useEffect(() => {
    if (file.state === 'gone') onGone();
  }, [file.state, onGone]);
  if (file.state !== 'ready') return null;
  return <audio controls src={file.url} className="h-[32px] max-w-full" />;
}

export function FileRow({
  attachment,
  sessionId,
  gone = false,
}: {
  attachment: FileAttachment;
  sessionId: string;
  gone?: boolean;
}) {
  const m = useMessage();
  const [playing, setPlaying] = useState(false);
  const [lost, setLost] = useState(false);
  const url = attachment.source ? attachmentUrl(sessionId, attachment.source) : null;
  const missing = !url || gone || lost;
  const goneNow = gone || lost;
  const lose = useCallback(() => {
    setPlaying(false);
    setLost(true);
  }, []);
  const reason = missing
    ? m({
        key: goneNow
          ? 'sessions.reader.attachment.reason.gone'
          : attachment.unavailableReason === 'tooLarge'
            ? 'sessions.reader.attachment.reason.tooLarge'
            : 'sessions.reader.attachment.reason.notDownloaded',
        params: {},
      })
    : null;
  const isVoice = attachment.kind === 'audio';
  const Icon = isVoice && !missing ? Play : FileText;
  const size = attachment.size !== null ? sizeText(attachment.size) : null;
  return (
    <li data-attachment={isVoice ? 'audio' : 'file'} className="flex min-w-0 flex-col py-[9px]">
      <div className="flex min-w-0 items-center gap-[10px]">
        <Icon size={16} aria-hidden className={cn('shrink-0', missing ? 'text-text-muted' : 'text-text-secondary')} />
        <span
          className={cn(
            'min-w-0 flex-1 break-all text-[13px] leading-[18px]',
            isVoice && !missing ? 'font-sans' : 'font-mono',
            missing ? 'text-text-secondary' : 'text-text',
          )}
        >
          {isVoice && !missing ? m({ key: 'sessions.reader.attachment.voice', params: {} }) : attachment.name}
        </span>
        <span className="shrink-0 text-meta text-text-muted">
          {reason
            ? m({
                key: 'sessions.reader.attachment.withReason',
                params: {
                  size: size ?? m({ key: 'sessions.reader.attachment.unknownSize', params: {} }),
                  reason,
                },
              })
            : size}
        </span>
        {!missing && isVoice ? (
          <button type="button" className={LINK_ACTION} onClick={() => setPlaying(true)}>
            {m({ key: 'sessions.reader.attachment.play', params: {} })}
          </button>
        ) : null}
        {!missing && !isVoice ? (
          <button
            type="button"
            className={LINK_ACTION}
            onClick={() => void download(url!, attachment.name).then((ok) => !ok && setLost(true))}
          >
            {m({ key: 'sessions.reader.attachment.download', params: {} })}
          </button>
        ) : null}
      </div>
      {playing && url && !lost ? (
        <div className="pt-[6px]">
          <VoicePlayer url={url} onGone={lose} />
        </div>
      ) : null}
      <DeliveryMark status={attachment.delivery} />
    </li>
  );
}

export function AttachmentBlocks({
  attachments,
  sessionId,
  timeOf,
  align = 'start',
  className,
}: {
  attachments: BubbleAttachment[];
  sessionId: string;
  timeOf: (timestamp: string) => string;
  align?: 'start' | 'end';
  className?: string;
}) {
  if (attachments.length === 0) return null;
  const charts = attachments.filter((item): item is ChartAttachment => item.kind === 'chart');
  const images = attachments.filter((item): item is FileAttachment => item.kind === 'image');
  const rows = attachments.filter((item): item is FileAttachment => item.kind === 'audio' || item.kind === 'file');
  const group = (children: ReactNode, key: string) => (
    <div key={key} className={cn('flex flex-wrap gap-[12px]', align === 'end' && 'justify-end')}>
      {children}
    </div>
  );
  return (
    <div
      className={cn(
        'flex min-w-0 max-w-full flex-col gap-[8px]',
        align === 'end' ? 'items-end' : 'items-start',
        className,
      )}
      data-attachments
    >
      {charts.length > 0 ? (
        <div className="grid w-[640px] max-w-full grid-cols-2 gap-[12px] max-md:grid-cols-1">
          {charts.map((chart) => (
            <ChartCard key={chart.id} chart={chart} time={timeOf(chart.timestamp)} />
          ))}
        </div>
      ) : null}
      {images.length > 0
        ? group(
            images.map((image) => <AttachmentImage key={image.id} attachment={image} sessionId={sessionId} />),
            'images',
          )
        : null}
      {rows.length > 0 ? (
        <ul className={FILE_FRAME}>
          {rows.map((row) => (
            <FileRow key={row.id} attachment={row} sessionId={sessionId} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
