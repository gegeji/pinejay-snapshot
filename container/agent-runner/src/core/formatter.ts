import * as fs from 'node:fs';
import { findByRouting, getAllDestinations, type DestinationEntry } from './destinations.js';
import { isQuestionResponseRow, type MessageInRow } from './db/messages-in.js';
import { getAskQuestionCard, type AskQuestionCard } from './db/messages-out.js';
import { formatLocalTime } from '@shared/timezone.js';

import { TIMEZONE } from './timezone.js';

function log(msg: string): void {
  console.error(`[formatter] ${msg}`);
}

let workspaceRootForTest: string | null = null;
export function __setWorkspaceRootForTest(root: string | null): void {
  workspaceRootForTest = root;
}
function workspaceRoot(): string {
  return workspaceRootForTest ?? '/workspace';
}

export type CommandCategory = 'admin' | 'filtered' | 'passthrough' | 'none';

const ADMIN_COMMANDS = new Set(['/remote-control', '/clear', '/resume', '/compact', '/context', '/cost', '/files']);
const FILTERED_COMMANDS = new Set(['/help', '/login', '/logout', '/doctor', '/config', '/start']);

export interface CommandInfo {
  category: CommandCategory;
  command: string;
  text: string;
  senderId: string | null;
}

export function categorizeMessage(msg: MessageInRow): CommandInfo {
  const content = parseContent(msg.content);
  const text = (content.text || '').trim();
  const senderId = extractSenderId(msg, content);

  if (!text.startsWith('/')) {
    return { category: 'none', command: '', text, senderId };
  }

  const command = text.split(/\s/)[0].toLowerCase();

  if (ADMIN_COMMANDS.has(command)) {
    return { category: 'admin', command, text, senderId };
  }

  if (FILTERED_COMMANDS.has(command)) {
    return { category: 'filtered', command, text, senderId };
  }

  return { category: 'passthrough', command, text, senderId };
}

export function isClearCommand(msg: MessageInRow): boolean {
  const content = parseContent(msg.content);
  const text = (content.text || '').trim();
  const command = text
    .split(/\s/)[0]
    .toLowerCase()
    .replace(/@[a-z0-9_]+$/, '');
  return command === '/clear';
}

export function isCompactCommand(msg: MessageInRow): boolean {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return false;
  const content = parseContent(msg.content);
  const command = (content.text || '')
    .trim()
    .split(/\s/)[0]
    .toLowerCase()
    .replace(/@[a-z0-9_]+$/, '');
  return command === '/compact';
}

export function userCommandText(msg: MessageInRow): string | null {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return null;
  return (parseContent(msg.content).text || '').trim();
}

export function parseResumeCommand(msg: MessageInRow): { selector: string | null } | null {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return null;
  const content = parseContent(msg.content);
  const text = (content.text || '').trim();
  const match = text.match(/^\/resume(?:@[a-z0-9_]+)?(?:\s+(.+))?$/i);
  if (!match) return null;
  return { selector: match[1]?.trim() || null };
}

export function isRunnerCommand(msg: MessageInRow): boolean {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return false;
  const cat = categorizeMessage(msg).category;
  return cat === 'admin' || cat === 'passthrough';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractSenderId(msg: MessageInRow, content: any): string | null {
  const raw: string | null = content?.senderId || content?.author?.userId || null;
  if (!raw) return null;
  if (raw.includes(':')) return raw;
  if (!msg.channel_type) return raw;
  return `${msg.channel_type}:${raw}`;
}

export interface RoutingContext {
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  inReplyTo: string | null;
}

export function extractRouting(messages: MessageInRow[]): RoutingContext {
  const wakers = messages.filter((message) => message.trigger === 1);
  const owner = wakers.length === 1 ? wakers[0] : messages[messages.length - 1];
  return {
    platformId: owner?.platform_id ?? null,
    channelType: owner?.channel_type ?? null,
    threadId: owner?.thread_id ?? null,
    inReplyTo: owner?.id ?? null,
  };
}

export function formatMessages(messages: MessageInRow[]): string {
  const header = `<context timezone="${escapeXml(TIMEZONE)}" />\n`;
  if (messages.length === 0) return header;

  const chatMessages = messages.filter((m) => m.kind === 'chat' || m.kind === 'chat-sdk');
  const taskMessages = messages.filter((m) => m.kind === 'task');
  const webhookMessages = messages.filter((m) => m.kind === 'webhook');
  const systemMessages = messages.filter((m) => m.kind === 'system');
  const knownKinds = new Set(['chat', 'chat-sdk', 'task', 'webhook', 'system']);
  const unhandledMessages = messages.filter((m) => !knownKinds.has(m.kind));

  const parts: string[] = [];

  if (chatMessages.length > 0) {
    parts.push(formatChatMessages(chatMessages));
  }
  if (taskMessages.length > 0) {
    parts.push(...taskMessages.map(formatTaskMessage));
  }
  if (webhookMessages.length > 0) {
    parts.push(...webhookMessages.map(formatWebhookMessage));
  }
  if (systemMessages.length > 0) {
    parts.push(...systemMessages.map(formatSystemMessage));
  }
  if (unhandledMessages.length > 0) {
    log(
      `unrecognized message kind(s) reaching the prompt formatter: ${[...new Set(unhandledMessages.map((m) => m.kind))].join(', ')} — surfacing raw content instead of silently dropping it`,
    );
    parts.push(...unhandledMessages.map(formatUnknownKindMessage));
  }

  const addendum = pickLatestGroundingAddendum(messages);
  const body = addendum ? addendum + '\n\n' + parts.join('\n\n') : parts.join('\n\n');

  return header + body;
}

function pickLatestGroundingAddendum(messages: MessageInRow[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const a = messages[i].system_prompt_addendum;
    if (typeof a === 'string' && a.length > 0 && a !== '<grounded_facts/>') return a;
  }
  return null;
}

function formatChatMessages(messages: MessageInRow[]): string {
  const resolveDestination = buildBatchDestinationResolver();
  return messages.map((m) => formatSingleChat(m, resolveDestination)).join('\n');
}

export type DestinationResolver = (
  channelType: string | null | undefined,
  platformId: string | null | undefined,
) => DestinationEntry | undefined;

function buildBatchDestinationResolver(): DestinationResolver {
  const byRouting = new Map<string, DestinationEntry>();
  for (const d of getAllDestinations()) {
    const key =
      d.type === 'agent'
        ? d.agentGroupId
          ? `agent:${d.agentGroupId}`
          : null
        : d.channelType && d.platformId
          ? `${d.channelType}:${d.platformId}`
          : null;
    if (key && !byRouting.has(key)) byRouting.set(key, d);
  }
  return (channelType, platformId) => {
    if (!channelType || !platformId) return undefined;
    return byRouting.get(channelType === 'agent' ? `agent:${platformId}` : `${channelType}:${platformId}`);
  };
}

export function formatSingleChat(msg: MessageInRow, resolveDestination: DestinationResolver = findByRouting): string {
  const content = parseContent(msg.content);
  const sender = messageSender(content);
  const time = formatLocalTime(msg.timestamp, TIMEZONE);
  const text = messageText(content);
  const idAttr = msg.seq != null ? ` id="${msg.seq}"` : '';
  const replyId = messageReplyId(content);
  const replyAttr = replyId ? ` reply_to="${escapeXml(replyId)}"` : '';
  const replyPrefix = formatReplyContext(messageReply(content));
  const prefetchedLinks = formatPrefetchedLinks(messagePrefetchedLinks(content));
  const attachmentsSuffix = formatAttachments(content.attachments);

  const fromDest = resolveDestination(msg.channel_type, msg.platform_id);
  const fromAttr = fromDest
    ? ` from="${escapeXml(fromDest.name)}"`
    : msg.channel_type || msg.platform_id
      ? ` from="unknown:${escapeXml(msg.channel_type || '')}:${escapeXml(msg.platform_id || '')}"`
      : '';

  return `<message${idAttr}${fromAttr} sender="${escapeXml(sender)}" time="${escapeXml(time)}"${replyAttr}>${replyPrefix}${prefetchedLinks}${escapeXml(text)}${attachmentsSuffix}</message>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isCanonicalInbound(content: any): boolean {
  return content?.schema === 'nanoclaw.inbound.v1';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function messageSender(content: any): string {
  if (isCanonicalInbound(content)) return content.sender?.display_name || 'Unknown';
  return content.sender || content.author?.fullName || content.author?.userName || 'Unknown';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function messageText(content: any): string {
  return typeof content.text === 'string' ? content.text : '';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function messageReply(content: any): any {
  return isCanonicalInbound(content) ? content.reply : content.replyTo;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function messageReplyId(content: any): string | undefined {
  if (isCanonicalInbound(content)) {
    if (content.reply?.status === 'topic_root') return undefined;
    return content.reply?.platform_message_id ? String(content.reply.platform_message_id) : undefined;
  }
  return content.replyTo?.id ? String(content.replyTo.id) : undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function messagePrefetchedLinks(content: any): Array<{
  url: string;
  title?: string;
  source: string;
  size_bytes: number;
  hash: string;
}> {
  if (!isCanonicalInbound(content)) return [];
  const arr = content.prefetched_urls;
  return Array.isArray(arr) ? arr : [];
}

function formatPrefetchedLinks(
  hints: Array<{ url: string; title?: string; source: string; size_bytes: number; hash: string }>,
): string {
  if (hints.length === 0) return '';
  return (
    hints
      .map((h) => {
        const titleAttr = h.title ? ` title="${escapeXml(h.title)}"` : '';
        const sizeKB = (h.size_bytes / 1024).toFixed(1);
        return `\n  <prefetched_link url="${escapeXml(h.url)}"${titleAttr} source="${escapeXml(h.source)}" size="${escapeXml(sizeKB)}KB" hash="${escapeXml(h.hash)}"/>`;
      })
      .join('') + '\n'
  );
}

function formatTaskMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const parts: string[] = [];
  if (content.kind) {
    parts.push(`kind: ${String(content.kind)}`);
  }
  parts.push('[SCHEDULED TASK]');
  const dueAt = msg.process_after || msg.timestamp;
  if (dueAt) {
    parts.push(`Local due time: ${formatLocalTime(dueAt, TIMEZONE)}`);
  }
  parts.push(`Current time: ${formatLocalTime(new Date().toISOString(), TIMEZONE)}`);
  if (content.proactive === 'follow-up') {
    parts.push(
      'Quiet follow-up: your final text is not sent. Check first, and call send_message only if something changed.',
    );
  }
  if (content.scriptOutput) {
    parts.push('', 'Script output:', JSON.stringify(content.scriptOutput, null, 2));
  }
  parts.push('', 'Instructions:', content.prompt || '');
  return parts.join('\n');
}

function formatWebhookMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const source = content.source || 'unknown';
  const event = content.event || 'unknown';
  const body =
    typeof content.payload === 'string' ? content.payload : JSON.stringify(content.payload || content, null, 2);
  return `[WEBHOOK: ${source}/${event}]\n\n${body}`;
}

function formatSystemMessage(msg: MessageInRow): string {
  if (isQuestionResponseRow(msg)) return formatQuestionResponse(msg);
  const content = parseContent(msg.content);
  return `[SYSTEM RESPONSE]\n\nAction: ${content.action || 'unknown'}\nStatus: ${content.status || 'unknown'}\nResult: ${JSON.stringify(content.result || null)}`;
}

function formatQuestionResponse(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const questionId = String(content.questionId ?? '');
  const selected = String(content.selectedOption ?? '');
  let card: AskQuestionCard | undefined;
  try {
    card = questionId ? getAskQuestionCard(questionId) : undefined;
  } catch (err) {
    log(`question_response ${questionId}: card lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const option = card?.options.find((o) => o.value === selected);
  const lines = [
    '[QUESTION RESPONSE]',
    '',
    'The user clicked an option on an earlier ask_user_question card after that tool call had returned. This is their answer to that card.',
    `questionId: ${questionId}`,
    `selected value: ${selected}`,
    `clicked at: ${formatLocalTime(msg.timestamp, TIMEZONE)}`,
  ];
  if (option) lines.push(`selected option: ${option.label}`);
  if (card) {
    lines.push(
      `card sent at: ${formatLocalTime(card.sentAt, TIMEZONE)}`,
      `card title: ${card.title}`,
      'card question:',
      card.question,
    );
  } else {
    lines.push('card: not found in this session');
  }
  return lines.join('\n');
}

function formatUnknownKindMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  return `[UNRECOGNIZED MESSAGE KIND: ${msg.kind}]\n\n${JSON.stringify(content, null, 2)}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatReplyContext(replyTo: any): string {
  if (!replyTo) return '';
  if (replyTo.status === 'topic_root') return '';
  if (replyTo.status === 'unresolved') {
    return `\n  [quoted message unavailable: ${escapeXml(String(replyTo.reason || replyTo.status))}]\n`;
  }
  const sender = replyTo.sender;
  const text = replyTo.text;
  if (!sender || !text) return '';
  return `\n  <quoted_message from="${escapeXml(String(sender))}">${escapeXml(String(text))}</quoted_message>\n`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatAttachments(attachments: any[] | undefined): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const parts = attachments.map((a) => {
    const name = a.name || a.filename || 'attachment';
    const type = a.type || 'file';
    const rel = a.local_path || a.localPath;
    const localPath = rel ? `${workspaceRoot()}/${rel}` : '';
    const url = a.url || '';
    if (localPath) {
      if (fs.existsSync(localPath)) {
        return `[${type}: ${escapeXml(String(name))} — saved to ${escapeXml(localPath)}]`;
      }
      return `[${type}: ${escapeXml(String(name))} — expired (cleaned by retention policy)]`;
    }
    if (a.status === 'unavailable') {
      const reason = a.reason ? ` — unavailable: ${escapeXml(String(a.reason))}` : ' — unavailable';
      return url
        ? `[${type}: ${escapeXml(String(name))}${reason} (${escapeXml(String(url))})]`
        : `[${type}: ${escapeXml(String(name))}${reason}]`;
    }
    return url
      ? `[${type}: ${escapeXml(String(name))} (${escapeXml(String(url))})]`
      : `[${type}: ${escapeXml(String(name))}]`;
  });
  return '\n' + parts.join('\n');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseContent(json: string): any {
  try {
    return JSON.parse(json);
  } catch {
    return { text: json };
  }
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}
