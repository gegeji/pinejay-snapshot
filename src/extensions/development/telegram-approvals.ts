import fs from 'node:fs';
import path from 'node:path';
import type { ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import type { HostExtensionCapabilities, ChannelRoute } from '../../shared/contracts/host-capabilities.js';
import type { HostCommandContext } from '../../shared/contracts/host-command.js';
import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { formatReadingText, readingBold, readingPlainValue } from '../../shared/util/reading-navigation.js';
import {
  headingBlock,
  markdownBlocks,
  markdownChapters,
  markdownListBlock,
  paginateBlocks,
  renderTelegramBlocks,
  textBlock,
  type TelegramBlock,
} from './markdown-telegram.js';
import type { WorkStore } from './store.js';
import type { AcceptanceCondition, WorkItem } from './types.js';

export const WORK_APPROVAL_PREFIX = 'wfa:';
export interface ApprovalTarget extends ChannelRoute {
  agentGroupId: string;
  sessionId: string;
}
interface Notice {
  item: WorkItem;
  target: ApprovalTarget;
  messageId: string;
  page: number;
  editSequence: number;
  rejectingUserId?: string;
  reason?: string;
}
interface NoticeState {
  notices: Record<string, Notice>;
}
export interface TelegramApprovalDependencies {
  capabilities: Pick<HostExtensionCapabilities, 'messages' | 'board'>;
  openStore(): WorkStore | null;
  target(): ApprovalTarget | null;
  isAdmin(userId: string): boolean;
  stateFile(): string;
  approvalsUrl?(): string | null;
}

interface ApprovalPage {
  label: string;
  blocks: TelegramBlock[];
}
type ApprovalKeyboard = Array<Array<{ text: string; callback_data?: string; url?: string }>>;
const KEY = '要点';
const SUMMARY = '摘要';
const PLAN = '实施方案';

export function conditionLine(condition: AcceptanceCondition): string {
  if (condition.check === 'code') return condition.text;
  const who = condition.check === 'production' ? `生产核对${condition.via ? `：${condition.via}` : ''}` : '用户确认';
  return `${condition.text}（${who}${condition.notBefore ? `，${condition.notBefore} 起` : ''}）`;
}

function keyBlocks(item: WorkItem, limit: number): TelegramBlock[] {
  const blocks: TelegramBlock[] = [];
  const { rest, hasBrief } = decision(item);
  if (rest) blocks.push(...markdownBlocks(rest));
  if (!hasBrief) {
    const [first] = markdownChapters(item.design?.planContent ?? item.design?.plan ?? '', PLAN);
    const opening = first && paginateBlocks(first.title, first.blocks, Math.floor(limit / 2))[0];
    if (opening) blocks.push(headingBlock(first.title), ...opening.blocks);
  }
  return blocks;
}

const HEADLINE_CHARS = 80;
function decision(item: WorkItem): { headline: string; rest: string; hasBrief: boolean } {
  const brief = item.design?.brief?.trim() ?? '';
  const source = brief || item.purpose.trim();
  const match = /^[\s#>*\-]*([^。！？!?\n]+[。！？!?]?)/.exec(source);
  const sentence = (match?.[1] ?? source)
    .replace(/[*_`]/g, '')
    .replace(/[。！？!?]$/, '')
    .trim();
  if (!sentence || Array.from(sentence).length > HEADLINE_CHARS)
    return { headline: noticeCopy.approval.genericHeadline, rest: source, hasBrief: !!brief };
  return {
    headline: noticeCopy.approval.headline(sentence),
    rest: brief ? source.slice(match ? match[0].length : source.length).trim() : '',
    hasBrief: !!brief,
  };
}

function summaryBlocks(item: WorkItem, outline: Array<{ page: number; title: string }>): TelegramBlock[] {
  const blocks: TelegramBlock[] = [];
  blocks.push(headingBlock('用途与影响'), ...markdownBlocks(item.purpose), ...markdownBlocks(item.impact));
  if (item.description.trim()) blocks.push(headingBlock('描述'), ...markdownBlocks(item.description));
  if (item.acceptance.length)
    blocks.push(headingBlock('验收条件'), markdownListBlock(item.acceptance.map(conditionLine), true));
  if (outline.length)
    blocks.push(
      headingBlock('方案目录'),
      textBlock(outline.map(({ page, title }) => `第 ${page} 页　${title}`).join('\n')),
    );
  blocks.push(textBlock(`修改范围：${item.design?.scope.length ?? 0} 处`));
  return blocks;
}

function pages(item: WorkItem): { pages: ApprovalPage[]; planStart: number } {
  const limit = Math.max(300, 1800 - HEADLINE_CHARS - 160);
  const chapters = markdownChapters(item.design?.planContent ?? item.design?.plan ?? '', PLAN);
  const chapterPages = chapters.map((chapter) => paginateBlocks(chapter.title, chapter.blocks, limit));
  const keyPages = paginateBlocks(KEY, keyBlocks(item, limit), limit);
  const key = keyPages.length ? keyPages : [{ title: KEY, blocks: [] as TelegramBlock[] }];
  let summary = paginateBlocks(SUMMARY, summaryBlocks(item, []), limit);
  for (let attempt = 0; attempt < 4; attempt++) {
    let page = key.length + summary.length + 1;
    const outline = chapters.map((chapter, index) => {
      const entry = { page, title: chapter.title };
      page += chapterPages[index].length;
      return entry;
    });
    const next = paginateBlocks(SUMMARY, summaryBlocks(item, outline), limit);
    const stable = next.length === summary.length;
    summary = next;
    if (stable) break;
  }
  return {
    pages: [
      ...key.map((page, index) => ({ label: index === 0 ? KEY : page.title, blocks: page.blocks })),
      ...summary.map((page, index) => ({ label: index === 0 ? SUMMARY : page.title, blocks: page.blocks })),
      ...chapterPages.flat().map((page) => ({ label: page.title, blocks: page.blocks })),
    ],
    planStart: key.length,
  };
}
function buttonLabel(prefix: string, label: string): string {
  const chars = Array.from(label);
  return `${prefix}：${chars.slice(0, 20).join('')}`;
}
function data(request: string, action: string): string {
  return `${WORK_APPROVAL_PREFIX}${request}:${action}`;
}
function reading(plain: string) {
  return {
    text: formatReadingText(plain, 'plain'),
    reading_rich_html: formatReadingText(plain, 'html'),
    reading_markdown_v2: formatReadingText(plain, 'markdownV2'),
  };
}
function resolution(item: WorkItem | undefined, requestId: string): string | null {
  if (item?.approval?.id !== requestId) return '方案已变更，这条申请已失效。';
  if (item.approval.status !== 'pending')
    return item.approval.status === 'approved' ? noticeCopy.approval.approved : noticeCopy.approval.rejected;
  if (item.status !== 'designed') return '这条申请已失效。';
  return null;
}
export function renderApprovalNotice(
  notice: Pick<Notice, 'item' | 'page' | 'rejectingUserId' | 'reason'>,
  terminal: string | null = null,
  webUrl: string | null = null,
) {
  const request = notice.item.approval!.id;
  const { pages: all, planStart } = pages(notice.item);
  const page = Math.max(0, Math.min(notice.page, all.length - 1));
  const keyboard: ApprovalKeyboard = [];
  if (!terminal && notice.rejectingUserId) {
    const body = `任务会保留，修改方案后可以重新提交。\n\n${notice.reason ? `拒绝原因：${readingPlainValue(notice.reason)}` : '拒绝原因可不填。需要填写时发送：\n/approval_reason 原因'}`;
    keyboard.push([
      { text: '取消', callback_data: data(request, 'c') },
      { text: '确认拒绝', callback_data: data(request, 'x') },
    ]);
    return { ...reading(`${readingBold('拒绝这份方案')}\n${body}`), inline_keyboard: keyboard };
  }
  const header: TelegramBlock = {
    kind: 'text',
    lines: [
      [
        { text: decision(notice.item).headline, bold: true },
        ...(page > 0 ? [{ text: `　${noticeCopy.approval.pageOf(page + 1, all.length)}` }] : []),
      ],
    ],
  };
  const blocks = [header, ...all[page].blocks];
  if (terminal) blocks.push(textBlock(terminal));
  else {
    const navigation = [];
    if (page > 0)
      navigation.push({
        text: buttonLabel('上一页', all[page - 1].label),
        callback_data: data(request, `p${page - 1}`),
      });
    if (page < all.length - 1 && page + 1 !== planStart)
      navigation.push({
        text: buttonLabel('下一页', all[page + 1].label),
        callback_data: data(request, `p${page + 1}`),
      });
    if (navigation.length) keyboard.push(navigation);
    const decide = [
      { text: noticeCopy.approval.reject, callback_data: data(request, 'r') },
      { text: noticeCopy.approval.approve, callback_data: data(request, 'a') },
    ];
    if (page < planStart) {
      keyboard.push(decide);
      if (planStart < all.length)
        keyboard.push([{ text: noticeCopy.approval.fullPlan, callback_data: data(request, `p${planStart}`) }]);
      if (page === 0 && webUrl) keyboard.push([{ text: noticeCopy.approval.web, url: webUrl }]);
    } else {
      if (page === all.length - 1) keyboard.push([{ text: '回到要点', callback_data: data(request, 'p0') }]);
      keyboard.push(decide);
    }
  }
  const rendered = renderTelegramBlocks(blocks);
  return {
    text: rendered.text,
    reading_rich_html: rendered.html,
    reading_markdown_v2: rendered.markdownV2,
    inline_keyboard: keyboard,
  };
}

export class TelegramApprovals {
  private state: NoticeState | null = null;
  private signature = '';
  constructor(private readonly deps: TelegramApprovalDependencies) {}
  private webUrl(): string | null {
    return this.deps.approvalsUrl?.() ?? null;
  }
  private load(): NoticeState {
    if (!this.state) {
      const file = this.deps.stateFile();
      this.state = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as NoticeState) : { notices: {} };
      if (!this.state?.notices || typeof this.state.notices !== 'object')
        throw new Error('Invalid approval notification state');
    }
    return this.state;
  }
  private save(): void {
    const file = this.deps.stateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.load()), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  private current(store: WorkStore, notice: Notice): WorkItem | undefined {
    try {
      return store.get(notice.item.id).item;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Unknown work item')) return undefined;
      throw error;
    }
  }
  private receipt(notice: Notice) {
    return this.deps.capabilities.messages.receipt(notice.target.agentGroupId, notice.target.sessionId, [
      notice.messageId,
    ])[0];
  }
  private queueEdit(notice: Notice, terminal: string | null, platformMessageId: string): string {
    const id = `${notice.messageId}:edit:${notice.editSequence}:${terminal ? 'closed' : 'draft'}`;
    const { agentGroupId, sessionId, ...route } = notice.target;
    if (!this.deps.capabilities.messages.queued(agentGroupId, sessionId, id)) {
      this.deps.capabilities.messages.send(agentGroupId, sessionId, {
        id,
        kind: 'chat',
        ...route,
        content: JSON.stringify({
          ...renderApprovalNotice(notice, terminal, this.webUrl()),
          operation: 'edit',
          messageId: platformMessageId,
        }),
      });
    }
    return id;
  }
  hasOpenNotices(): boolean {
    return Object.keys(this.load().notices).length > 0;
  }
  sync(): void {
    const store = this.deps.openStore();
    if (!store) return;
    try {
      const pending = store.approvals();
      const signature = JSON.stringify(pending.map((item) => [item.approval!.id, item.updatedAt]));
      if (signature !== this.signature) {
        this.signature = signature;
        this.deps.capabilities.board.markDirty('development-approvals');
      }
      const state = this.load();
      const target = pending.length ? this.deps.target() : null;
      for (const item of pending) {
        const requestId = item.approval!.id;
        if (!target || state.notices[requestId]) continue;
        const notice: Notice = { item, target, messageId: `work-approval:${requestId}`, page: 0, editSequence: 0 };
        state.notices[requestId] = notice;
        this.save();
      }
      for (const [requestId, notice] of Object.entries(state.notices)) {
        const current = this.current(store, notice);
        const terminal = resolution(current, requestId);
        const { agentGroupId, sessionId, ...route } = notice.target;
        if (!terminal) {
          if (!this.deps.capabilities.messages.queued(agentGroupId, sessionId, notice.messageId)) {
            this.deps.capabilities.messages.send(agentGroupId, sessionId, {
              id: notice.messageId,
              kind: 'chat',
              ...route,
              content: JSON.stringify(renderApprovalNotice(notice, null, this.webUrl())),
            });
          }
          continue;
        }
        const receipt = this.receipt(notice);
        if (receipt?.status === 'delivered' && receipt.platformMessageId) {
          const editId = this.queueEdit(notice, terminal, receipt.platformMessageId);
          if (this.deps.capabilities.messages.receipt(agentGroupId, sessionId, [editId])[0]?.status === 'delivered') {
            delete state.notices[requestId];
            this.save();
          }
        } else {
          this.deps.capabilities.messages.cancel(
            agentGroupId,
            sessionId,
            notice.messageId,
            'approval no longer pending',
          );
        }
      }
    } finally {
      store.close();
    }
  }
  private authorized(userId: string, platformId: string, threadId: string | null): boolean {
    if (!/^telegram:\d+$/.test(userId) || !this.deps.isAdmin(userId)) return false;
    const target = this.deps.target();
    return (
      !!target &&
      target.channelType === 'telegram' &&
      target.platformId === platformId &&
      this.sameThread(target.threadId, threadId, platformId)
    );
  }
  private sameThread(a: string | null, b: string | null, platformId: string): boolean {
    const normalize = (value: string | null) =>
      value === null || value === platformId ? null : value.startsWith('telegram:') ? value : `${platformId}:${value}`;
    return normalize(a) === normalize(b);
  }
  async callback(ctx: ChannelCallbackContext): Promise<void> {
    const match = /^wfa:([a-f0-9-]{36}):(a|r|x|c|p\d{1,5})$/.exec(ctx.callback.data);
    if (!match) return;
    const [, requestId, action] = match;
    const userId = `telegram:${ctx.callback.from.id}`;
    const platformId = `telegram:${ctx.callback.message.chat.id}`;
    const threadId =
      ctx.callback.message.message_thread_id === undefined ? null : String(ctx.callback.message.message_thread_id);
    if (!this.authorized(userId, platformId, threadId)) {
      await ctx.toast('只有 Telegram admin 可以审批这项申请。', true);
      return;
    }
    const notice = this.load().notices[requestId];
    const platformMessageId = notice && this.receipt(notice)?.platformMessageId;
    if (
      !notice ||
      !platformMessageId ||
      Number(platformMessageId.split(':').at(-1)) !== ctx.callback.message.message_id ||
      notice.target.platformId !== platformId ||
      !this.sameThread(notice.target.threadId, threadId, platformId)
    ) {
      await ctx.toast('这条申请已失效。', true);
      return;
    }
    const store = this.deps.openStore();
    if (!store) {
      await ctx.toast('审批暂不可用，请重试。', true);
      return;
    }
    try {
      const item = this.current(store, notice);
      const terminal = resolution(item, requestId);
      if (terminal) {
        await ctx.replaceKeyboard({ inline_keyboard: [] }, terminal);
        this.sync();
        return;
      }
      if (action === 'a' || action === 'x') {
        if (action === 'x' && notice.rejectingUserId !== userId) {
          await ctx.toast('请先点击拒绝并确认。', true);
          return;
        }
        const decision = action === 'a' ? 'approved' : 'rejected';
        try {
          store.decideApproval(item!.id, requestId, decision, userId, action === 'x' ? (notice.reason ?? '') : '', {
            channel: 'telegram',
            userId,
            chatId: ctx.callback.message.chat.id,
            messageId: ctx.callback.message.message_id,
            callbackId: ctx.callback.id,
          });
        } catch (error) {
          const resolved = resolution(this.current(store, notice), requestId);
          if (!resolved) throw error;
          this.sync();
          await ctx.replaceKeyboard({ inline_keyboard: [] }, resolved);
          return;
        }
        this.sync();
        await ctx.replaceKeyboard({ inline_keyboard: [] }, decision === 'approved' ? '已批准实施' : '已拒绝这份方案');
        return;
      }
      if (!ctx.editMessageText) {
        await ctx.toast('当前无法更新审批卡片，请重试。', true);
        return;
      }
      if (action.startsWith('p')) notice.page = Math.min(Number(action.slice(1)), pages(notice.item).pages.length - 1);
      if (action === 'r') {
        for (const entry of Object.values(this.load().notices))
          if (entry.rejectingUserId === userId) delete entry.rejectingUserId;
        notice.rejectingUserId = userId;
        notice.reason = '';
      } else {
        delete notice.rejectingUserId;
        delete notice.reason;
      }
      notice.editSequence += 1;
      this.save();
      const rendered = renderApprovalNotice(notice, null, this.webUrl());
      try {
        await ctx.editMessageText({
          chat_id: ctx.callback.message.chat.id,
          message_id: ctx.callback.message.message_id,
          text: rendered.text,
          rich_html: rendered.reading_rich_html,
          markdown_v2: rendered.reading_markdown_v2,
          reply_markup: { inline_keyboard: rendered.inline_keyboard },
        });
        await ctx.toast(action === 'r' ? '请确认是否拒绝。' : '已更新');
      } finally {
        const latestTerminal = resolution(this.current(store, notice), requestId);
        if (latestTerminal) {
          notice.editSequence += 1;
          this.load().notices[requestId] = notice;
          this.save();
          this.queueEdit(notice, latestTerminal, platformMessageId);
          await ctx.replaceKeyboard({ inline_keyboard: [] }, latestTerminal);
        }
      }
    } finally {
      store.close();
    }
  }
  reasonCommand(ctx: HostCommandContext): void {
    const userId = ctx.userId ?? '';
    if (ctx.event.channelType !== 'telegram' || !this.authorized(userId, ctx.event.platformId, ctx.event.threadId)) {
      ctx.reply('只有 Telegram admin 可以填写审批原因。', 'work-approval-reason');
      return;
    }
    const notice = Object.values(this.load().notices).find((entry) => entry.rejectingUserId === userId);
    const reason = ctx.args.trim();
    if (!notice || !reason || reason.length > 1500) {
      ctx.reply('请先在申请上点击拒绝，再发送 /approval_reason 原因（最多 1500 字符）。', 'work-approval-reason');
      return;
    }
    const store = this.deps.openStore();
    if (!store) return;
    try {
      if (resolution(this.current(store, notice), notice.item.approval!.id)) {
        ctx.reply('这条申请已处理或变更，原因未保存。', 'work-approval-reason');
        return;
      }
      notice.reason = reason;
      notice.editSequence += 1;
      this.save();
      ctx.reply(`原因已填写：${reason}\n请在申请上点击确认拒绝。`, 'work-approval-reason');
    } finally {
      store.close();
    }
  }
}
