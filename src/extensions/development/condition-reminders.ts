import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import type { InboundInterceptorContext, InboundInterceptorResult } from '../../shared/contracts/router-extension.js';
import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { renderPlainNotice, renderPlainNoticeEdit } from '../../shared/notifications/plain-notice.js';
import { isDue, isTerminal, openConditions } from './conditions.js';
import type { WorkStore } from './store.js';
import type { ApprovalTarget } from './telegram-approvals.js';
import type { AcceptanceCondition, ConditionCheck, WorkItem } from './types.js';

export class FileChanges {
  private last: string | null = null;
  constructor(private readonly files: () => string[]) {}
  changed(): boolean {
    const signature = JSON.stringify(
      this.files().map((file) => {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat ? [stat.mtimeMs, stat.size] : null;
      }),
    );
    const changed = signature !== this.last;
    this.last = signature;
    return changed;
  }
}

export class SweepInterval {
  private lastMs = Number.NEGATIVE_INFINITY;
  constructor(private readonly intervalMs: number) {}
  due(now: Date): boolean {
    if (now.getTime() - this.lastMs < this.intervalMs) return false;
    this.lastMs = now.getTime();
    return true;
  }
}

export const WORK_CONDITION_PREFIX = 'wfc:';

interface Reminder {
  messageId: string;
  item: string;
  condition: string;
  check: ConditionCheck;
  token: string;
  target: ApprovalTarget;
  label?: string;
  asking?: string;
  reported?: boolean;
  round?: number;
}
interface ReminderState {
  reminded: Record<string, Reminder>;
}
export interface ConditionReminderDependencies {
  capabilities: Pick<HostExtensionCapabilities, 'messages'>;
  openStore(): WorkStore | null;
  target(): ApprovalTarget | null;
  stateFile(): string;
  isAdmin?(userId: string): boolean;
  itemUrl?(id: string): string | null;
  deployed(item: WorkItem): boolean;
  now?(): number;
}

export function conditionLabel(condition: Pick<AcceptanceCondition, 'label'>): string {
  return condition.label?.trim() || noticeCopy.confirm.genericLabel;
}

const copy = noticeCopy.confirm;

function callbackData(token: string, action: 'y' | 'n'): string {
  return `${WORK_CONDITION_PREFIX}${token}:${action}`;
}

export function renderConditionReminder(condition: AcceptanceCondition, token: string, url: string | null = null) {
  return renderPlainNotice({
    headline: copy.headline(conditionLabel(condition)),
    body: [condition.text],
    buttons: [
      [
        { text: copy.ok, callbackData: callbackData(token, 'y') },
        { text: copy.problem, callbackData: callbackData(token, 'n') },
      ],
      [{ text: copy.details, url: url ?? undefined }],
    ],
  });
}

export function dueConditions(
  items: WorkItem[],
  now: number,
): Array<{ item: WorkItem; condition: AcceptanceCondition }> {
  return items
    .filter((item) => item.kind !== 'mainline' && item.status === 'follow-up' && !item.pause)
    .flatMap((item) =>
      openConditions(item, 'user')
        .filter((condition) => isDue(condition, now))
        .map((condition) => ({ item, condition })),
    );
}

export function reportConditionProblem(
  store: Pick<WorkStore, 'get' | 'pause'>,
  itemId: string,
  conditionId: string,
  reason: string,
  by: string,
): WorkItem {
  const { item } = store.get(itemId);
  if (!openConditions(item, 'user').some((condition) => condition.id === conditionId))
    throw new Error(`Item ${itemId} has no open user condition ${conditionId}`);
  return store.pause(itemId, {
    kind: 'waiting-external',
    reason: copy.pauseReason(Array.from(reason.trim()).slice(0, 1500).join('')),
    by,
  });
}

function reminderKey(item: string, condition: string): string {
  return `${item}:${condition}`;
}

export class ConditionReminders {
  private state: ReminderState | null = null;
  constructor(private readonly deps: ConditionReminderDependencies) {}
  private load(): ReminderState {
    if (!this.state) {
      const file = this.deps.stateFile();
      const saved = fs.existsSync(file)
        ? (JSON.parse(fs.readFileSync(file, 'utf8')) as ReminderState)
        : { reminded: {} };
      if (!saved?.reminded || typeof saved.reminded !== 'object') throw new Error('Invalid condition reminder state');
      this.state = {
        reminded: Object.fromEntries(
          Object.values(saved.reminded).map((reminder) => [reminderKey(reminder.item, reminder.condition), reminder]),
        ),
      };
    }
    return this.state;
  }
  private save(): void {
    const file = this.deps.stateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.load()), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  private content(item: WorkItem, condition: AcceptanceCondition, reminder: Reminder): string {
    return JSON.stringify(renderConditionReminder(condition, reminder.token, this.deps.itemUrl?.(item.id) ?? null));
  }
  sync(): void {
    const store = this.deps.openStore();
    if (!store) return;
    try {
      const now = this.deps.now?.() ?? Date.now();
      const state = this.load();
      const key = (entry: { item: WorkItem; condition: AcceptanceCondition }) =>
        reminderKey(entry.item.id, entry.condition.id);
      const pending = new Map(
        dueConditions(store.list({ status: 'follow-up' }), now)
          .filter((entry) => state.reminded[key(entry)] || this.deps.deployed(entry.item))
          .map((entry) => [key(entry), entry]),
      );
      let changed = false;
      const target = pending.size ? this.deps.target() : null;
      for (const [entryKey, entry] of pending) {
        const existing = state.reminded[entryKey];
        if (existing?.reported) {
          if (!target) continue;
          const round = (existing.round ?? 0) + 1;
          Object.assign(existing, {
            messageId: `work-condition-due:${entryKey}:r${round}`,
            token: createHash('sha256').update(`${entryKey}:r${round}`).digest('hex').slice(0, 16),
            round,
            target,
          });
          delete existing.reported;
          delete existing.asking;
          changed = true;
          continue;
        }
        if (existing || !target) continue;
        state.reminded[entryKey] = {
          messageId: `work-condition-due:${entryKey}`,
          item: entry.item.id,
          condition: entry.condition.id,
          check: entry.condition.check,
          label: conditionLabel(entry.condition),
          token: createHash('sha256').update(entryKey).digest('hex').slice(0, 16),
          target,
        };
        changed = true;
      }
      if (changed) this.save();
      for (const [entryKey, reminder] of Object.entries(state.reminded)) {
        const { agentGroupId, sessionId, ...route } = reminder.target;
        if (reminder.check !== 'user') {
          this.deps.capabilities.messages.cancel(agentGroupId, sessionId, reminder.messageId, 'no longer sent');
          delete state.reminded[entryKey];
          this.save();
          continue;
        }
        const entry = pending.get(entryKey);
        if (entry) {
          if (reminder.reported) continue;
          if (!this.deps.capabilities.messages.queued(agentGroupId, sessionId, reminder.messageId))
            this.deps.capabilities.messages.send(agentGroupId, sessionId, {
              id: reminder.messageId,
              kind: 'chat',
              ...route,
              content: this.content(entry.item, entry.condition, reminder),
            });
          continue;
        }
        const { item } = store.get(reminder.item);
        if (
          !reminder.reported &&
          reminder.check === 'user' &&
          item.pause?.reason?.startsWith(copy.pauseReason('')) &&
          openConditions(item, 'user').some((c) => c.id === reminder.condition)
        ) {
          this.markReported(reminder, true);
          continue;
        }
        if (!isTerminal(item.status) && openConditions(item, 'user').some((c) => c.id === reminder.condition)) continue;
        if (!this.retire(reminder)) continue;
        delete state.reminded[entryKey];
        this.save();
      }
    } finally {
      store.close();
    }
  }
  private markReported(reminder: Reminder, save: boolean): void {
    delete reminder.asking;
    reminder.reported = true;
    if (save) this.save();
    this.editReminder(reminder, 'reported', { headline: copy.recordedHeadline, body: [copy.recordedBody] });
  }
  private editReminder(reminder: Reminder, suffix: string, notice: Parameters<typeof renderPlainNotice>[0]): void {
    const { agentGroupId, sessionId, ...route } = reminder.target;
    const messages = this.deps.capabilities.messages;
    const [receipt] = messages.receipt(agentGroupId, sessionId, [reminder.messageId]);
    if (!receipt?.platformMessageId) {
      if (suffix === 'reported') messages.cancel(agentGroupId, sessionId, reminder.messageId, 'problem reported');
      return;
    }
    messages.send(agentGroupId, sessionId, {
      id: `${reminder.messageId}:edit:${suffix}`,
      kind: 'chat',
      ...route,
      content: JSON.stringify({
        ...renderPlainNotice(notice),
        operation: 'edit',
        messageId: receipt.platformMessageId,
      }),
    });
  }
  private retire(reminder: Reminder): boolean {
    const { agentGroupId, sessionId, ...route } = reminder.target;
    const messages = this.deps.capabilities.messages;
    const [receipt] = messages.receipt(agentGroupId, sessionId, [reminder.messageId]);
    if (receipt?.status === 'delivered' && receipt.platformMessageId) {
      const editId = `${reminder.messageId}:edit:closed`;
      if (!messages.queued(agentGroupId, sessionId, editId))
        messages.send(agentGroupId, sessionId, {
          id: editId,
          kind: 'chat',
          ...route,
          content: JSON.stringify({
            ...renderPlainNotice({ headline: copy.handled(reminder.label ?? copy.genericLabel) }),
            operation: 'edit',
            messageId: receipt.platformMessageId,
          }),
        });
      return messages.receipt(agentGroupId, sessionId, [editId])[0]?.status === 'delivered';
    }
    return messages.cancel(agentGroupId, sessionId, reminder.messageId, 'condition no longer open') === 'cancelled';
  }
  async callback(ctx: ChannelCallbackContext): Promise<void> {
    const match = /^wfc:([a-f0-9]{16}):(y|n)$/.exec(ctx.callback.data);
    if (!match) return;
    const userId = `telegram:${ctx.callback.from.id}`;
    const platformId = `telegram:${ctx.callback.message.chat.id}`;
    const threadId =
      ctx.callback.message.message_thread_id === undefined ? null : String(ctx.callback.message.message_thread_id);
    const target = this.deps.target();
    if (
      !/^telegram:\d+$/.test(userId) ||
      !this.deps.isAdmin?.(userId) ||
      !target ||
      target.platformId !== platformId ||
      !sameThread(target.threadId, threadId, platformId)
    ) {
      await ctx.toast(copy.notAdmin, true);
      return;
    }
    const reminder = Object.values(this.load().reminded).find((entry) => entry.token === match[1]);
    const [receipt] = reminder
      ? this.deps.capabilities.messages.receipt(reminder.target.agentGroupId, reminder.target.sessionId, [
          reminder.messageId,
        ])
      : [];
    if (
      !reminder ||
      reminder.check !== 'user' ||
      reminder.reported ||
      Number(receipt?.platformMessageId?.split(':').at(-1)) !== ctx.callback.message.message_id
    ) {
      await ctx.toast(copy.staleToast, true);
      return;
    }
    const store = this.deps.openStore();
    if (!store) {
      await ctx.toast(copy.retry, true);
      return;
    }
    try {
      if (match[2] === 'n') {
        await this.askWhatIsWrong(ctx, store, reminder, userId);
        return;
      }
      const confirmed = (() => {
        try {
          store.confirmCondition(reminder.item, reminder.condition, userId, {
            channel: 'telegram',
            userId,
            chatId: ctx.callback.message.chat.id,
            messageId: ctx.callback.message.message_id,
            callbackId: ctx.callback.id,
          });
          return true;
        } catch {
          return false;
        }
      })();
      delete reminder.asking;
      await ctx.replaceKeyboard({ inline_keyboard: [] }, confirmed ? copy.confirmedToast : copy.alreadyHandled);
    } finally {
      store.close();
    }
    this.sync();
  }
  private async askWhatIsWrong(ctx: ChannelCallbackContext, store: WorkStore, reminder: Reminder, userId: string) {
    const { item } = store.get(reminder.item);
    if (
      isTerminal(item.status) ||
      item.pause ||
      !openConditions(item, 'user').some((condition) => condition.id === reminder.condition)
    ) {
      await ctx.replaceKeyboard({ inline_keyboard: [] }, copy.alreadyHandled);
      return;
    }
    if (!ctx.editMessageText) {
      await ctx.toast(copy.retry, true);
      return;
    }
    const url = this.deps.itemUrl?.(reminder.item) ?? null;
    const edit = renderPlainNoticeEdit({
      headline: copy.askHeadline,
      body: [copy.askBody],
      buttons: [
        [{ text: copy.ok, callbackData: callbackData(reminder.token, 'y') }],
        [{ text: copy.details, url: url ?? undefined }],
      ],
    });
    reminder.asking = userId;
    this.save();
    await ctx.editMessageText({
      chat_id: ctx.callback.message.chat.id,
      message_id: ctx.callback.message.message_id,
      ...edit,
    });
    await ctx.toast(copy.askToast);
  }
  async interceptReply(ctx: InboundInterceptorContext): Promise<InboundInterceptorResult> {
    const quoted = ctx.quotedPlatformMessageId?.split(':').at(-1);
    const userId = ctx.userId ?? '';
    const reason = ctx.text.trim();
    if (ctx.branch !== 'reply-target' || !quoted || !reason || ctx.event.channelType !== 'telegram')
      return { handled: false };
    const reminder = Object.values(this.load().reminded).find((entry) => {
      if (entry.asking !== userId || entry.reported) return false;
      const [receipt] = this.deps.capabilities.messages.receipt(entry.target.agentGroupId, entry.target.sessionId, [
        entry.messageId,
      ]);
      return (
        receipt?.platformMessageId?.split(':').at(-1) === quoted &&
        entry.target.platformId === ctx.event.platformId &&
        entry.target.sessionId === ctx.session.id
      );
    });
    if (!reminder || !this.deps.isAdmin?.(userId)) return { handled: false };
    const store = this.deps.openStore();
    if (!store) return { handled: false };
    let recorded = false;
    try {
      reportConditionProblem(store, reminder.item, reminder.condition, reason, userId);
      recorded = true;
    } catch {
    } finally {
      store.close();
    }
    if (recorded) this.markReported(reminder, true);
    else this.editReminder(reminder, 'failed', { headline: copy.recordFailed });
    return { handled: true };
  }
}

function sameThread(a: string | null, b: string | null, platformId: string): boolean {
  const normalize = (value: string | null) =>
    value === null || value === platformId ? null : value.startsWith('telegram:') ? value : `${platformId}:${value}`;
  return normalize(a) === normalize(b);
}
