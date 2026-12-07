import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type { StatusTone } from '../../components/ui/StatusDot';
import type { DrawerInboundMsg, DrawerOutboundMsg } from '../../hooks/useSessionDetail';

export type AttachmentArea = 'inbox' | 'outbox';

interface AttachmentBase {
  id: string;
  timestamp: string;
  delivery: string | null;
}

export interface ChartAttachment extends AttachmentBase {
  kind: 'chart';
  widgetId: string;
  publicationId: string | null;
  title: string | null;
}

export interface FileAttachment extends AttachmentBase {
  kind: 'image' | 'audio' | 'file';
  name: string;
  size: number | null;
  source: { area: AttachmentArea; messageId: string; name: string } | null;
  unavailableReason: 'tooLarge' | 'notDownloaded' | null;
}

export type BubbleAttachment = ChartAttachment | FileAttachment;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.ogg', '.oga', '.opus', '.wav']);

export const ATTACHMENT_ROW_KINDS = new Set([
  'widget_attachment',
  'image',
  'photo',
  'file',
  'document',
  'audio',
  'voice',
  'video',
]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parse(content: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(content));
  } catch {
    return null;
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function kindOf(name: string, declared?: string): FileAttachment['kind'] {
  const extension = extensionOf(name);
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (AUDIO_EXTENSIONS.has(extension) || declared === 'audio' || declared === 'voice') return 'audio';
  return declared === 'image' || declared === 'photo' ? 'image' : 'file';
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function reasonOf(value: unknown): FileAttachment['unavailableReason'] {
  return typeof value === 'string' && /too large|exceed|size limit|too big/i.test(value) ? 'tooLarge' : 'notDownloaded';
}

export function inboundAttachments(row: DrawerInboundMsg): FileAttachment[] {
  const list = parse(row.content)?.attachments;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry, index): FileAttachment[] => {
    const item = record(entry);
    if (!item) return [];
    const path = str(item.local_path) ?? str(item.localPath);
    const match = path ? /^inbox\/([^/]+)\/([^/]+)$/.exec(path) : null;
    const name = str(item.name) ?? str(item.filename) ?? (match ? match[2] : null) ?? (path ? baseName(path) : null);
    if (!name) return [];
    const unavailable = item.status === 'unavailable' || item.status === 'pending_download';
    const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : null;
    return [
      {
        id: `${row.id}:in:${index}`,
        timestamp: row.timestamp,
        delivery: null,
        kind: kindOf(match?.[2] ?? name, str(item.type) ?? undefined),
        name,
        size,
        source: !unavailable && match ? { area: 'inbox', messageId: match[1], name: match[2] } : null,
        unavailableReason: unavailable || !match ? reasonOf(item.reason) : null,
      },
    ];
  });
}

export function outboundAttachments(row: DrawerOutboundMsg): BubbleAttachment[] {
  const value = parse(row.content);
  const result: BubbleAttachment[] = [];
  const files = Array.isArray(value?.files)
    ? value.files.filter((file): file is string => typeof file === 'string' && file.length > 0)
    : [];
  if (row.kind === 'widget_attachment') {
    const widgetId = str(value?.widget_id);
    if (widgetId) {
      result.push({
        kind: 'chart',
        id: `${row.id}:chart`,
        timestamp: row.timestamp,
        delivery: row.delivery_status ?? null,
        widgetId,
        publicationId: str(value?.publication_id),
        title: str(value?.title),
      });
    }
    return result;
  }
  const names = files.length > 0 ? files : [str(value?.filename) ?? str(value?.title)].filter((n) => n !== null);
  names.forEach((name, index) => {
    const safe = baseName(name);
    result.push({
      kind: kindOf(safe, row.kind),
      id: `${row.id}:file:${index}`,
      timestamp: row.timestamp,
      delivery: row.delivery_status ?? null,
      name: safe,
      size: null,
      source: files.length > 0 ? { area: 'outbox', messageId: row.id, name: safe } : null,
      unavailableReason: files.length > 0 ? null : 'notDownloaded',
    });
  });
  return result;
}

export function attachmentUrl(sessionId: string, source: NonNullable<FileAttachment['source']>): string {
  return `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/attachments/${source.area}/${encodeURIComponent(
    source.messageId,
  )}/${encodeURIComponent(source.name)}`;
}

export function chartImageUrl(chart: ChartAttachment): string {
  const publication = chart.publicationId ? `?publication=${encodeURIComponent(chart.publicationId)}` : '';
  return `/api/widgets/${encodeURIComponent(chart.widgetId)}.png${publication}`;
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function deliveryIssue(status: string | null): { label: MessageRef; tone: StatusTone } | null {
  switch (status) {
    case 'failed':
      return { label: message('sessions.reader.delivery.failed', {}), tone: 'danger' };
    case 'blocked':
      return { label: message('sessions.reader.delivery.blocked', {}), tone: 'danger' };
    case 'retrying':
      return { label: message('sessions.reader.delivery.retrying', {}), tone: 'warning' };
    case 'cancelled':
      return { label: message('sessions.reader.delivery.cancelled', {}), tone: 'idle' };
    default:
      return null;
  }
}
