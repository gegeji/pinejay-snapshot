import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import { log } from '../../shared/log.js';
import { getAllIssueAcks } from '../../shared/db/issue-acks.js';
import { getEvidenceContract, type RuntimeEventSeverity } from '../../shared/contracts/shared/runtime-event-kinds.js';
import { runtimeEventsWriteGeneration, type RuntimeEventRow } from '../../shared/db/runtime-events.js';
import { message, type MessageRef } from '../../shared/i18n/messages.js';
import { classifyMcpToolFailure } from './issue-signature.js';
import {
  detailText,
  failureClass,
  issueKey,
  issueSignature,
  kindOfRetiredIssueKey,
  splitsRetiredKind,
  seriesFamily,
} from './issue-signature.js';
import { findEventById, rowToEventView } from './query-events.js';
import {
  successOnlyOwner,
  getRecoveryEntry,
  recoveryEntries,
  type RecoveryDimension,
  type RecoverySignal,
} from './recovery-registry.js';
import type { EventView, IssueGroupView, IssueOutcomeLink, IssuesResponse, IssueStageView } from './types-v2.js';

const MAX_SCAN_ROWS = 20_000;
const SCAN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_EXPIRE_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const TASK_TERMINAL_KINDS = new Set(['agent.sdk-error', 'container.exited', 'schedule.task-failed-after-max-retries']);
const SEVERITY_RANK: Record<RuntimeEventSeverity, number> = { info: 0, warn: 1, error: 2, critical: 3 };
function isBespokeRecoveryKind(kind: string): boolean {
  return kind === 'agent.review-fork-failed' || kind.startsWith('delivery.');
}

interface IssueQuery {
  sessionId?: string;
  agentGroupId?: string;
  taskId?: string;
  states?: Array<IssueGroupView['state']>;
  owners?: string[];
  limit?: number;
}

interface IssueCopy {
  title: string;
  diagnosis: string;
  impact: string | null;
  recommendation: string | null;
  titleMessage?: MessageRef;
  diagnosisMessage?: MessageRef;
  impactMessage?: MessageRef;
  recommendationMessage?: MessageRef;
}

interface CopyMessage {
  text: string;
  message: MessageRef;
}
type CopyValue = string | CopyMessage;

function copyMessage(text: string, reference: MessageRef): CopyMessage {
  return { text, message: reference };
}

function copyText(value: CopyValue): string;
function copyText(value: CopyValue | null): string | null;
function copyText(value: CopyValue | null): string | null {
  return value !== null && typeof value === 'object' ? value.text : value;
}

function withCopyMessages(fields: {
  title: CopyValue;
  diagnosis: CopyValue;
  impact: CopyValue | null;
  recommendation: CopyValue | null;
}): IssueCopy {
  const copy: IssueCopy = {
    title: copyText(fields.title),
    diagnosis: copyText(fields.diagnosis),
    impact: copyText(fields.impact),
    recommendation: copyText(fields.recommendation),
  };
  for (const field of ['title', 'diagnosis', 'impact', 'recommendation'] as const) {
    const value = fields[field];
    if (value !== null && typeof value === 'object') copy[`${field}Message`] = value.message;
  }
  return copy;
}

export { issueKey, issueSignature };

function isVerifiedReviewOutcome(event: EventView): boolean {
  if (event.kind !== 'agent.review-fork-completed' || detailText(event, 'status') !== 'ok') return false;
  const verdict = detailText(event, 'verdict');
  if (verdict === 'changed') return Number(event.detail.appliedCount ?? 0) > 0;
  if (verdict === 'pending_approval') {
    const receipts = Array.isArray(event.detail.approvalReceiptIds) ? event.detail.approvalReceiptIds : [];
    return Number(event.detail.stagedCount ?? 0) > 0 && receipts.some((value) => typeof value === 'string' && value);
  }
  return (verdict === 'no_change' || verdict === 'suggest') && Boolean(detailText(event, 'reason'));
}

function providerLabel(provider: string): string {
  if (!provider || provider === 'unknown') return '模型服务';
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  if (provider === 'gemini') return 'Gemini';
  return provider;
}

function explicitFailureClassification(event: EventView): string | null {
  for (const field of ['classification', 'failureClass', 'errorClass'] as const) {
    const value = event.detail[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

const REVIEW_FORK_CLASSIFICATION_LABEL: Record<string, string> = {
  auth: '鉴权失败',
  timeout: '超时',
  'rate-limit': '限流',
  runtime: '运行时错误',
};

function reviewForkTitleSuffix(event: EventView, includeProvider: boolean): string | null {
  const classification = explicitFailureClassification(event);
  const classificationLabel = classification ? REVIEW_FORK_CLASSIFICATION_LABEL[classification] : null;
  const provider = detailText(event, 'provider');
  const facts = [includeProvider && provider ? provider : null, classificationLabel].filter((value): value is string =>
    Boolean(value),
  );
  return facts.length > 0 ? `（${facts.join('，')}）` : null;
}

function reviewForkTitleMessage(
  event: EventView,
  includeProvider: boolean,
  legacyTitle: string,
): MessageRef | undefined {
  const provider = includeProvider ? detailText(event, 'provider') : null;
  const classification = explicitFailureClassification(event);
  const expectedBase = classification === 'auth' ? '复盘无法启动' : '复盘执行失败';
  if (!legacyTitle.startsWith(expectedBase)) return undefined;
  switch (classification) {
    case 'auth':
      return provider
        ? message('problemCopy.reviewFork.disambiguated.authProvider', { provider })
        : message('problemCopy.reviewFork.disambiguated.auth', {});
    case 'timeout':
      return provider
        ? message('problemCopy.reviewFork.disambiguated.timeoutProvider', { provider })
        : message('problemCopy.reviewFork.disambiguated.timeout', {});
    case 'rate-limit':
      return provider
        ? message('problemCopy.reviewFork.disambiguated.rateLimitProvider', { provider })
        : message('problemCopy.reviewFork.disambiguated.rateLimit', {});
    case 'runtime':
      return provider
        ? message('problemCopy.reviewFork.disambiguated.runtimeProvider', { provider })
        : message('problemCopy.reviewFork.disambiguated.runtime', {});
    default:
      return provider ? message('problemCopy.reviewFork.disambiguated.provider', { provider }) : undefined;
  }
}

function evidenceField(event: EventView, field: string): unknown {
  if (field in event.detail) return event.detail[field];
  switch (field) {
    case 'agentGroupId':
      return event.agentGroupId;
    case 'sessionId':
      return event.sessionId;
    case 'taskId':
      return event.taskId;
    default:
      return undefined;
  }
}

function machineValue(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function machineSlot(event: EventView, fields: readonly string[], bareSingleValue = false): string | null {
  const parts = fields.flatMap((field) => {
    const value = machineValue(evidenceField(event, field));
    return value === null ? [] : [{ field, value }];
  });
  if (parts.length === 0) return null;
  if (bareSingleValue && parts.length === 1) return parts[0].value;
  return parts.map(({ field, value }) => `${field}=${value}`).join(' ');
}

function shortId(value: string): string {
  return value.split('-').at(-1) ?? value;
}

function channelLabel(channelType: string | null): string {
  if (channelType === 'wechat') return '微信';
  if (channelType === 'telegram') return 'Telegram';
  if (channelType === 'whatsapp') return 'WhatsApp';
  return channelType || '目标渠道';
}

function executionFor(event: EventView, contract: ReturnType<typeof getEvidenceContract>) {
  const fields = contract?.context ?? [];
  const messageId = detailText(event, 'messageId');
  const incarnationId = detailText(event, 'incarnationId');
  const pin = detailText(event, 'pin');
  if (event.kind.startsWith('delivery.') && messageId) {
    const channel = detailText(event, 'channelType') || null;
    const id = shortId(messageId);
    return {
      value: `向${channelLabel(channel)}用户 ${id} 投递消息`,
      tooltip: messageId,
      message:
        channel === 'telegram'
          ? message('problemCopy.evidence.execution.deliveryTelegram', { id })
          : channel === 'wechat'
            ? message('problemCopy.evidence.execution.deliveryWechat', { id })
            : channel === 'whatsapp'
              ? message('problemCopy.evidence.execution.deliveryWhatsApp', { id })
              : channel
                ? message('problemCopy.evidence.execution.delivery', { channel, id })
                : message('problemCopy.evidence.execution.deliveryUnspecified', { id }),
    };
  }
  if (event.kind.startsWith('container.') && incarnationId) {
    const id = shortId(incarnationId);
    return {
      value: `运行容器 ${id}`,
      tooltip: incarnationId,
      message: message('problemCopy.evidence.execution.container', { id }),
    };
  }
  if (event.kind === 'agent.review-fork-failed' && pin) {
    const provider = detailText(event, 'provider');
    const id = shortId(pin);
    return {
      value: `复盘运行 ${id}${provider ? `（${provider}）` : ''}`,
      tooltip: pin,
      message: provider
        ? message('problemCopy.evidence.execution.reviewFork', { id, provider })
        : message('problemCopy.evidence.execution.reviewForkGeneric', { id }),
    };
  }
  if (event.kind === 'observability.snapshot-parse-error') {
    const source = detailText(event, 'source');
    return {
      value: source === 'inbound' ? '读取入站快照' : '读取运行快照',
      tooltip: null,
      message: message(
        source === 'inbound'
          ? 'problemCopy.evidence.execution.snapshotInbound'
          : 'problemCopy.evidence.execution.snapshotRuntime',
        {},
      ),
    };
  }
  return { value: machineSlot(event, fields), tooltip: null };
}

function deliveryCauseLines(summary: string): string[] {
  return summary
    .split(/;\s+(?=(?:caused by |\+\s*))/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function displayCauseLine(line: string): string {
  return line.replace(/^(?:caused by |\+\s*)/, '');
}

function deliveryRootCause(summary: string): string {
  const lines = deliveryCauseLines(summary);
  const aggregateBranch = lines.find((line) => /^\+\s*/.test(line) && /(?:\bcode=|\b(?:E[A-Z_]+|UND_ERR_))/.test(line));
  return displayCauseLine(aggregateBranch ?? lines.at(-1) ?? summary);
}

function evidenceFor(event: EventView) {
  const contract = getEvidenceContract(event.kind);
  if (!contract)
    return {
      raw: null,
      execution: null,
      executionMessage: undefined,
      executionTooltip: null,
      magnitude: null,
      causeChain: [],
    };
  const errorMessage = machineValue(evidenceField(event, 'errorMessage'));
  const causeChain = event.kind === 'delivery.retry-scheduled' && errorMessage ? deliveryCauseLines(errorMessage) : [];
  const execution = executionFor(event, contract);
  return {
    raw:
      event.kind === 'delivery.retry-scheduled' && errorMessage
        ? deliveryRootCause(errorMessage)
        : machineSlot(event, contract.error, true),
    execution: execution.value,
    executionMessage: execution.message,
    executionTooltip: execution.tooltip,
    magnitude: machineSlot(event, contract.magnitude),
    causeChain,
  };
}

function occurrenceCountsByAgentGroup(events: EventView[]) {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (!event.agentGroupId) continue;
    counts.set(event.agentGroupId, (counts.get(event.agentGroupId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([agentGroupId, occurrenceCount]) => ({ agentGroupId, occurrenceCount }))
    .sort((a, b) => b.occurrenceCount - a.occurrenceCount || a.agentGroupId.localeCompare(b.agentGroupId));
}

const CONTAINER_KILLED_COPY: Record<string, CopyMessage> = {
  'absolute-ceiling': copyMessage(
    '容器被终止：运行时间超过绝对上限',
    message('problemCopy.containerKilled.title.absolute-ceiling', {}),
  ),
  'claim-stuck': copyMessage(
    '容器被终止：任务占用状态长时间没有推进',
    message('problemCopy.containerKilled.title.claim-stuck', {}),
  ),
  'idle-ceiling': copyMessage(
    '容器被终止：容器长时间没有活动',
    message('problemCopy.containerKilled.title.idle-ceiling', {}),
  ),
  manual: copyMessage(
    '容器被终止：操作者或系统执行了手动停止',
    message('problemCopy.containerKilled.title.manual', {}),
  ),
};

const SDK_ERROR_CLASSIFICATION_LABEL: Record<string, CopyMessage> = {
  quota: copyMessage('模型账户额度不足', message('problemCopy.sdkDiagnosis.quota', {})),
  'rate-limit': copyMessage('模型服务触发速率限制', message('problemCopy.sdkDiagnosis.rate-limit', {})),
  capacity: copyMessage('模型服务容量已满', message('problemCopy.sdkDiagnosis.capacity', {})),
  network: copyMessage('模型服务网络连接失败', message('problemCopy.sdkDiagnosis.network', {})),
  auth: copyMessage('模型服务身份认证失败', message('problemCopy.sdkDiagnosis.auth', {})),
  'context-overflow': copyMessage(
    '当前上下文超过模型可处理范围',
    message('problemCopy.sdkDiagnosis.context-overflow', {}),
  ),
  'client-error': copyMessage('模型请求参数或客户端状态无效', message('problemCopy.sdkDiagnosis.client-error', {})),
  unknown: copyMessage('模型请求发生未分类错误', message('problemCopy.sdkDiagnosis.unknown', {})),
};

const ROUTING_DROPPED_REASON_LABEL: Record<string, CopyMessage> = {
  'no-binding': copyMessage(
    '当前频道没有绑定可接收消息的智能体',
    message('problemCopy.routingDiagnosis.no-binding', {}),
  ),
  'denied-by-owner': copyMessage(
    '消息发送者没有通过所有者权限校验',
    message('problemCopy.routingDiagnosis.denied-by-owner', {}),
  ),
  'gate-filtered': copyMessage('消息被频道入口规则过滤', message('problemCopy.routingDiagnosis.gate-filtered', {})),
  'not-engaged': copyMessage(
    '当前对话没有进入 Agent 处理状态',
    message('problemCopy.routingDiagnosis.not-engaged', {}),
  ),
};

function streakTitleDetail(event: EventView): { seriesId: string; streakN: number | null } {
  return {
    seriesId: seriesFamily(detailText(event, 'seriesId') || '未命名系列'),
    streakN: typeof event.detail.streakN === 'number' ? event.detail.streakN : null,
  };
}

export const INSPECTOR_GROUP_ID = 'problem_inspector';

function copyFor(event: EventView): IssueCopy {
  if (event.kind === 'task.outcome' && event.detail.empty === true) {
    const seriesId = seriesFamily(detailText(event, 'seriesId') || '未命名系列');
    return withCopyMessages({
      title: copyMessage(
        `任务空跑：${seriesId}`,
        detailText(event, 'seriesId')
          ? message('problemCopy.taskEmpty.title.named', { seriesId: seriesId })
          : message('problemCopy.taskEmpty.title.unnamed', {}),
      ),
      diagnosis: copyMessage(
        '本轮任务运行完成，但没有产生任何可观察的结果（无文件变更、无消息、无外部调用）。',
        message('problemCopy.taskEmpty.diagnosis', {}),
      ),
      impact: copyMessage('这个系列既定的工作这一轮可能没有真正执行。', message('problemCopy.taskEmpty.impact', {})),
      recommendation: copyMessage(
        '检查该系列最近的运行日志，确认任务逻辑是否被正确触发。',
        message('problemCopy.taskEmpty.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'agent.no-message-blocks') {
    if (event.detail.turnClassification === 'task')
      return withCopyMessages({
        title: copyMessage('后台任务本轮没有产出可投递的消息', message('problemCopy.noMessageTask.title', {})),
        diagnosis: copyMessage(
          '该任务回合已经结束，没有可投递消息。',
          message('problemCopy.noMessageTask.diagnosis', {}),
        ),
        impact: copyMessage('仅记录本轮任务输出。', message('problemCopy.noMessageTask.impact', {})),
        recommendation: copyMessage(
          '查看任务结果和执行记录，确认是否产生预期结果；如有聊天等待，查看聊天阻塞问题。',
          message('problemCopy.noMessageTask.recommendation', {}),
        ),
      });
    return withCopyMessages({
      title:
        event.detail.turnClassification === 'chat'
          ? copyMessage('回合结束但没有回复发出', message('problemCopy.noMessage.title.chat', {}))
          : copyMessage('Agent 输出未生成任何消息', message('problemCopy.noMessage.title.other', {})),
      diagnosis: copyMessage(
        'Agent 产生了文本结果，但没有匹配到可投递的消息块，也没有可用的兜底投递渠道。',
        message('problemCopy.noMessage.diagnosis', {}),
      ),
      impact: copyMessage(
        '这一轮的回复内容被丢弃，对方没有收到任何回复。',
        message('problemCopy.noMessage.impact', {}),
      ),
      recommendation: copyMessage(
        '检查该会话的目的地配置与提示词模板，确认为何没有产生消息块。',
        message('problemCopy.noMessage.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'group-config.tool-mention-gap') {
    const missing = event.detail.missingTools;
    const tools = (Array.isArray(missing) ? missing.filter((tool) => typeof tool === 'string') : []).join(', ');
    const group = event.agentGroupId || 'host';
    return withCopyMessages({
      title: copyMessage(
        `说明提到了名单里没有的工具：${tools}`,
        message('problemCopy.toolMentionGap.title', { tools: tools }),
      ),
      diagnosis: copyMessage(
        `组 ${group} 的说明里写到了这些工具，但它的工具名单里没有。`,
        message('problemCopy.toolMentionGap.diagnosis', { group: group }),
      ),
      impact: copyMessage(
        'Agent 照说明去用这些工具时，调用会被拒绝。',
        message('problemCopy.toolMentionGap.impact', {}),
      ),
      recommendation: copyMessage(
        '需要就在组配置里加上这些工具，不需要就改掉提到它们的说明；下次启动时一致就会自动解除。',
        message('problemCopy.toolMentionGap.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'agent.mcp-tool-not-selected') {
    const tool = detailText(event, 'tool');
    const group = event.agentGroupId || 'host';
    return withCopyMessages({
      title: copyMessage(
        `调用了名单里没有的工具：${tool}`,
        message('problemCopy.toolNotSelected.title', { tool: tool }),
      ),
      diagnosis: copyMessage(
        `组 ${group} 的 Agent 调用了工具名单之外的工具，调用被拒绝。`,
        message('problemCopy.toolNotSelected.diagnosis', { group: group }),
      ),
      impact: copyMessage('这次调用没有执行。', message('problemCopy.toolNotSelected.impact', {})),
      recommendation: copyMessage(
        '需要就在组配置里加上这个工具，之后成功调用时会自动解除；不需要就不用处理。',
        message('problemCopy.toolNotSelected.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'agent.tool-guard-start-failed') {
    return withCopyMessages({
      title: copyMessage('工具保护启动失败', message('problemCopy.toolGuardStart.title', {})),
      diagnosis: copyMessage(
        '启动前无法确认工具调用保护已生效，所以这次没有启动 Agent。',
        message('problemCopy.toolGuardStart.diagnosis', {}),
      ),
      impact: copyMessage(
        '这条消息的回复会延迟，重试次数用完前系统会自动重试。',
        message('problemCopy.toolGuardStart.impact', {}),
      ),
      recommendation: copyMessage(
        '查看事件里每次尝试的失败原因，不需要检查模型凭据。',
        message('problemCopy.toolGuardStart.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'agent.outbound-write-degraded') {
    const inbound = event.detail.stage === 'inbound-seq-read';
    return withCopyMessages({
      title: inbound
        ? copyMessage('会话收件库读取失败', message('problemCopy.outboundWrite.title.inbound', {}))
        : copyMessage('会话出站库句柄失效', message('problemCopy.outboundWrite.title.outbound', {})),
      diagnosis: inbound
        ? copyMessage(
            '只读查询未成功，本条写入采用备用序号。',
            message('problemCopy.outboundWrite.diagnosis.inbound', {}),
          )
        : copyMessage(
            '原出站库句柄不可用，运行器已尝试重新打开。',
            message('problemCopy.outboundWrite.diagnosis.outbound', {}),
          ),
      impact:
        event.detail.recovered === true
          ? copyMessage(
              '本条消息已写入，但数据库访问曾发生异常。',
              message('problemCopy.outboundWrite.impact.recovered', {}),
            )
          : copyMessage('本条消息尚未确认写入。', message('problemCopy.outboundWrite.impact.unconfirmed', {})),
      recommendation: copyMessage(
        '检查原始数据库错误和后续读取验证，不要将写入保护成功当作数据库已经恢复。',
        message('problemCopy.outboundWrite.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'session.chat-blocked-by-task') {
    const waiting = typeof event.detail.queuedInboundCount === 'number' ? event.detail.queuedInboundCount : 0;
    const waitMs = typeof event.detail.oldestWaitMs === 'number' ? event.detail.oldestWaitMs : 0;
    const seconds = Math.floor(waitMs / 1000);
    const duration = seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
    return withCopyMessages({
      title: copyMessage(
        `聊天被后台任务阻塞：${waiting} 条消息最长已等 ${duration}`,
        seconds >= 60
          ? message('problemCopy.chatBlocked.titleMinutes', {
              waiting: waiting,
              minutes: Math.floor(seconds / 60),
              seconds: seconds % 60,
            })
          : message('problemCopy.chatBlocked.titleSeconds', { waiting: waiting, seconds: seconds }),
      ),
      diagnosis:
        event.detail.blockingTaskActive === false
          ? copyMessage(
              `后台任务已结束，但聊天队列尚未处理完；最早一条聊天已等待 ${Math.floor(waitMs / 1000)} 秒。`,
              message('problemCopy.chatBlocked.diagnosis.taskEnded', { seconds: Math.floor(waitMs / 1000) }),
            )
          : copyMessage(
              `后台任务仍在占用该会话；最早一条聊天已等待 ${Math.floor(waitMs / 1000)} 秒。`,
              message('problemCopy.chatBlocked.diagnosis.taskActive', { seconds: Math.floor(waitMs / 1000) }),
            ),
      impact: copyMessage('等待中的聊天尚未获得回复。', message('problemCopy.chatBlocked.impact', {})),
      recommendation: copyMessage(
        '等待任务结束并确认消息恢复投递；持续阻塞时检查该任务执行记录。',
        message('problemCopy.chatBlocked.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'agent.unknown-destination') {
    const toName = detailText(event, 'toName') || '未知目的地';
    return withCopyMessages({
      title: copyMessage(
        `消息目的地未注册：${toName}`,
        detailText(event, 'toName')
          ? message('problemCopy.unknownDestination.title', { toName: toName })
          : message('problemCopy.unknownDestination.titleUnknown', {}),
      ),
      diagnosis: copyMessage(
        'Agent 试图把一段消息发给一个不在路由配置里的目的地名。',
        message('problemCopy.unknownDestination.diagnosis', {}),
      ),
      impact: copyMessage(
        '这段消息内容被丢弃，没有送达任何渠道。',
        message('problemCopy.unknownDestination.impact', {}),
      ),
      recommendation: copyMessage(
        '确认该目的地名是路由配置漂移（已删除/改名）还是模型幻觉。',
        message('problemCopy.unknownDestination.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'observability.accept-probe-failed') {
    const portName = detailText(event, 'portName') || '未知端口';
    return withCopyMessages({
      title: copyMessage(
        `主机端口自检失败：${portName}`,
        detailText(event, 'portName')
          ? message('problemCopy.acceptProbe.title', { portName: portName })
          : message('problemCopy.acceptProbe.titleUnknown', {}),
      ),
      diagnosis: copyMessage(
        '主机对自己的 HTTP 监听端口连续探活失败，accept 路径可能已经卡死。',
        message('problemCopy.acceptProbe.diagnosis', {}),
      ),
      impact: copyMessage(
        '该端口可能无法再接受新连接，影响随端口用途扩大。',
        message('problemCopy.acceptProbe.impact', {}),
      ),
      recommendation: copyMessage(
        '检查连接数/文件描述符是否耗尽，必要时重启主机进程。',
        message('problemCopy.acceptProbe.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'container.killed') {
    const reason = detailText(event, 'reason');
    return withCopyMessages({
      title:
        CONTAINER_KILLED_COPY[reason] ??
        copyMessage('容器被终止：未知原因', message('problemCopy.containerKilled.title.unknown', {})),
      diagnosis: copyMessage('Host 主动终止了这个会话容器。', message('problemCopy.containerKilled.diagnosis', {})),
      impact: copyMessage('容器内尚未完成的当前步骤已经中断。', message('problemCopy.containerKilled.impact', {})),
      recommendation:
        reason === 'manual'
          ? copyMessage(
              '若仍需继续，请重新启动相关任务。',
              message('problemCopy.containerKilled.recommendation.manual', {}),
            )
          : copyMessage(
              '先检查任务是否卡住，再重新运行。',
              message('problemCopy.containerKilled.recommendation.automatic', {}),
            ),
    });
  }
  if (event.kind === 'container.exited') {
    const oom = event.detail.oomSuspected === true;
    const code = event.detail.code;
    const deliberate = !oom && (code === 0 || Boolean(detailText(event, 'reason')));
    return withCopyMessages({
      title: oom
        ? copyMessage('容器疑似因内存不足退出', message('problemCopy.containerExited.title.oom', {}))
        : deliberate
          ? copyMessage('容器已按计划停止', message('problemCopy.containerExited.title.planned', {}))
          : copyMessage(
              `容器异常退出（退出码 ${String(code ?? '未知')}）`,
              code == null
                ? message('problemCopy.containerExited.title.unexpectedUnknown', {})
                : message('problemCopy.containerExited.title.unexpected', { code: String(code) }),
            ),
      diagnosis: oom
        ? copyMessage(
            '容器以宿主没有主动发出的信号退出，退出码指向资源耗尽。',
            message('problemCopy.containerExited.diagnosis.oom', {}),
          )
        : deliberate
          ? copyMessage(
              'Host 主动结束了这个容器，不代表 Agent 自身崩溃。',
              message('problemCopy.containerExited.diagnosis.planned', {}),
            )
          : copyMessage(
              '容器在没有被主机主动终止的情况下结束。',
              message('problemCopy.containerExited.diagnosis.unexpected', {}),
            ),
      impact: deliberate
        ? copyMessage(
            '容器内当前进程已经结束，后续任务会按需重新启动。',
            message('problemCopy.containerExited.impact.planned', {}),
          )
        : copyMessage(
            '容器内尚未完成的当前步骤可能中断。',
            message('problemCopy.containerExited.impact.unexpected', {}),
          ),
      recommendation: oom
        ? copyMessage(
            '检查容器内存占用与并发查询，再重新运行受影响任务。',
            message('problemCopy.containerExited.recommendation.oom', {}),
          )
        : deliberate
          ? null
          : copyMessage(
              '结合本会话最近的 Agent 错误确认退出原因，再决定是否重试。',
              message('problemCopy.containerExited.recommendation.unexpected', {}),
            ),
    });
  }
  if (event.kind === 'agent.sdk-error') {
    const classification = detailText(event, 'classification') || 'unknown';
    return withCopyMessages({
      title: copyMessage(
        `模型服务调用异常：${classification}`,
        message('problemCopy.sdkError.title', { classification: classification }),
      ),
      diagnosis:
        SDK_ERROR_CLASSIFICATION_LABEL[classification] ??
        copyMessage('模型服务没有返回可用响应。', message('problemCopy.sdkError.diagnosis', {})),
      impact: copyMessage(
        '本次模型请求遇到错误；查看回合后续记录，确认是否产生回复或任务结果。',
        message('problemCopy.sdkError.impact', {}),
      ),
      recommendation:
        classification === 'rate-limit'
          ? copyMessage('等待限制窗口恢复后重试。', message('problemCopy.sdkError.recommendation.rateLimit', {}))
          : classification === 'capacity'
            ? copyMessage(
                '上游模型已满，等待其恢复或改用其他模型；定时任务会自动按更长的间隔重试。',
                message('problemCopy.sdkError.recommendation.capacity', {}),
              )
            : classification === 'auth'
              ? copyMessage('更新模型服务登录或凭据后重试。', message('problemCopy.sdkError.recommendation.auth', {}))
              : copyMessage(
                  '根据技术诊断修复请求或服务状态后重试。',
                  message('problemCopy.sdkError.recommendation.other', {}),
                ),
    });
  }
  if (event.kind === 'delivery.retry-scheduled') {
    return withCopyMessages({
      title: copyMessage('消息投递失败，正在重试', message('problemCopy.deliveryRetry.title', {})),
      diagnosis: copyMessage(
        '这次发送遇到暂时性故障，系统会按退避策略再次发送。',
        message('problemCopy.deliveryRetry.diagnosis', {}),
      ),
      impact: copyMessage('收件人尚未收到这条消息，送达会有延迟。', message('problemCopy.deliveryRetry.impact', {})),
      recommendation: copyMessage(
        '先等待自动重试；若持续失败，再检查对应频道连接与凭据。',
        message('problemCopy.deliveryRetry.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'observability.snapshot-parse-error') {
    const source = detailText(event, 'source');
    return withCopyMessages({
      title:
        source === 'inbound'
          ? copyMessage('快照解析失败：会话收件库无法打开', message('problemCopy.snapshotParse.title.inbound', {}))
          : copyMessage('运行快照解析失败', message('problemCopy.snapshotParse.title.other', {})),
      diagnosis: copyMessage(
        '运行面板读取已保存的会话快照时，无法解析其中一项运行时记录。',
        message('problemCopy.snapshotParse.diagnosis', {}),
      ),
      impact: copyMessage(
        '这一次快照中的部分会话上下文不可用，但不会改写原始事件。',
        message('problemCopy.snapshotParse.impact', {}),
      ),
      recommendation: copyMessage(
        '查看原始错误并检查对应会话库或快照文件是否仍可读取。',
        message('problemCopy.snapshotParse.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'delivery.permanent-cancelled') {
    const attemptsExceeded = detailText(event, 'reason') === 'attempts-exceeded';
    return withCopyMessages({
      title: attemptsExceeded
        ? copyMessage('消息重试超限被放弃', message('problemCopy.deliveryCancelled.title.exhausted', {}))
        : copyMessage('消息发送已被放弃', message('problemCopy.deliveryCancelled.title.other', {})),
      diagnosis: attemptsExceeded
        ? copyMessage(
            '消息已用尽自动重试次数，投递循环不会再继续尝试。',
            message('problemCopy.deliveryCancelled.diagnosis.exhausted', {}),
          )
        : copyMessage(
            '发送故障被判定为不可自动恢复，继续重试不会解决当前问题。',
            message('problemCopy.deliveryCancelled.diagnosis.other', {}),
          ),
      impact: copyMessage('收件人没有收到这条消息。', message('problemCopy.deliveryCancelled.impact', {})),
      recommendation: copyMessage(
        '修复频道配置或权限后，从任务或事件详情手动重新发送。',
        message('problemCopy.deliveryCancelled.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'routing.dropped') {
    const reason = detailText(event, 'reason');
    return withCopyMessages({
      title:
        reason === 'gate-filtered'
          ? copyMessage('消息被权限网关拦截', message('problemCopy.routingDropped.title.filtered', {}))
          : copyMessage('收到的消息没有进入 Agent', message('problemCopy.routingDropped.title.other', {})),
      diagnosis:
        ROUTING_DROPPED_REASON_LABEL[reason] ??
        copyMessage('消息没有匹配到可执行的路由。', message('problemCopy.routingDropped.diagnosis', {})),
      impact: copyMessage(
        '这条消息没有创建 Agent 处理轮次，也不会产生回复。',
        message('problemCopy.routingDropped.impact', {}),
      ),
      recommendation: copyMessage(
        '检查频道绑定、所有者权限和入口规则后重新发送。',
        message('problemCopy.routingDropped.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'aggregator.silent-streak') {
    const { seriesId, streakN } = streakTitleDetail(event);
    return withCopyMessages({
      title: copyMessage(
        `任务连续空跑：${seriesId}`,
        detailText(event, 'seriesId')
          ? message('problemCopy.silentStreak.title.named', { seriesId: seriesId })
          : message('problemCopy.silentStreak.title.unnamed', {}),
      ),
      diagnosis: streakN
        ? copyMessage(
            `该系列最近 ${streakN} 次运行都没有产生任何可观察结果。`,
            message('problemCopy.silentStreak.diagnosis.count', { count: streakN }),
          )
        : copyMessage(
            '该系列最近几次运行都没有产生任何可观察结果。',
            message('problemCopy.silentStreak.diagnosis.unknownCount', {}),
          ),
      impact: copyMessage('这个系列既定的工作可能已经停止真正执行。', message('problemCopy.silentStreak.impact', {})),
      recommendation: copyMessage(
        '检查该系列最近几次运行为何持续无产出。',
        message('problemCopy.silentStreak.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'aggregator.error-streak') {
    const { seriesId, streakN } = streakTitleDetail(event);
    return withCopyMessages({
      title: copyMessage(
        `任务连续出错：${seriesId}`,
        detailText(event, 'seriesId')
          ? message('problemCopy.errorStreak.title.named', { seriesId: seriesId })
          : message('problemCopy.errorStreak.title.unnamed', {}),
      ),
      diagnosis: streakN
        ? copyMessage(
            `该系列最近 ${streakN} 次运行都以错误结束。`,
            message('problemCopy.errorStreak.diagnosis.count', { count: streakN }),
          )
        : copyMessage(
            '该系列最近几次运行都以错误结束。',
            message('problemCopy.errorStreak.diagnosis.unknownCount', {}),
          ),
      impact: copyMessage('这个系列既定的工作持续失败。', message('problemCopy.errorStreak.impact', {})),
      recommendation: copyMessage(
        '检查该系列最近几次运行的错误详情，确认是否为同一根因。',
        message('problemCopy.errorStreak.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'agent.review-fork-failed') {
    const provider = providerLabel(detailText(event, 'provider'));
    const auth = failureClass(event) === 'auth';
    const genericProvider = !detailText(event, 'provider') || detailText(event, 'provider') === 'unknown';
    return withCopyMessages({
      title: auth
        ? copyMessage('复盘无法启动', message('problemCopy.reviewFork.title.auth', {}))
        : copyMessage('复盘执行失败', message('problemCopy.reviewFork.title.other', {})),
      diagnosis: auth
        ? copyMessage(
            genericProvider ? '模型服务凭据已过期或不可用' : `${provider} 凭据已过期或不可用`,
            !detailText(event, 'provider') || detailText(event, 'provider') === 'unknown'
              ? message('problemCopy.reviewFork.diagnosis.authGeneric', {})
              : message('problemCopy.reviewFork.diagnosis.auth', { provider: provider }),
          )
        : copyMessage(
            genericProvider ? '模型服务的复盘执行失败' : `${provider} 复盘执行失败`,
            !detailText(event, 'provider') || detailText(event, 'provider') === 'unknown'
              ? message('problemCopy.reviewFork.diagnosis.otherGeneric', {})
              : message('problemCopy.reviewFork.diagnosis.other', { provider: provider }),
          ),
      impact: copyMessage('未产生复盘结果', message('problemCopy.reviewFork.impact', {})),
      recommendation: auth
        ? copyMessage(
            genericProvider ? '重新登录模型服务' : `重新登录 ${provider}`,
            !detailText(event, 'provider') || detailText(event, 'provider') === 'unknown'
              ? message('problemCopy.reviewFork.recommendation.authGeneric', {})
              : message('problemCopy.reviewFork.recommendation.auth', { provider: provider }),
          )
        : copyMessage('检查会话记录后重新发起复盘', message('problemCopy.reviewFork.recommendation.other', {})),
    });
  }
  if (event.kind === 'agent.mcp-tool-error') {
    const tool = detailText(event, 'tool');
    const failure = classifyMcpToolFailure(event.detail);
    const inputRejected = failure === 'input';
    return withCopyMessages({
      title: inputRejected
        ? copyMessage('Agent 提交被拒绝', message('problemCopy.toolCall.title.input', {}))
        : failure === 'service'
          ? copyMessage('工具服务不可用', message('problemCopy.toolCall.title.service', {}))
          : tool
            ? copyMessage(`${tool} 调用失败`, message('problemCopy.toolCall.title.named', { tool: tool }))
            : copyMessage('Agent 工具调用失败', message('problemCopy.toolCall.title.unnamed', {})),
      diagnosis: inputRejected
        ? copyMessage('这一次请求的参数或查询不符合工具契约', message('problemCopy.toolCall.diagnosis.input', {}))
        : failure === 'service'
          ? copyMessage('工具依赖的服务连接失败或不可达', message('problemCopy.toolCall.diagnosis.service', {}))
          : copyMessage('工具这一次没有返回可用结果', message('problemCopy.toolCall.diagnosis.operation', {})),
      impact: copyMessage(
        '本次调用未完成；同一智能体后续成功使用该工具时，问题会自动解除',
        message('problemCopy.toolCall.impact', {}),
      ),
      recommendation: inputRejected
        ? copyMessage(
            '按原始错误修正参数；query-sql 先读取 schema，再重试',
            message('problemCopy.toolCall.recommendation.input', {}),
          )
        : copyMessage(
            '检查工具依赖的服务状态与原始错误后重试',
            message('problemCopy.toolCall.recommendation.operation', {}),
          ),
    });
  }
  if (event.kind === 'schedule.task-failed-after-max-retries') {
    const task = seriesFamily(detailText(event, 'messageId'));
    return withCopyMessages({
      title: task
        ? copyMessage(
            `计划任务多次重试后仍失败：${task}`,
            message('problemCopy.scheduleFailed.namedTitle', { task: task }),
          )
        : copyMessage('计划任务多次重试后仍失败', message('problemCopy.scheduleFailed.title', {})),
      diagnosis: copyMessage('任务已用尽自动重试次数', message('problemCopy.scheduleFailed.diagnosis', {})),
      impact: copyMessage('计划中的工作没有完成', message('problemCopy.scheduleFailed.impact', {})),
      recommendation: copyMessage(
        '检查最近错误并手动恢复任务',
        message('problemCopy.scheduleFailed.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'schedule.failure-receipt-undeliverable') {
    const task = seriesFamily(detailText(event, 'messageId')) || 'unknown';
    return withCopyMessages({
      title: copyMessage(
        `任务失败通知无法送达：${task}`,
        message('problemCopy.receiptUndeliverable.title', { task: task }),
      ),
      diagnosis: copyMessage(
        '任务已用尽重试次数，但没有可投递的聊天目标，失败通知未发出',
        message('problemCopy.receiptUndeliverable.diagnosis', {}),
      ),
      impact: copyMessage(
        '除运行面板外，没有人会收到这次失败的通知',
        message('problemCopy.receiptUndeliverable.impact', {}),
      ),
      recommendation: copyMessage(
        '查看同一任务的失败问题，确认原因后决定是否重新入队',
        message('problemCopy.receiptUndeliverable.recommendation', {}),
      ),
    });
  }
  if (event.kind === 'chronicle.finding-case-stalled') {
    const reason = detailText(event, 'reason');
    const count = Number(event.detail.count) || 0;
    const hours = Number(event.detail.oldestAgeHours) || 0;
    return withCopyMessages({
      title:
        reason === 'daily-limit'
          ? copyMessage('自动修正达到当日上限', message('problemCopy.findingCaseStalled.title.dailyLimit', {}))
          : reason === 'failed-repeatedly'
            ? copyMessage(
                '核查发现的第二步连续失败',
                message('problemCopy.findingCaseStalled.title.failedRepeatedly', {}),
              )
            : copyMessage(
                '核查发现长时间等不到复核',
                message('problemCopy.findingCaseStalled.title.reviewBacklog', {}),
              ),
      diagnosis:
        reason === 'daily-limit'
          ? copyMessage(
              `今天已达自动修正上限，还有 ${count} 条两个模型一致的发现等到明天`,
              message('problemCopy.findingCaseStalled.diagnosis.dailyLimit', { count }),
            )
          : reason === 'failed-repeatedly'
            ? copyMessage(
                `${count} 条发现交给另一个模型的第二步已失败 3 次以上，仍在等重试`,
                message('problemCopy.findingCaseStalled.diagnosis.failedRepeatedly', { count }),
              )
            : copyMessage(
                `${count} 条核查发现在等另一个模型复核，最早的已等待 ${hours} 小时`,
                message('problemCopy.findingCaseStalled.diagnosis.reviewBacklog', { count, hours }),
              ),
      impact: copyMessage(
        '这些发现还没有结果，已确认的错误也没有改正',
        message('problemCopy.findingCaseStalled.impact', {}),
      ),
      recommendation: copyMessage(
        '打开核查发现页看发现停在哪一步；复核积压先检查另一个模型的凭据，达到上限时检查最近的自动修正是否批量误判',
        message('problemCopy.findingCaseStalled.recommendation', {}),
      ),
    });
  }
  if (event.kind.startsWith('delivery.')) {
    return withCopyMessages({
      title: copyMessage('消息投递需要处理', message('problemCopy.deliveryGeneric.title', {})),
      diagnosis: event.summary,
      impact: copyMessage('目标渠道可能没有收到消息', message('problemCopy.deliveryGeneric.impact', {})),
      recommendation: copyMessage('检查投递错误与重试状态', message('problemCopy.deliveryGeneric.recommendation', {})),
    });
  }
  return withCopyMessages({ title: event.summary, diagnosis: event.summary, impact: null, recommendation: null });
}

export function issueEffectCopy(event: EventView): { impact: string | null; recommendation: string | null } {
  const copy = copyFor(event);
  return { impact: copy.impact, recommendation: copy.recommendation };
}

function stagesFor(event: EventView, count: number): IssueStageView[] {
  if (event.kind !== 'agent.review-fork-failed') return [];
  const rawProvider = detailText(event, 'provider');
  const provider = providerLabel(rawProvider);
  const genericProvider = !rawProvider || rawProvider === 'unknown';
  const auth = failureClass(event) === 'auth';
  return [
    {
      id: 'start',
      label: '启动',
      detail: '已尝试发起复盘任务',
      state: 'complete',
      labelMessage: message('eventDetail.stageStart', {}),
      detailMessage: message('eventDetail.stageStartDetail', {}),
    },
    {
      id: 'authenticate',
      label: auth ? `${provider} 鉴权失败` : `${provider} 执行失败`,
      labelMessage: genericProvider
        ? auth
          ? message('eventDetail.stageServiceAuthFailure', {})
          : message('eventDetail.stageServiceExecutionFailure', {})
        : auth
          ? message('eventDetail.stageAuthFailure', { provider })
          : message('eventDetail.stageExecutionFailure', { provider }),
      detail: `${count} 次尝试`,
      detailMessage: message('eventDetail.stageAttempts', { n: count }),
      state: 'failed',
    },
    {
      id: 'outcome',
      label: '未产生复盘结果',
      detail: '未取得成功的复盘结果',
      state: 'blocked',
      labelMessage: message('eventDetail.stageNoOutcome', {}),
      detailMessage: message('eventDetail.stageStopped', {}),
    },
  ];
}

interface ScanResult {
  events: EventView[];
  complete: boolean;
  sinceOccurredAt: string;
}

function scanRows(query: Pick<IssueQuery, 'sessionId' | 'agentGroupId' | 'taskId'>, nowMs: number): ScanResult {
  const sinceOccurredAt = new Date(nowMs - SCAN_WINDOW_MS).toISOString();
  const where: string[] = ['occurred_at >= @sinceOccurredAt'];
  const params: Record<string, unknown> = { limit: MAX_SCAN_ROWS + 1, sinceOccurredAt };
  if (query.sessionId) {
    where.push('session_id = @sessionId');
    params.sessionId = query.sessionId;
  }
  if (query.agentGroupId) {
    where.push('agent_group_id = @agentGroupId');
    params.agentGroupId = query.agentGroupId;
  }
  if (query.taskId) {
    where.push('task_id = @taskId');
    params.taskId = query.taskId;
  }
  const sql = `SELECT * FROM runtime_events WHERE ${where.join(' AND ')}
    ORDER BY occurred_at DESC, rowid DESC LIMIT @limit`;
  const rows = getDb().prepare(sql).all(params) as RuntimeEventRow[];
  return {
    events: rows.slice(0, MAX_SCAN_ROWS).map(rowToEventView),
    complete: rows.length <= MAX_SCAN_ROWS,
    sinceOccurredAt,
  };
}

function loadAcksMap(): Map<string, IssueAck> {
  return new Map(getAllIssueAcks().map((row) => [row.issue_key, { until: row.until, reason: row.reason }]));
}

function latestReviewOutcome(events: EventView[], failure: EventView): IssueOutcomeLink | null {
  if (failure.kind !== 'agent.review-fork-failed') return null;
  const provider = detailText(failure, 'provider');
  const scope = failure.agentGroupId ?? '__host__';
  const match = events.find(
    (event) =>
      isVerifiedReviewOutcome(event) &&
      (!provider || detailText(event, 'provider') === provider) &&
      (event.agentGroupId ?? '__host__') === scope,
  );
  if (!match) return null;
  const verdict = detailText(match, 'verdict') || null;
  const label =
    verdict === 'changed'
      ? `已落地 ${Number(match.detail.appliedCount ?? 0)} 项变更`
      : verdict === 'pending_approval'
        ? `有 ${Number(match.detail.stagedCount ?? 0)} 项待审批`
        : verdict === 'suggest'
          ? `提出 ${Number(match.detail.createdCount ?? 0)} 条待确认建议`
          : verdict === 'no_change'
            ? `无变更：${detailText(match, 'reason') || '没有可复用信号'}`
            : match.summary;
  return { eventId: match.id, occurredAt: match.occurredAt, label, verdict };
}

function signalId(signal: RecoverySignal): string {
  return `${signal.kind}::${signal.dims.map((dim) => (typeof dim === 'string' ? dim : `detail:${dim.detail}`)).join(',')}::${Boolean(signal.successfulTaskOutcome)}::${Boolean(signal.completedTaskOutcome)}`;
}

const GOVERNANCE_SERIES = 'talk-daily-memory-governance';

function auditOutcomeKey(event: EventView): string {
  return JSON.stringify([event.taskId, event.sessionId, detailText(event, 'seriesId'), event.agentGroupId]);
}

function acceptedAuditOutcomes(): Set<string> {
  try {
    const rows = getDb()
      .prepare(
        `SELECT r.source_task_id, r.source_session_id, r.source_series_id, s.source_agent_group_id
      FROM nmem_audit_reports r JOIN nmem_audit_submissions s
        ON s.accepted_report_id = r.id AND s.source_task_id = r.source_task_id
        AND s.source_session_id = r.source_session_id AND s.source_series_id = r.source_series_id
      WHERE s.status = 'accepted' AND r.source_series_id = ?`,
      )
      .all(GOVERNANCE_SERIES) as Array<{
      source_task_id: string;
      source_session_id: string;
      source_series_id: string;
      source_agent_group_id: string;
    }>;
    return new Set(
      rows.map((r) =>
        JSON.stringify([r.source_task_id, r.source_session_id, r.source_series_id, r.source_agent_group_id]),
      ),
    );
  } catch {
    return new Set();
  }
}

function dimensionValue(event: EventView, dim: RecoveryDimension): string | null {
  if (dim === 'agentGroupId' || dim === 'sessionId' || dim === 'taskId') return event[dim] ?? null;
  const raw = event.detail[dim.detail];
  if (typeof raw === 'number' && Number.isFinite(raw)) return `number:${raw}`;
  const value = detailText(event, dim.detail);
  return value || null;
}

function dimsValueKey(event: EventView, dims: RecoveryDimension[]): string | null {
  const values: string[] = [];
  for (const dim of dims) {
    const value = dimensionValue(event, dim);
    if (value === null) return null;
    values.push(value);
  }
  return values.join('\u0000');
}

function genericRecoverySignals(): ReadonlyMap<string, RecoverySignal> {
  return new Map(
    recoveryEntries()
      .filter(([kind, entry]) => !isBespokeRecoveryKind(kind) && entry.recoveredBy)
      .map(([, entry]) => entry.recoveredBy as RecoverySignal)
      .map((signal) => [signalId(signal), signal] as const),
  );
}

function genericRecoveryEvidenceKinds(): ReadonlySet<string> {
  return new Set([...genericRecoverySignals().values()].map((signal) => signal.kind));
}

interface RecoveryIndex {
  deliveredMaxAtMsByMessageId: Map<string, number>;
  cancelledMaxAtMsByMessageId: Map<string, number>;
  verifiedOutcomesByScope: Map<string, Array<{ occurredAtMs: number; provider: string }>>;
  genericMaxAtMsBySignal: Map<string, Map<string, number>>;
}

function buildRecoveryIndex(events: EventView[], acceptedAudits: ReadonlySet<string>): RecoveryIndex {
  const deliveredMaxAtMsByMessageId = new Map<string, number>();
  const cancelledMaxAtMsByMessageId = new Map<string, number>();
  const verifiedOutcomesByScope = new Map<string, Array<{ occurredAtMs: number; provider: string }>>();
  const genericMaxAtMsBySignal = new Map<string, Map<string, number>>();
  const signals = genericRecoverySignals();
  const terminalTasks = new Set(
    events
      .filter(
        (event) =>
          event.taskId &&
          TASK_TERMINAL_KINDS.has(event.kind) &&
          (event.kind === 'agent.sdk-error' || ['error', 'critical'].includes(event.severity)),
      )
      .map((event) => JSON.stringify([event.taskId, event.sessionId, event.agentGroupId])),
  );
  for (const event of events) {
    if (event.kind === 'delivery.delivered') {
      const messageId = detailText(event, 'messageId');
      if (!messageId) continue;
      const occurredAtMs = Date.parse(event.occurredAt);
      const existing = deliveredMaxAtMsByMessageId.get(messageId);
      if (existing === undefined || occurredAtMs > existing) {
        deliveredMaxAtMsByMessageId.set(messageId, occurredAtMs);
      }
      continue;
    }
    if (event.kind === 'delivery.permanent-cancelled') {
      const messageId = detailText(event, 'messageId');
      if (!messageId) continue;
      const occurredAtMs = Date.parse(event.occurredAt);
      const existing = cancelledMaxAtMsByMessageId.get(messageId);
      if (existing === undefined || occurredAtMs > existing) {
        cancelledMaxAtMsByMessageId.set(messageId, occurredAtMs);
      }
      continue;
    }
    if (isVerifiedReviewOutcome(event)) {
      const scope = event.agentGroupId ?? '__host__';
      const list = verifiedOutcomesByScope.get(scope) ?? [];
      list.push({ occurredAtMs: Date.parse(event.occurredAt), provider: detailText(event, 'provider') });
      verifiedOutcomesByScope.set(scope, list);
    }
    for (const [id, signal] of signals) {
      if (event.kind !== signal.kind) continue;
      if (signal.completedTaskOutcome && event.detail.outcomeStatus !== 'completed') continue;
      if (signal.successfulTaskOutcome) {
        if (
          !event.taskId ||
          !event.sessionId ||
          !event.agentGroupId ||
          event.severity !== 'info' ||
          event.detail.empty !== false ||
          !Array.isArray(event.detail.artifacts) ||
          event.detail.artifacts.length === 0
        )
          continue;
        const status = event.detail.outcomeStatus;
        if (
          status !== 'completed' &&
          (status !== undefined ||
            terminalTasks.has(JSON.stringify([event.taskId, event.sessionId, event.agentGroupId])))
        )
          continue;
        if (detailText(event, 'seriesId') === GOVERNANCE_SERIES && !acceptedAudits.has(auditOutcomeKey(event)))
          continue;
      }
      const key = dimsValueKey(event, signal.dims);
      if (key === null) continue;
      const occurredAtMs = Date.parse(event.occurredAt);
      const map = genericMaxAtMsBySignal.get(id) ?? new Map<string, number>();
      const existing = map.get(key);
      if (existing === undefined || occurredAtMs > existing) map.set(key, occurredAtMs);
      genericMaxAtMsBySignal.set(id, map);
    }
  }
  return {
    deliveredMaxAtMsByMessageId,
    cancelledMaxAtMsByMessageId,
    verifiedOutcomesByScope,
    genericMaxAtMsBySignal,
  };
}

function reviewForkRecovered(group: EventView[], recovery: RecoveryIndex): boolean {
  const latestFailureByScope = new Map<string, EventView>();
  for (const event of group) {
    const scope = event.agentGroupId ?? '__host__';
    if (!latestFailureByScope.has(scope)) latestFailureByScope.set(scope, event);
  }
  return [...latestFailureByScope.entries()].every(([scope, failure]) => {
    const candidates = recovery.verifiedOutcomesByScope.get(scope);
    if (!candidates) return false;
    const failureAtMs = Date.parse(failure.occurredAt);
    const provider = detailText(failure, 'provider');
    return candidates.some(
      (outcome) => outcome.occurredAtMs > failureAtMs && (!provider || outcome.provider === provider),
    );
  });
}

function deliveryOutcome(
  group: EventView[],
  recovery: RecoveryIndex,
): 'delivered' | 'terminal-no-delivery' | 'pending' {
  let sawCancelledOnly = false;
  for (const failure of group) {
    if (failure.kind === 'delivery.permanent-cancelled') {
      sawCancelledOnly = true;
      continue;
    }
    const messageId = detailText(failure, 'messageId');
    if (!messageId) return 'pending';
    const failureAtMs = Date.parse(failure.occurredAt);
    const deliveredAtMs = recovery.deliveredMaxAtMsByMessageId.get(messageId);
    if (deliveredAtMs !== undefined && deliveredAtMs > failureAtMs) continue;
    const cancelledAtMs = recovery.cancelledMaxAtMsByMessageId.get(messageId);
    if (cancelledAtMs !== undefined && cancelledAtMs > failureAtMs) {
      sawCancelledOnly = true;
      continue;
    }
    return 'pending';
  }
  return sawCancelledOnly ? 'terminal-no-delivery' : 'delivered';
}

function genericRecoveryState(
  group: EventView[],
  signal: RecoverySignal,
  recovery: RecoveryIndex,
  nowMs: number,
  expireAfterDays: number,
): Pick<IssueGroupView, 'state' | 'stateReason' | 'activeAgentGroupIds'> {
  const map = recovery.genericMaxAtMsBySignal.get(signalId(signal));
  const scopes = new Map<string | EventView, { latestAtMs: number; occurrences: EventView[] }>();
  for (const occurrence of group) {
    const key = dimsValueKey(occurrence, signal.dims) ?? occurrence;
    const occurredAtMs = Date.parse(occurrence.occurredAt);
    const scope = scopes.get(key) ?? { latestAtMs: occurredAtMs, occurrences: [] };
    scope.latestAtMs = Math.max(scope.latestAtMs, occurredAtMs);
    scope.occurrences.push(occurrence);
    scopes.set(key, scope);
  }
  let hasExpired = false;
  const firingOccurrences: EventView[] = [];
  for (const [key, scope] of scopes) {
    const recoveredAtMs = typeof key === 'string' ? map?.get(key) : undefined;
    if (recoveredAtMs !== undefined && recoveredAtMs > scope.latestAtMs) continue;
    if (nowMs - scope.latestAtMs <= expireAfterDays * DAY_MS) {
      for (const occurrence of scope.occurrences) firingOccurrences.push(occurrence);
    } else hasExpired = true;
  }
  const activeGroups = activeAgentGroupIds(firingOccurrences, group[0].kind, nowMs);
  if (firingOccurrences.length > 0) {
    return { state: 'firing', stateReason: 'unresolved_failure', activeAgentGroupIds: activeGroups };
  }
  return hasExpired
    ? { state: 'expired', stateReason: 'expired_no_recurrence', activeAgentGroupIds: [] }
    : { state: 'resolved', stateReason: 'recovered_signal', activeAgentGroupIds: [] };
}

function groupState(
  group: EventView[],
  recovery: RecoveryIndex,
  nowMs: number,
): Pick<IssueGroupView, 'state' | 'stateReason'> & {
  activeAgentGroupIds?: string[];
  perScopeSignal?: RecoverySignal;
} {
  if (group.every((event) => getRecoveryEntry(event.kind)?.resolvedReceipt)) {
    return { state: 'resolved', stateReason: 'recovered_signal' };
  }
  if (group.every((event) => event.kind === 'agent.no-message-blocks' && event.detail.turnClassification === 'task')) {
    return { state: 'expired', stateReason: 'routine_activity' };
  }
  if (group.every((event) => event.severity === 'info') && group[0]?.kind !== 'session.chat-blocked-by-task') {
    return { state: 'routine', stateReason: 'routine_activity' };
  }
  const latest = group[0];
  const entry = getRecoveryEntry(latest.kind);
  const expireAfterDays = entry?.expireAfterDays ?? DEFAULT_EXPIRE_AFTER_DAYS;

  if (latest.kind.startsWith('delivery.')) {
    const outcome = deliveryOutcome(group, recovery);
    if (outcome === 'delivered') return { state: 'resolved', stateReason: 'recovered_signal' };
    if (outcome === 'terminal-no-delivery') return { state: 'expired', stateReason: 'expired_no_recurrence' };
  }

  let recovered: boolean;
  if (latest.kind === 'agent.review-fork-failed') {
    recovered = reviewForkRecovered(group, recovery);
  } else if (latest.kind.startsWith('delivery.')) {
    recovered = false;
  } else if (entry?.recoveredBy) {
    return {
      ...genericRecoveryState(group, entry.recoveredBy, recovery, nowMs, expireAfterDays),
      perScopeSignal: entry.recoveredBy,
    };
  } else {
    recovered = false;
  }

  if (recovered) return { state: 'resolved', stateReason: 'recovered_signal' };
  const withinTtl = nowMs - Date.parse(latest.occurredAt) <= expireAfterDays * DAY_MS;
  return withinTtl
    ? { state: 'firing', stateReason: 'unresolved_failure' }
    : { state: 'expired', stateReason: 'expired_no_recurrence' };
}

function nextStepFor(
  representative: EventView,
  state: IssueGroupView['state'],
): {
  text: string | null;
  message: MessageRef | undefined;
} {
  if (state === 'routine') return { text: null, message: undefined };
  if (representative.kind === 'agent.mcp-tool-error') {
    const copy = copyFor(representative);
    return { text: copy.recommendation, message: copy.recommendationMessage };
  }
  const entry = getRecoveryEntry(representative.kind);
  return entry
    ? { text: entry.nextStep, message: entry.nextStepMessage }
    : { text: '检查该事件的详细上下文以确定后续操作。', message: message('problemCopy.recovery.generic', {}) };
}

function ownerFor(representative: EventView, state: IssueGroupView['state']): string | null {
  if (state === 'routine') return null;
  const entry = getRecoveryEntry(representative.kind);
  if (entry) return entry.owner;
  return successOnlyOwner(representative.kind);
}

function uniqueIds(events: EventView[], field: 'agentGroupId' | 'sessionId' | 'taskId'): string[] {
  return [...new Set(events.map((event) => event[field]).filter((value): value is string => Boolean(value)))];
}

function activeAgentGroupIds(occurrences: EventView[], representativeKind: string, nowMs: number): string[] {
  const windowMs = (getRecoveryEntry(representativeKind)?.expireAfterDays ?? 7) * 24 * 60 * 60 * 1000;
  const latestPerGroup = new Map<string, number>();
  for (const event of occurrences) {
    if (!event.agentGroupId) continue;
    const t = Date.parse(event.occurredAt);
    if (!Number.isFinite(t)) continue;
    const prev = latestPerGroup.get(event.agentGroupId);
    if (prev === undefined || t > prev) latestPerGroup.set(event.agentGroupId, t);
  }
  return [...latestPerGroup.entries()].filter(([, t]) => nowMs - t <= windowMs).map(([id]) => id);
}

export interface IssueAck {
  until: string;
  reason: string | null;
}

const RETIRED_REVIEW_VERIFICATION_ERROR_PREFIXES = ['restricted verification failed', 'invalid verification probe'];

function isRetiredReviewVerificationEvidence(event: EventView): boolean {
  if ((event.kind as string) === 'agent.review-probe-verified') return true;
  if (event.kind !== 'agent.review-fork-failed') return false;
  const error = detailText(event, 'errorMessage').trimStart();
  return RETIRED_REVIEW_VERIFICATION_ERROR_PREFIXES.some((prefix) => error.startsWith(prefix));
}

export function projectIssues(
  allEvents: EventView[],
  options: {
    nowMs?: number;
    includeAllOccurrences?: boolean;
    fullOccurrencesSink?: Map<string, EventView[]>;
    perScopeSignalSink?: Map<string, RecoverySignal>;
    acks?: ReadonlyMap<string, IssueAck>;
    acceptedAuditOutcomes?: ReadonlySet<string>;
  } = {},
): IssueGroupView[] {
  const nowMs = options.nowMs ?? Date.now();
  const acks = options.acks ?? new Map<string, IssueAck>();
  const projectable = allEvents.filter((event) => !isRetiredReviewVerificationEvidence(event));
  const recovery = buildRecoveryIndex(projectable, options.acceptedAuditOutcomes ?? new Set());
  const groups = new Map<string, EventView[]>();
  for (const event of projectable) {
    if (event.kind === 'agent.review-fork-completed' || event.kind === 'delivery.delivered') continue;
    if (event.kind === 'task.outcome' && event.agentGroupId === INSPECTOR_GROUP_ID) continue;
    const key = issueKey(event);
    const bucket = groups.get(key) ?? [];
    bucket.push(event);
    groups.set(key, bucket);
  }

  const projected = [...groups.entries()].map(([key, occurrences]) => {
    occurrences.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    const failures = occurrences.filter((event) => event.severity !== 'info');
    const signal = failures.length > 0 ? failures : occurrences;
    const latest = signal[0];
    const oldest = signal[signal.length - 1];
    const isChatBlock = latest.kind === 'session.chat-blocked-by-task';
    const representative = isChatBlock ? occurrences[0] : latest;
    const episodeEvents = isChatBlock
      ? occurrences.filter((event) => event.detail.phase === 'initial' || !event.detail.phase)
      : signal;
    const counted = isChatBlock && episodeEvents.length === 0 ? [representative] : episodeEvents;
    const copy = copyFor(representative);
    const peakSeverity =
      isChatBlock && representative.detail.blockingLevel === 'error'
        ? 'error'
        : occurrences.reduce(
            (peak, event) => (SEVERITY_RANK[event.severity] > SEVERITY_RANK[peak] ? event.severity : peak),
            latest.severity,
          );
    const base = groupState(isChatBlock ? occurrences : signal, recovery, nowMs);
    const blockCleared =
      isChatBlock && base.state === 'resolved'
        ? projectable
            .filter(
              (event) =>
                event.kind === 'session.chat-block-cleared' &&
                event.sessionId === representative.sessionId &&
                event.detail.blockingTaskId === representative.detail.blockingTaskId &&
                Date.parse(event.occurredAt) >= Date.parse(representative.occurredAt),
            )
            .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0]
        : undefined;
    const ack = acks.get(key);
    const silenced = Boolean(ack) && Date.parse(ack!.until) > nowMs;
    const state = silenced ? ('silenced' as const) : base.state;
    const stateReason = silenced ? ('ack_active' as const) : base.stateReason;
    const nextStep = nextStepFor(representative, state);
    const allOccurrences = isChatBlock ? [...(blockCleared ? [blockCleared] : []), ...occurrences] : signal;
    options.fullOccurrencesSink?.set(key, allOccurrences);
    if (!isChatBlock && base.perScopeSignal) options.perScopeSignalSink?.set(key, base.perScopeSignal);
    const issue: IssueGroupView = {
      issueKey: key,
      keyVersion: 1,
      ...copy,
      peakSeverity,
      latestSeverity: isChatBlock
        ? representative.detail.blockingLevel === 'error'
          ? 'error'
          : 'warn'
        : latest.severity,
      state,
      stateReason,
      occurrenceCount: counted.length,
      occurrenceCountsByAgentGroup: occurrenceCountsByAgentGroup(counted),
      firstSeenAt:
        isChatBlock && typeof counted.at(-1)?.detail.episodeStartedAt === 'string'
          ? (counted.at(-1)!.detail.episodeStartedAt as string)
          : oldest.occurredAt,
      lastSeenAt: blockCleared?.occurredAt ?? representative.occurredAt,
      latestEventId: representative.id,
      affectedAgentGroupIds: uniqueIds(signal, 'agentGroupId'),
      activeAgentGroupIds:
        base.activeAgentGroupIds ?? activeAgentGroupIds(isChatBlock ? occurrences : signal, representative.kind, nowMs),
      affectedSessionIds: uniqueIds(signal, 'sessionId'),
      affectedTaskIds: uniqueIds(signal, 'taskId'),
      stages: stagesFor(representative, counted.length),
      latestSuccessfulOutcome: latestReviewOutcome(projectable, representative),
      nextStep: nextStep.text,
      nextStepMessage: nextStep.message,
      owner: ownerFor(representative, state),
      silencedUntil: silenced ? ack!.until : null,
      silencedReason: silenced ? (ack!.reason ?? null) : null,
      evidence: evidenceFor(representative),
      occurrences: options.includeAllOccurrences
        ? allOccurrences
        : isChatBlock
          ? [representative, ...signal.filter((event) => event.id !== representative.id)].slice(0, 3)
          : signal.slice(0, 3),
    };
    return { issue, representative };
  });

  const reviewForksByGroup = new Map<string, Array<(typeof projected)[number]>>();
  for (const entry of projected) {
    if (entry.issue.state !== 'firing' || entry.representative.kind !== 'agent.review-fork-failed') continue;
    for (const agentGroupId of entry.issue.activeAgentGroupIds) {
      const entries = reviewForksByGroup.get(agentGroupId) ?? [];
      entries.push(entry);
      reviewForksByGroup.set(agentGroupId, entries);
    }
  }

  for (const entries of reviewForksByGroup.values()) {
    if (entries.length < 2) continue;
    const providers = new Set(entries.map((entry) => detailText(entry.representative, 'provider')).filter(Boolean));
    for (const entry of entries) {
      const suffix = reviewForkTitleSuffix(entry.representative, providers.size > 1);
      if (suffix) {
        entry.issue.title = `${entry.issue.title}${suffix}`;
        entry.issue.titleMessage = reviewForkTitleMessage(entry.representative, providers.size > 1, entry.issue.title);
      }
    }
  }

  return projected
    .map((entry) => entry.issue)
    .sort((a, b) => {
      const stateRank = { firing: 0, silenced: 1, resolved: 2, expired: 3, routine: 4 } as const;
      return stateRank[a.state] - stateRank[b.state] || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
    });
}

function parseLimit(value: string | null): number {
  const parsed = Number(value ?? 100);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 500) : 100;
}

function parseStates(value: string | null): IssueGroupView['state'][] | undefined {
  if (!value) return undefined;
  const allowed = new Set<IssueGroupView['state']>(['firing', 'resolved', 'expired', 'silenced', 'routine']);
  const states = value
    .split(',')
    .filter((item): item is IssueGroupView['state'] => allowed.has(item as IssueGroupView['state']));
  return states.length ? states : undefined;
}

function isReceiptOnly(occurrences: EventView[]): boolean {
  return occurrences.length > 0 && occurrences.every((event) => getRecoveryEntry(event.kind)?.resolvedReceipt);
}

export function applyRetentionTruth(
  issues: IssueGroupView[],
  complete: boolean,
  verified: ReadonlySet<string> = new Set(),
): IssueGroupView[] {
  if (complete) return issues;
  return issues.map((issue) =>
    issue.state === 'resolved' && !isReceiptOnly(issue.occurrences) && !verified.has(issue.issueKey)
      ? { ...issue, state: 'expired' as const, stateReason: 'retention_limited' as const }
      : issue,
  );
}

function skippedFailureKeepsResolved(skipped: EventView, scanned: EventView[], signal: RecoverySignal): boolean {
  if (skipped.severity === 'info') return true;
  const scope = dimsValueKey(skipped, signal.dims);
  return scope !== null && scanned.some((occurrence) => dimsValueKey(occurrence, signal.dims) === scope);
}

function verifiedTruncatedRecoveries(
  query: Pick<IssueQuery, 'sessionId' | 'agentGroupId' | 'taskId'>,
  scan: ScanResult,
  issues: IssueGroupView[],
  fullOccurrences: ReadonlyMap<string, EventView[]>,
  perScopeSignals: ReadonlyMap<string, RecoverySignal>,
): Set<string> {
  const verified = new Set<string>();
  const oldest = scan.events[scan.events.length - 1];
  if (scan.complete || !oldest) return verified;
  const candidates = new Map<string, { occurrences: EventView[]; signal: RecoverySignal }>();
  for (const issue of issues) {
    const occurrences = fullOccurrences.get(issue.issueKey);
    const signal = perScopeSignals.get(issue.issueKey);
    if (issue.state !== 'resolved' || !occurrences?.length || !signal || isReceiptOnly(occurrences)) continue;
    candidates.set(issue.issueKey, { occurrences, signal });
  }
  if (candidates.size === 0) return verified;
  const kinds = [
    ...new Set([...candidates.values()].flatMap(({ occurrences }) => occurrences.map((event) => event.kind))),
  ];
  const params: Record<string, unknown> = {
    limit: MAX_SCAN_ROWS + 1,
    sinceOccurredAt: scan.sinceOccurredAt,
    oldestOccurredAt: oldest.occurredAt,
  };
  kinds.forEach((kind, index) => (params[`kind${index}`] = kind));
  const where = [
    `kind IN (${kinds.map((_, index) => `@kind${index}`).join(', ')})`,
    'occurred_at >= @sinceOccurredAt',
    'occurred_at <= @oldestOccurredAt',
    "(severity != 'info' OR kind = 'session.chat-blocked-by-task')",
  ];
  const columns = { sessionId: 'session_id', agentGroupId: 'agent_group_id', taskId: 'task_id' } as const;
  for (const field of ['sessionId', 'agentGroupId', 'taskId'] as const) {
    if (!query[field]) continue;
    where.push(`${columns[field]} = @${field}`);
    params[field] = query[field];
  }
  const rows = getDb()
    .prepare(`SELECT * FROM runtime_events WHERE ${where.join(' AND ')} LIMIT @limit`)
    .all(params) as RuntimeEventRow[];
  if (rows.length > MAX_SCAN_ROWS) return verified;
  const scannedAtBoundary = new Set(
    scan.events.filter((event) => event.occurredAt === oldest.occurredAt).map((event) => event.id),
  );
  const uncertain = new Set<string>();
  for (const row of rows) {
    const skipped = rowToEventView(row);
    if (scannedAtBoundary.has(skipped.id)) continue;
    const key = issueKey(skipped);
    const candidate = candidates.get(key);
    if (!candidate || uncertain.has(key)) continue;
    if (!skippedFailureKeepsResolved(skipped, candidate.occurrences, candidate.signal)) uncertain.add(key);
  }
  for (const key of candidates.keys()) if (!uncertain.has(key)) verified.add(key);
  return verified;
}

export function queryRecoveredMcpIssues(agentGroupId: string, nowMs: number): Set<string> {
  const scan = scanRows({ agentGroupId }, nowMs);
  const relevant = scan.events.filter(
    (event) => event.kind === 'agent.mcp-tool-error' || event.kind === 'agent.mcp-tool-succeeded',
  );
  const fullOccurrences = new Map<string, EventView[]>();
  const perScopeSignals = new Map<string, RecoverySignal>();
  const projected = projectIssues(relevant, {
    nowMs,
    fullOccurrencesSink: fullOccurrences,
    perScopeSignalSink: perScopeSignals,
  });
  const verified = verifiedTruncatedRecoveries({ agentGroupId }, scan, projected, fullOccurrences, perScopeSignals);
  return new Set(
    applyRetentionTruth(projected, scan.complete, verified)
      .filter((issue) => issue.state === 'resolved' && issue.stateReason === 'recovered_signal')
      .map((issue) => issue.issueKey),
  );
}

const PROJECTION_CACHE_TTL_MS = 30_000;
const PROJECTION_CACHE_SCOPES = 32;
const PROJECTION_STALE_USABLE_MS = 5 * 60_000;

interface CachedProjection {
  fingerprint: string;
  userKey: string;
  computedAtMs: number;
  validUntilMs: number;
  silenceEndsAtMs: number;
  projected: IssueGroupView[];
  complete: boolean;
  scannedEventCount: number;
  fullOccurrences?: Map<string, EventView[]>;
  sinceOccurredAt: string;
  hasRowsBeforeWindow?: boolean;
}

const projectionCaches = new WeakMap<Database.Database, Map<string, CachedProjection>>();

function projectionUserKey(acks: ReadonlyMap<string, IssueAck>, audits: ReadonlySet<string>): string {
  return JSON.stringify([[...acks.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), [...audits].sort()]);
}

function projectionFingerprint(userKey: string): string {
  const db = getDb();
  const maxRowid = (db.prepare('SELECT max(rowid) AS v FROM runtime_events').get() as { v: number | null }).v;
  const minRowid = (db.prepare('SELECT min(rowid) AS v FROM runtime_events').get() as { v: number | null }).v;
  return JSON.stringify([runtimeEventsWriteGeneration(), maxRowid, minRowid, userKey]);
}

function nextSilenceEndMs(acks: ReadonlyMap<string, IssueAck>, nowMs: number): number {
  let earliest = Infinity;
  for (const ack of acks.values()) {
    const until = Date.parse(ack.until);
    if (until > nowMs && until < earliest) earliest = until;
  }
  return earliest;
}

const UNSCOPED_PROJECTION = JSON.stringify([null, null, null]);

function projectionScope(query: Pick<IssueQuery, 'sessionId' | 'agentGroupId' | 'taskId'>): string {
  return JSON.stringify([query.sessionId ?? null, query.agentGroupId ?? null, query.taskId ?? null]);
}

function projectionCacheFor(): Map<string, CachedProjection> {
  const db = getDb();
  let cache = projectionCaches.get(db);
  if (!cache) {
    cache = new Map();
    projectionCaches.set(db, cache);
  }
  return cache;
}

function validProjection(
  cache: Map<string, CachedProjection>,
  scope: string,
  fingerprint: string,
  nowMs: number,
): CachedProjection | undefined {
  const cached = cache.get(scope);
  if (cached && cached.fingerprint === fingerprint && nowMs >= cached.computedAtMs && nowMs < cached.validUntilMs) {
    cache.delete(scope);
    cache.set(scope, cached);
    return cached;
  }
  return undefined;
}

type ProjectionScopeQuery = Pick<IssueQuery, 'sessionId' | 'agentGroupId' | 'taskId'>;

interface ProjectionInputs {
  acks: Map<string, IssueAck>;
  audits: Set<string>;
  userKey: string;
  fingerprint: string;
}

function readProjectionInputs(): ProjectionInputs {
  const acks = loadAcksMap();
  const audits = acceptedAuditOutcomes();
  const userKey = projectionUserKey(acks, audits);
  return { acks, audits, userKey, fingerprint: projectionFingerprint(userKey) };
}

function computeProjection(
  query: ProjectionScopeQuery,
  nowMs: number,
  inputs: ProjectionInputs = readProjectionInputs(),
): CachedProjection {
  const { acks, audits, userKey, fingerprint } = inputs;
  const scope = projectionScope(query);
  const cache = projectionCacheFor();
  const scan = scanRows(query, nowMs);
  const occurrencesByIssue = new Map<string, EventView[]>();
  const perScopeSignals = new Map<string, RecoverySignal>();
  const projected = projectIssues(scan.events, {
    nowMs,
    acks,
    acceptedAuditOutcomes: audits,
    fullOccurrencesSink: occurrencesByIssue,
    perScopeSignalSink: perScopeSignals,
  });
  const verified = verifiedTruncatedRecoveries(query, scan, projected, occurrencesByIssue, perScopeSignals);
  const entry: CachedProjection = {
    fingerprint,
    userKey,
    computedAtMs: nowMs,
    validUntilMs: Math.min(nowMs + PROJECTION_CACHE_TTL_MS, nextSilenceEndMs(acks, nowMs)),
    silenceEndsAtMs: nextSilenceEndMs(acks, nowMs),
    projected: applyRetentionTruth(projected, scan.complete, verified),
    complete: scan.complete,
    scannedEventCount: scan.events.length,
    fullOccurrences: scope === UNSCOPED_PROJECTION ? occurrencesByIssue : undefined,
    sinceOccurredAt: scan.sinceOccurredAt,
  };
  cache.delete(scope);
  cache.set(scope, entry);
  while (cache.size > PROJECTION_CACHE_SCOPES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entry;
}

const projectionRefreshes = new WeakMap<Database.Database, Set<string>>();

function refreshProjectionInBackground(query: ProjectionScopeQuery, nowMs: number): void {
  const db = getDb();
  const scope = projectionScope(query);
  let running = projectionRefreshes.get(db);
  if (!running) {
    running = new Set();
    projectionRefreshes.set(db, running);
  }
  if (running.has(scope)) return;
  running.add(scope);
  const scopeQuery = { sessionId: query.sessionId, agentGroupId: query.agentGroupId, taskId: query.taskId };
  setImmediate(() => {
    try {
      if (getDb() === db) computeProjection(scopeQuery, nowMs);
    } catch (error) {
      log.warn('Issue projection recomputation failed', { err: error });
    } finally {
      running.delete(scope);
    }
  });
}

function projectedIssues(
  query: ProjectionScopeQuery,
  nowMs: number,
  allowStale = true,
): Pick<CachedProjection, 'projected' | 'complete' | 'scannedEventCount'> {
  const inputs = readProjectionInputs();
  const { userKey, fingerprint } = inputs;
  const scope = projectionScope(query);
  const cache = projectionCacheFor();
  const cached = validProjection(cache, scope, fingerprint, nowMs);
  if (cached) return cached;
  const previous = cache.get(scope);
  if (
    allowStale &&
    previous &&
    previous.userKey === userKey &&
    nowMs >= previous.computedAtMs &&
    nowMs < previous.silenceEndsAtMs &&
    nowMs - previous.computedAtMs < PROJECTION_STALE_USABLE_MS
  ) {
    refreshProjectionInBackground(query, nowMs);
    return previous;
  }
  return computeProjection(query, nowMs, inputs);
}

export function queryRuntimeBoardIssues(
  params: URLSearchParams,
  options: { nowMs?: number; allIssues?: boolean } = {},
): IssuesResponse {
  const requestedEventId = params.get('eventId')?.trim() || undefined;
  const requestedEvent = requestedEventId ? findEventById(requestedEventId) : null;
  const resolvedIssueKey = requestedEvent ? issueKey(requestedEvent) : null;

  const nowMs = options.nowMs ?? Date.now();
  const query: IssueQuery = {
    sessionId: params.get('sessionId') || undefined,
    agentGroupId: params.get('agentGroupId') || undefined,
    taskId: params.get('taskId') || undefined,
    states: parseStates(params.get('states')),
    owners:
      params
        .get('owners')
        ?.split(',')
        .map((o) => o.trim())
        .filter(Boolean) || undefined,
    limit: options.allIssues ? MAX_SCAN_ROWS : parseLimit(params.get('limit')),
  };
  const scan = projectedIssues(
    query,
    nowMs,
    !(query.states && query.states.length > 0 && query.states.every((state) => state === 'expired')),
  );
  const projected = scan.projected;
  const routineEventCount = projected
    .filter((issue) => issue.state === 'routine')
    .reduce((sum, issue) => sum + issue.occurrenceCount, 0);
  const stateVisible = projected.filter((issue) =>
    query.states ? query.states.includes(issue.state) : issue.state !== 'expired',
  );

  const ownerCounts = new Map<string, number>();
  for (const issue of stateVisible) {
    const owner = issue.owner ?? '(unowned)';
    ownerCounts.set(owner, (ownerCounts.get(owner) ?? 0) + 1);
  }
  const ownerFacet = [...ownerCounts.entries()]
    .map(([owner, count]) => ({ owner, count }))
    .sort((a, b) => b.count - a.count || a.owner.localeCompare(b.owner));

  const visible = stateVisible
    .filter((issue) => !query.owners || query.owners.includes(issue.owner ?? '(unowned)'))
    .slice(0, query.limit);

  return {
    issues: visible,
    ownerFacet,
    routineEventCount,
    complete: scan.complete,
    scannedEventCount: scan.scannedEventCount,
    resolvedIssueKey,
  };
}

const MAX_ISSUE_DETAIL_SCAN_ROWS = MAX_SCAN_ROWS * 10;

const DETAIL_CACHE_ENTRIES = 64;

interface CachedDetail {
  fingerprint: string;
  computedAtMs: number;
  validUntilMs: number;
  issue: IssueGroupView | null;
}

const detailCaches = new WeakMap<Database.Database, Map<string, CachedDetail>>();

function detailFromListProjection(
  issueId: string,
  fingerprint: string,
  nowMs: number,
): IssueGroupView | null | undefined {
  const cached = validProjection(projectionCacheFor(), UNSCOPED_PROJECTION, fingerprint, nowMs);
  if (!cached || !cached.complete || !cached.fullOccurrences) return undefined;
  if (cached.hasRowsBeforeWindow === undefined) {
    cached.hasRowsBeforeWindow =
      getDb().prepare('SELECT 1 FROM runtime_events WHERE occurred_at < ? LIMIT 1').get(cached.sinceOccurredAt) !==
      undefined;
  }
  if (cached.hasRowsBeforeWindow) return undefined;
  const issue = cached.projected.find((candidate) => candidate.issueKey === issueId);
  const occurrences = cached.fullOccurrences.get(issueId);
  return issue && occurrences ? { ...issue, occurrences } : null;
}

export function queryRuntimeBoardIssue(
  issueId: string,
  options: { maxScanRows?: number; pageSize?: number } = {},
): IssueGroupView | null {
  if (options.maxScanRows !== undefined || options.pageSize !== undefined)
    return scanRuntimeBoardIssue(issueId, options);
  const nowMs = Date.now();
  const acks = loadAcksMap();
  const audits = acceptedAuditOutcomes();
  const fingerprint = projectionFingerprint(projectionUserKey(acks, audits));
  const fromList = detailFromListProjection(issueId, fingerprint, nowMs);
  if (fromList !== undefined) return fromList;
  const db = getDb();
  let cache = detailCaches.get(db);
  if (!cache) {
    cache = new Map();
    detailCaches.set(db, cache);
  }
  const hit = cache.get(issueId);
  if (hit && hit.fingerprint === fingerprint && nowMs >= hit.computedAtMs && nowMs < hit.validUntilMs) {
    cache.delete(issueId);
    cache.set(issueId, hit);
    return hit.issue;
  }
  const issue = scanRuntimeBoardIssue(issueId, options, { acks, audits });
  cache.delete(issueId);
  cache.set(issueId, {
    fingerprint,
    computedAtMs: nowMs,
    validUntilMs: Math.min(nowMs + PROJECTION_CACHE_TTL_MS, nextSilenceEndMs(acks, nowMs)),
    issue,
  });
  while (cache.size > DETAIL_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return issue;
}

const RETIRED_LINK_SCAN_ROWS = 20_000;

export function queryRuntimeBoardIssueForLink(issueId: string): IssueGroupView | null {
  const issue = queryRuntimeBoardIssue(issueId);
  if (issue) return issue;
  const kind = kindOfRetiredIssueKey(issueId);
  if (!kind) return null;
  const rows = getDb()
    .prepare('SELECT * FROM runtime_events WHERE kind = ? ORDER BY occurred_at DESC, rowid DESC LIMIT ?')
    .iterate(kind, RETIRED_LINK_SCAN_ROWS) as IterableIterator<RuntimeEventRow>;
  for (const row of rows) {
    const event = rowToEventView(row);
    if (!splitsRetiredKind(event, kind)) continue;
    const successor = issueKey(event);
    return successor === issueId ? null : queryRuntimeBoardIssue(successor);
  }
  return null;
}

function scanRuntimeBoardIssue(
  issueId: string,
  options: { maxScanRows?: number; pageSize?: number },
  loaded?: { acks: ReadonlyMap<string, IssueAck>; audits: ReadonlySet<string> },
): IssueGroupView | null {
  const maxScanRows = options.maxScanRows ?? MAX_ISSUE_DETAIL_SCAN_ROWS;
  const pageSize = options.pageSize ?? 5_000;
  const relevant: EventView[] = [];
  const evidenceKinds = genericRecoveryEvidenceKinds();
  let offset = 0;
  let complete = true;
  const statement = getDb().prepare(
    'SELECT * FROM runtime_events ORDER BY occurred_at DESC, rowid DESC LIMIT @limit OFFSET @offset',
  );
  for (;;) {
    const rows = statement.all({ limit: pageSize, offset }) as RuntimeEventRow[];
    for (const row of rows) {
      const event = rowToEventView(row);
      if (
        event.kind === 'agent.review-fork-completed' ||
        event.kind === 'delivery.delivered' ||
        evidenceKinds.has(event.kind) ||
        TASK_TERMINAL_KINDS.has(event.kind) ||
        issueKey(event) === issueId
      ) {
        relevant.push(event);
      }
    }
    offset += rows.length;
    if (rows.length < pageSize) break;
    if (offset >= maxScanRows) {
      complete = false;
      break;
    }
  }
  const projected = applyRetentionTruth(
    projectIssues(relevant, {
      includeAllOccurrences: true,
      acks: loaded?.acks ?? loadAcksMap(),
      acceptedAuditOutcomes: loaded?.audits ?? acceptedAuditOutcomes(),
    }),
    complete,
  );
  return projected.find((issue) => issue.issueKey === issueId) ?? null;
}
