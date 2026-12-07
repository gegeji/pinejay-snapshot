import { MessageItemType, type MessageItem, type WeixinMessage } from './protocol.js';

export type InboundMediaKind = 'image' | 'video' | 'file';

export interface InboundMediaRef {
  kind: InboundMediaKind;
  item: MessageItem;
  name: string;
}

const LABELS: Record<number, string> = {
  [MessageItemType.IMAGE]: '[图片]',
  [MessageItemType.VIDEO]: '[视频]',
  [MessageItemType.FILE]: '[文件]',
  [MessageItemType.VOICE]: '[语音]',
};

export function mediaLabel(type: number | undefined): string {
  return type === undefined ? '' : (LABELS[type] ?? '');
}

export function weixinMessageId(msg: WeixinMessage): string | undefined {
  const top = msg.message_id == null ? '' : String(msg.message_id).trim();
  if (top) return top;
  for (const item of msg.item_list ?? []) {
    const id = item.msg_id == null ? '' : String(item.msg_id).trim();
    if (id) return id;
  }
  return undefined;
}

function itemText(item: MessageItem): string {
  if (item.type === MessageItemType.TEXT && item.text_item?.text != null) return String(item.text_item.text);
  if (item.type === MessageItemType.VOICE && item.voice_item?.text) return item.voice_item.text;
  return mediaLabel(item.type);
}

export function messageText(items: readonly MessageItem[] | undefined): string {
  if (!items?.length) return '';
  const words = items
    .filter(
      (item) =>
        (item.type === MessageItemType.TEXT && item.text_item?.text != null) ||
        (item.type === MessageItemType.VOICE && Boolean(item.voice_item?.text)),
    )
    .map(itemText);
  if (words.length > 0) return words.join('\n');
  return items
    .map((item) => mediaLabel(item.type))
    .filter(Boolean)
    .join(' ');
}

export function inboundMedia(items: readonly MessageItem[] | undefined): InboundMediaRef[] {
  const refs: InboundMediaRef[] = [];
  for (const item of items ?? []) {
    if (item.type === MessageItemType.IMAGE && item.image_item?.media) {
      refs.push({ kind: 'image', item, name: 'image' });
    } else if (item.type === MessageItemType.VIDEO && item.video_item?.media) {
      refs.push({ kind: 'video', item, name: 'video.mp4' });
    } else if (item.type === MessageItemType.FILE && item.file_item?.media) {
      refs.push({ kind: 'file', item, name: item.file_item.file_name?.trim() || 'file' });
    }
  }
  return refs;
}

export interface QuotedMessage {
  id?: string;
  text?: string;
}

export function quotedMessage(items: readonly MessageItem[] | undefined): QuotedMessage | null {
  const ref = items?.find((item) => item.ref_msg)?.ref_msg;
  if (!ref) return null;
  const id = ref.svr_id?.trim() || ref.message_item?.msg_id?.trim() || undefined;
  const parts: string[] = [];
  if (ref.title?.trim()) parts.push(ref.title.trim());
  if (ref.message_item) {
    const body = messageText([ref.message_item]);
    if (body) parts.push(body);
  }
  const text = parts.length > 0 ? parts.join('\n') : undefined;
  if (!id && !text) return null;
  return { ...(id ? { id } : {}), ...(text ? { text } : {}) };
}

export function sniffImageMime(data: Buffer): { mimeType: string; ext: string } {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  if (data.length >= 6 && data.subarray(0, 4).toString('ascii') === 'GIF8')
    return { mimeType: 'image/gif', ext: '.gif' };
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: '.webp' };
  }
  return { mimeType: 'image/jpeg', ext: '.jpg' };
}
