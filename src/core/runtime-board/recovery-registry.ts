import { ALL_KINDS, type RuntimeEventKind } from '../../shared/contracts/shared/runtime-event-kinds.js';
import { registeredEventKind, setRegisteredEventKinds, type RegisteredEventKind } from './registered-event-kinds.js';
import { message, type MessageRef } from '../../shared/i18n/messages.js';

export type RecoveryDimension = 'agentGroupId' | 'sessionId' | 'taskId' | { detail: string };

export interface RecoverySignal {
  kind: RuntimeEventKind;
  dims: RecoveryDimension[];
  successfulTaskOutcome?: boolean;
  completedTaskOutcome?: boolean;
}

export const MODULE_OWNERS = [
  'delivery',
  'session-manager',
  'agent-runner',
  'container-runner',
  'host-sweep',
  'router',
  'mount-security',
  'permissions',
  'scheduling',
  'chronicle-host',
  'host-entry',
  'runtime-aggregator',
  'inbound',
  'capabilities',
  'cross-cutting',
] as const;

export type ModuleOwner = (typeof MODULE_OWNERS)[number];

export interface RecoveryEntry {
  resolvedReceipt?: boolean;
  recoveredBy?: RecoverySignal;
  expireAfterDays: number;
  nextStep: string;
  nextStepMessage?: MessageRef;
  owner: string;
}

type CoreRecoveryEntry = RecoveryEntry & { owner: ModuleOwner };

export const SUCCESS_ONLY_KINDS: ReadonlySet<string> = new Set<RuntimeEventKind>([
  'agent.mcp-tool-succeeded',
  'group-config.tool-mentions-matched',
  'security.channel-request',
  'agent.inbound-read-verified',
  'agent.tool-guard-started',
  'session.chat-block-cleared',
  'observability.snapshot-source-checked',
  'container.spawned',
  'delivery.delivered',
  'delivery.test-captured',
  'agent.review-fork-completed',
  'agent.review-fork-dispatched',
  'attachment.gc',
  'host.sweep-slow',
  'host.event-loop-stall',
  'host.build-started',
  'schedule.task-reset-with-backoff',
  'maintenance.skill-gc',
  'aggregator.daily-summary',
  'widget.started',
  'extension.started',
  'storage.db-vacuumed',
  'channel.session-restored',
  'inbound.route-recovered',
  'container.creation-record-cleared',
]);

export const SUCCESS_ONLY_OWNERS: Partial<Record<RuntimeEventKind, ModuleOwner>> = {
  'agent.mcp-tool-succeeded': 'agent-runner',
  'group-config.tool-mentions-matched': 'container-runner',
  'security.channel-request': 'permissions',
  'agent.inbound-read-verified': 'agent-runner',
  'agent.tool-guard-started': 'agent-runner',
  'session.chat-block-cleared': 'host-sweep',
  'observability.snapshot-source-checked': 'router',
  'container.spawned': 'container-runner',
  'delivery.delivered': 'delivery',
  'delivery.test-captured': 'delivery',
  'agent.review-fork-completed': 'delivery',
  'agent.review-fork-dispatched': 'host-sweep',
  'attachment.gc': 'host-sweep',
  'host.sweep-slow': 'host-sweep',
  'host.event-loop-stall': 'host-sweep',
  'host.build-started': 'host-entry',
  'schedule.task-reset-with-backoff': 'host-sweep',
  'maintenance.skill-gc': 'delivery',
  'aggregator.daily-summary': 'runtime-aggregator',
  'widget.started': 'host-entry',
  'extension.started': 'host-entry',
  'storage.db-vacuumed': 'host-entry',
  'container.creation-record-cleared': 'host-entry',
  'channel.session-restored': 'inbound',
  'inbound.route-recovered': 'inbound',
};

const DEFAULT_EXPIRE_DAYS = 7;

const RECOVERY_NEXT_STEP_KEYS = {
  'delivery.retry-scheduled': 'problemCopy.recovery.deliveryRetryScheduled',
  'delivery.permanent-cancelled': 'problemCopy.recovery.deliveryPermanentCancelled',
  'delivery.attachment-missing': 'problemCopy.recovery.deliveryAttachmentMissing',
  'learning.preflight-rejected': 'problemCopy.recovery.learningPreflightRejected',
  'agent.review-fork-failed': 'problemCopy.recovery.reviewForkFailed',
  'agent.sdk-error': 'problemCopy.recovery.sdkError',
  'agent.tool-guard-start-failed': 'problemCopy.recovery.toolGuardStartFailed',
  'agent.mcp-tool-error': 'problemCopy.recovery.mcpToolError',
  'agent.mcp-tool-not-selected': 'problemCopy.recovery.mcpToolNotSelected',
  'group-config.tool-mention-gap': 'problemCopy.recovery.toolMentionGap',
  'agent.chronicle-ingest-failed': 'problemCopy.recovery.chronicleIngestFailed',
  'agent.turn-hook-failed': 'problemCopy.recovery.turnHookFailed',
  'agent.unknown-destination': 'problemCopy.recovery.unknownDestination',
  'agent.no-message-blocks': 'problemCopy.recovery.noMessageBlocks',
  'agent.outbound-write-degraded': 'problemCopy.recovery.outboundWriteDegraded',
  'session.chat-blocked-by-task': 'problemCopy.recovery.chatBlockedByTask',
  'container.killed': 'problemCopy.recovery.containerKilled',
  'container.exited': 'problemCopy.recovery.containerExited',
  'container.image-missing': 'problemCopy.recovery.containerImageMissing',
  'container.heartbeat-stale': 'problemCopy.recovery.containerHeartbeatStale',
  'container.spawn-failed': 'problemCopy.recovery.containerSpawnFailed',
  'routing.dropped': 'problemCopy.recovery.routingDropped',
  'routing.adapter-failed': 'problemCopy.recovery.routingAdapterFailed',
  'routing.access-gate-failed': 'problemCopy.recovery.routingAccessGateFailed',
  'security.mount-denied': 'problemCopy.recovery.mountDenied',
  'security.unauthorized-clicker': 'problemCopy.recovery.unauthorizedClicker',
  'security.attachment-rejected': 'problemCopy.recovery.attachmentRejected',
  'schedule.task-failed-after-max-retries': 'problemCopy.recovery.taskFailedAfterMaxRetries',
  'schedule.failure-receipt-undeliverable': 'problemCopy.recovery.failureReceiptUndeliverable',
  'schedule.task-parked': 'problemCopy.recovery.taskParked',
  'schedule.recurrence-compute-failed': 'problemCopy.recovery.recurrenceComputeFailed',
  'chronicle.dispatch-malformed': 'problemCopy.recovery.chronicleDispatchMalformed',
  'observability.snapshot-parse-error': 'problemCopy.recovery.snapshotParseError',
  'observability.event-write-failed': 'problemCopy.recovery.eventWriteFailed',
  'widget.start-failed': 'problemCopy.recovery.widgetStartFailed',
  'storage.db-vacuum-skipped': 'problemCopy.recovery.dbVacuumSkipped',
  'delivery.outcome-unknown': 'problemCopy.recovery.deliveryOutcomeUnknown',
  'agent.tool-outcome-unknown': 'problemCopy.recovery.toolOutcomeUnknown',
  'storage.duplicate-keys': 'problemCopy.recovery.duplicateKeys',
  'task.outcome': 'problemCopy.recovery.taskOutcome',
  'aggregator.silent-streak': 'problemCopy.recovery.silentStreak',
  'aggregator.error-streak': 'problemCopy.recovery.errorStreak',
  'inbound.journal-write-failed': 'problemCopy.recovery.inboundJournalWriteFailed',
  'inbound.replay-dead-letter': 'problemCopy.recovery.inboundReplayDeadLetter',
  'inbound.replay-deferred': 'problemCopy.recovery.inboundReplayDeferred',
  'inbound.route-failed': 'problemCopy.recovery.inboundRouteFailed',
  'capability.unavailable-invoked': 'problemCopy.recovery.capabilityUnavailableInvoked',
  'runtime.route-invalid': 'problemCopy.recovery.runtimeRouteInvalid',
  'channel.session-expired': 'problemCopy.recovery.channelSessionExpired',
} as const;

function recoveryNextStepMessage(kind: keyof typeof RECOVERY_NEXT_STEP_KEYS): MessageRef {
  return message(RECOVERY_NEXT_STEP_KEYS[kind], {});
}

export const RECOVERY_REGISTRY: Partial<Record<RuntimeEventKind, CoreRecoveryEntry>> = {
  'extension.handler-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '按 componentId 和 hook 定位扩展；门控拒绝需检查失败类别及原始错误，确认恢复后重试。',
    nextStepMessage: message('problemCopy.recovery.extensionHandlerFailed', {}),
    owner: 'host-entry',
  },
  'extension.service-start-failed': {
    recoveredBy: { kind: 'extension.started', dims: [{ detail: 'componentId' }, { detail: 'service' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '按 componentId 和 service 查看启动错误；降级运行的服务在修复后重启 Host 才会恢复。',
    nextStepMessage: message('problemCopy.recovery.extensionServiceStartFailed', {}),
    owner: 'host-entry',
  },
  'extension.service-stop-timeout': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '按 componentId 和 service 检查停止函数为何超时；下次停机前确认它能在时限内结束。',
    nextStepMessage: message('problemCopy.recovery.extensionServiceStopTimeout', {}),
    owner: 'host-entry',
  },
  'extension.service-skipped': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '按 unmet 找到没有运行的依赖服务，先修复它；修复后重启 Host，本服务才会启动。',
    nextStepMessage: message('problemCopy.recovery.extensionServiceSkipped', {}),
    owner: 'host-entry',
  },
  'extension.service-stop-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '按 componentId、service 和 reason 查看封口或停止为何失败；截断的工作会在下次启动时重放。',
    nextStepMessage: message('problemCopy.recovery.extensionServiceStopFailed', {}),
    owner: 'host-entry',
  },
  'delivery.retry-scheduled': {
    recoveredBy: { kind: 'delivery.delivered', dims: [{ detail: 'messageId' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '消息仍在重试；若长时间未解决，检查目标渠道连通性与凭据。',
    nextStepMessage: recoveryNextStepMessage('delivery.retry-scheduled'),
    owner: 'delivery',
  },
  'delivery.permanent-cancelled': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '消息已永久取消；检查该频道出口配置并决定是否人工重发。',
    nextStepMessage: recoveryNextStepMessage('delivery.permanent-cancelled'),
    owner: 'delivery',
  },
  'delivery.attachment-missing': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '正文已送达但声明的附件不存在；检查 agent 是否真的写入了会话 outbox，必要时让它重发该文件。',
    nextStepMessage: recoveryNextStepMessage('delivery.attachment-missing'),
    owner: 'session-manager',
  },

  'learning.preflight-rejected': {
    recoveredBy: { kind: 'delivery.delivered', dims: ['sessionId'] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '该学习回复未通过投递前校验，已取消而非重试；按 reason 检查 manifest 版本、episode 阶段或课程激活状态。',
    nextStepMessage: recoveryNextStepMessage('learning.preflight-rejected'),
    owner: 'delivery',
  },

  'agent.review-fork-failed': {
    recoveredBy: { kind: 'agent.review-fork-completed', dims: ['agentGroupId'] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该 provider 的会话记录后重新发起复盘，或重新登录（凭据类失败）。',
    nextStepMessage: recoveryNextStepMessage('agent.review-fork-failed'),
    owner: 'agent-runner',
  },
  'agent.sdk-error': {
    recoveredBy: { kind: 'task.outcome', dims: ['sessionId'], completedTaskOutcome: true },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查模型服务状态与凭据；若是限流/配额，等待窗口重置后重试。',
    nextStepMessage: recoveryNextStepMessage('agent.sdk-error'),
    owner: 'agent-runner',
  },
  'agent.tool-guard-start-failed': {
    recoveredBy: { kind: 'agent.tool-guard-started', dims: ['sessionId'] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '系统会自动重试；反复出现时查看事件里每次尝试的失败原因。',
    nextStepMessage: recoveryNextStepMessage('agent.tool-guard-start-failed'),
    owner: 'agent-runner',
  },
  'agent.mcp-tool-error': {
    recoveredBy: { kind: 'agent.mcp-tool-succeeded', dims: ['agentGroupId', { detail: 'tool' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查原始错误并修正参数；同一智能体后续成功使用该工具后会自动解除。',
    nextStepMessage: recoveryNextStepMessage('agent.mcp-tool-error'),
    owner: 'agent-runner',
  },
  'agent.mcp-tool-not-selected': {
    recoveredBy: { kind: 'agent.mcp-tool-succeeded', dims: ['agentGroupId', { detail: 'tool' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '确认这个组是否该有这个工具；需要就在组配置里加上，之后成功调用时会自动解除，不需要就不用处理。',
    nextStepMessage: recoveryNextStepMessage('agent.mcp-tool-not-selected'),
    owner: 'agent-runner',
  },
  'group-config.tool-mention-gap': {
    recoveredBy: { kind: 'group-config.tool-mentions-matched', dims: ['agentGroupId'] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '确认这个组是否该有这些工具：需要就在组配置里加上，不需要就改掉提到它们的说明；下次启动时一致就会自动解除。',
    nextStepMessage: recoveryNextStepMessage('group-config.tool-mention-gap'),
    owner: 'container-runner',
  },
  'agent.chronicle-ingest-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查 chronicle 摄取错误详情，确认消息格式或存储可用性。',
    nextStepMessage: recoveryNextStepMessage('agent.chronicle-ingest-failed'),
    owner: 'agent-runner',
  },
  'agent.turn-hook-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '按事件的 hookOwner 字段定位负责模块；hook 失败不影响该 turn 本身是否完成，检查该模块的报错详情后判断是否需要修复。',
    nextStepMessage: recoveryNextStepMessage('agent.turn-hook-failed'),
    owner: 'agent-runner',
  },
  'agent.unknown-destination': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该目的地名是否已从路由配置中删除或改名；确认这是配置漂移还是模型幻觉。',
    nextStepMessage: recoveryNextStepMessage('agent.unknown-destination'),
    owner: 'agent-runner',
  },
  'agent.no-message-blocks': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该会话的目的地配置与提示词模板，确认为何本轮没有产生可投递的消息块。',
    nextStepMessage: recoveryNextStepMessage('agent.no-message-blocks'),
    owner: 'agent-runner',
  },
  'agent.outbound-write-degraded': {
    recoveredBy: { kind: 'agent.inbound-read-verified', dims: ['sessionId', { detail: 'stage' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查会话数据库的原始错误与读取验证记录；收件库读取成功不能证明出站库句柄已恢复。',
    nextStepMessage: recoveryNextStepMessage('agent.outbound-write-degraded'),
    owner: 'agent-runner',
  },
  'session.chat-blocked-by-task': {
    recoveredBy: { kind: 'session.chat-block-cleared', dims: ['sessionId', { detail: 'blockingTaskId' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '等待后台任务结束后确认排队聊天已恢复投递；若持续阻塞，检查该任务的执行记录。',
    nextStepMessage: recoveryNextStepMessage('session.chat-blocked-by-task'),
    owner: 'host-sweep',
  },

  'container.killed': {
    recoveredBy: { kind: 'container.spawned', dims: ['sessionId'] },
    expireAfterDays: 3,
    nextStep: '检查该会话容器为何被回收（idle-ceiling/claim-stuck/absolute-ceiling），确认是否需要人工重启。',
    nextStepMessage: recoveryNextStepMessage('container.killed'),
    owner: 'host-sweep',
  },
  'container.exited': {
    recoveredBy: { kind: 'container.spawned', dims: ['sessionId'] },
    expireAfterDays: 3,
    nextStep: '检查退出码与是否疑似 OOM，必要时人工重启该会话容器。',
    nextStepMessage: recoveryNextStepMessage('container.exited'),
    owner: 'container-runner',
  },
  'container.image-missing': {
    recoveredBy: { kind: 'container.spawned', dims: [{ detail: 'image' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '按事件中的镜像名和修复命令恢复镜像，再启动 Host；分组镜像会按保存的包配置重建。',
    nextStepMessage: recoveryNextStepMessage('container.image-missing'),
    owner: 'container-runner',
  },
  'container.spawn-failed': {
    recoveredBy: { kind: 'container.spawned', dims: ['sessionId'] },
    expireAfterDays: 3,
    nextStep: '按报错原文检查该智能体的运行配置和容器环境；修好后下一次唤醒会自动启动，不需要重发消息。',
    nextStepMessage: recoveryNextStepMessage('container.spawn-failed'),
    owner: 'container-runner',
  },
  'container.heartbeat-stale': {
    recoveredBy: { kind: 'container.spawned', dims: ['sessionId'] },
    expireAfterDays: 3,
    nextStep: '容器心跳过期；检查该会话容器是否卡死，必要时人工停止后重启。',
    nextStepMessage: recoveryNextStepMessage('container.heartbeat-stale'),
    owner: 'agent-runner',
  },

  'routing.dropped': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该消息的路由绑定、权限与网关过滤配置。',
    nextStepMessage: recoveryNextStepMessage('routing.dropped'),
    owner: 'router',
  },
  'routing.access-gate-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '按 detail.gate 定位失败的访问闸门，检查失败类别及原始错误；被拒的消息不会重放，恢复后需要发送者重新发送。',
    nextStepMessage: recoveryNextStepMessage('routing.access-gate-failed'),
    owner: 'router',
  },
  'routing.adapter-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该渠道适配器的连接状态与凭据。',
    nextStepMessage: recoveryNextStepMessage('routing.adapter-failed'),
    owner: 'router',
  },
  'security.mount-denied': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查容器挂载白名单配置是否需要为该路径新增授权。',
    nextStepMessage: recoveryNextStepMessage('security.mount-denied'),
    owner: 'mount-security',
  },
  'security.unauthorized-clicker': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '确认该审批点击是否为探测行为；必要时检查审批链接分发范围。',
    nextStepMessage: recoveryNextStepMessage('security.unauthorized-clicker'),
    owner: 'permissions',
  },
  'security.attachment-rejected': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查附件大小/路径/频率限制是否需要调整，或提醒发送方调整附件。',
    nextStepMessage: recoveryNextStepMessage('security.attachment-rejected'),
    owner: 'session-manager',
  },

  'schedule.task-failed-after-max-retries': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '任务已用尽自动重试次数；检查最近错误并手动恢复或重新入队该任务。',
    nextStepMessage: recoveryNextStepMessage('schedule.task-failed-after-max-retries'),
    owner: 'host-sweep',
  },
  'schedule.failure-receipt-undeliverable': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '该任务失败后没有可投递的通知目标；在运行面板查看同一任务的失败问题并决定是否重新入队。',
    nextStepMessage: recoveryNextStepMessage('schedule.failure-receipt-undeliverable'),
    owner: 'scheduling',
  },
  'schedule.task-parked': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '任务按 fail-closed 策略停放；核实崩溃前副作用是否已发生，再决定用 resume_task 恢复，或放弃该次执行。',
    nextStepMessage: recoveryNextStepMessage('schedule.task-parked'),
    owner: 'host-sweep',
  },
  'schedule.recurrence-compute-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该任务的 recurrence 表达式是否合法。',
    nextStepMessage: recoveryNextStepMessage('schedule.recurrence-compute-failed'),
    owner: 'scheduling',
  },

  'chronicle.dispatch-malformed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该 dispatch 载荷格式，确认上游序列化是否漂移。',
    nextStepMessage: recoveryNextStepMessage('chronicle.dispatch-malformed'),
    owner: 'chronicle-host',
  },

  'observability.snapshot-parse-error': {
    recoveredBy: {
      kind: 'observability.snapshot-source-checked',
      dims: ['sessionId', { detail: 'source' }, { detail: 'error' }],
    },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该来源（inbound/outbound/heartbeat）的快照格式是否发生漂移。',
    nextStepMessage: recoveryNextStepMessage('observability.snapshot-parse-error'),
    owner: 'cross-cutting',
  },
  'observability.event-write-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查事件写入失败原因；若持续发生，确认磁盘/central DB 是否健康。',
    nextStepMessage: recoveryNextStepMessage('observability.event-write-failed'),
    owner: 'cross-cutting',
  },

  'storage.db-vacuum-skipped': {
    recoveredBy: { kind: 'storage.db-vacuumed', dims: [{ detail: 'database' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '中心库有大量可回收空间但启动时没有执行 VACUUM；按事件里的目录和所需空间腾出磁盘，或查看原始错误，下次启动 Host 会自动重试。',
    nextStepMessage: recoveryNextStepMessage('storage.db-vacuum-skipped'),
    owner: 'host-entry',
  },

  'storage.duplicate-keys': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '会话库里同一个任务系列有不止一条待执行行，唯一索引没有建；按 keys 查看这些系列，取消多余的一条，下次打开会话库时自动建索引。',
    nextStepMessage: recoveryNextStepMessage('storage.duplicate-keys'),
    owner: 'session-manager',
  },

  'agent.tool-outcome-unknown': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '容器在工具调用中途结束，这次调用的结果未知，系统不会自动重跑；按 toolName 和 messageId 核实外部副作用是否已经发生，再决定是否手动补做。',
    nextStepMessage: recoveryNextStepMessage('agent.tool-outcome-unknown'),
    owner: 'agent-runner',
  },

  'delivery.outcome-unknown': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      'Host 在发送途中退出，不知道渠道是否已经收到这条消息，所以没有重发；到渠道里确认对方是否收到，没收到就在问题详情里重试投递，收到了就取消。',
    nextStepMessage: recoveryNextStepMessage('delivery.outcome-unknown'),
    owner: 'delivery',
  },

  'widget.start-failed': {
    recoveredBy: { kind: 'widget.started', dims: [{ detail: 'host' }, { detail: 'port' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: 'Widget 监听未启动；检查事件中的 host、port 与原始错误，确认端口冲突或资源初始化失败后重启宿主。',
    nextStepMessage: recoveryNextStepMessage('widget.start-failed'),
    owner: 'host-entry',
  },

  'task.outcome': {
    recoveredBy: { kind: 'task.outcome', dims: ['agentGroupId', { detail: 'seriesId' }], successfulTaskOutcome: true },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '检查该轮任务为何未产生任何可观察结果（无文件变更/消息/外部调用）。',
    nextStepMessage: recoveryNextStepMessage('task.outcome'),
    owner: 'agent-runner',
  },
  'aggregator.silent-streak': {
    expireAfterDays: 3,
    nextStep: '检查该系列最近几次运行为何持续无产出。',
    nextStepMessage: recoveryNextStepMessage('aggregator.silent-streak'),
    owner: 'runtime-aggregator',
  },
  'aggregator.error-streak': {
    recoveredBy: { kind: 'task.outcome', dims: [{ detail: 'seriesId' }], successfulTaskOutcome: true },
    expireAfterDays: 3,
    nextStep: '检查该系列最近几次运行的错误详情，确认是否为同一根因。',
    nextStepMessage: recoveryNextStepMessage('aggregator.error-streak'),
    owner: 'runtime-aggregator',
  },

  'inbound.journal-write-failed': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '收件日志写入失败，消息可能面临丢失；检查磁盘状态并确认上游位点。',
    nextStepMessage: recoveryNextStepMessage('inbound.journal-write-failed'),
    owner: 'inbound',
  },
  'inbound.replay-dead-letter': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '该消息已被判定为死信；检查重放窗口和上游位点，决定是否需要人工补发。',
    nextStepMessage: recoveryNextStepMessage('inbound.replay-dead-letter'),
    owner: 'inbound',
  },
  'channel.session-expired': {
    recoveredBy: { kind: 'channel.session-restored', dims: [{ detail: 'channelType' }, { detail: 'accountId' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '渠道登录失效，轮询每小时重试一次；一小时后仍未恢复就重新扫码登录。',
    nextStepMessage: recoveryNextStepMessage('channel.session-expired'),
    owner: 'inbound',
  },
  'inbound.replay-deferred': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '启动重放被推迟且日志中仍有滞留行；确认锁持有方/网络状态后重启宿主以触发重放。',
    nextStepMessage: recoveryNextStepMessage('inbound.replay-deferred'),
    owner: 'inbound',
  },
  'inbound.route-failed': {
    recoveredBy: { kind: 'inbound.route-recovered', dims: [{ detail: 'idemKey' }] },
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep: '消息分发失败，正在按退避自动重试；反复失败时看错误详情，累计 8 次后转为死信。',
    nextStepMessage: recoveryNextStepMessage('inbound.route-failed'),
    owner: 'inbound',
  },

  'capability.unavailable-invoked': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '此部署未提供该能力（NANOCLAW_UNAVAILABLE_CAPABILITIES）；按 entryPoint 找到仍在调用它的技能、提示或配置并移除，或在具备该能力的主机上运行。',
    nextStepMessage: recoveryNextStepMessage('capability.unavailable-invoked'),
    owner: 'capabilities',
  },
  'runtime.route-invalid': {
    expireAfterDays: DEFAULT_EXPIRE_DAYS,
    nextStep:
      '打开该智能体的运行路由配置，补全 Agent 运行时、原生模型和认证方式；API Key 路由还必须选择协议兼容的出口。修复并重建前不要恢复已停放消息。',
    nextStepMessage: recoveryNextStepMessage('runtime.route-invalid'),
    owner: 'container-runner',
  },
};

export function getRecoveryEntry(kind: string): RecoveryEntry | undefined {
  return (RECOVERY_REGISTRY as Record<string, RecoveryEntry>)[kind] ?? registeredRecoveryEntry(kind);
}

export function recoveryEntries(): Array<[string, RecoveryEntry]> {
  const entries: Array<[string, RecoveryEntry]> = Object.entries(RECOVERY_REGISTRY as Record<string, RecoveryEntry>);
  for (const kind of ALL_KINDS) {
    const entry = registeredRecoveryEntry(kind);
    if (entry) entries.push([kind, entry]);
  }
  return entries;
}

function registeredRecoveryEntry(kind: string): RecoveryEntry | undefined {
  const registration = registeredEventKind(kind);
  const recovery = registration?.kind.recovery;
  if (!registration || !recovery) return undefined;
  return {
    ...(recovery.recoveredBy
      ? {
          recoveredBy: {
            kind: recovery.recoveredBy.kind as RuntimeEventKind,
            dims: recovery.recoveredBy.dims.map((dim) => (typeof dim === 'string' ? dim : { detail: dim.detail })),
          },
        }
      : {}),
    ...(recovery.resolvedReceipt ? { resolvedReceipt: true } : {}),
    expireAfterDays: recovery.expireAfterDays,
    nextStep: recovery.nextStep,
    ...(recovery.nextStepMessage ? { nextStepMessage: recovery.nextStepMessage } : {}),
    owner: registration.kind.owner ?? registration.extensionId,
  };
}

export function isSuccessOnlyKind(kind: string): boolean {
  return SUCCESS_ONLY_KINDS.has(kind) || registeredEventKind(kind)?.kind.successOnly === true;
}

export function successOnlyOwner(kind: string): string | null {
  const core = (SUCCESS_ONLY_OWNERS as Record<string, string | undefined>)[kind];
  if (core) return core;
  const registration = registeredEventKind(kind);
  return registration?.kind.successOnly ? (registration.kind.owner ?? registration.extensionId) : null;
}

export function installRegisteredEventKinds(entries: readonly RegisteredEventKind[]): void {
  const catalog: ReadonlySet<string> = new Set(ALL_KINDS);
  for (const { extensionId, kind } of entries) {
    if (!catalog.has(kind.kind)) {
      throw new Error(
        `${extensionId} registers event kind ${kind.kind}, which the shared event catalog does not declare`,
      );
    }
    if (kind.kind in RECOVERY_REGISTRY || SUCCESS_ONLY_KINDS.has(kind.kind)) {
      throw new Error(`${extensionId} registers event kind ${kind.kind}, which the core recovery tables already own`);
    }
    if (Boolean(kind.recovery) === Boolean(kind.successOnly)) {
      throw new Error(
        `${extensionId} registers event kind ${kind.kind} with neither or both of recovery and successOnly`,
      );
    }
    const recoveredBy = kind.recovery?.recoveredBy?.kind;
    if (recoveredBy !== undefined && !catalog.has(recoveredBy)) {
      throw new Error(
        `${extensionId} resolves ${kind.kind} by ${recoveredBy}, which the shared event catalog does not declare`,
      );
    }
  }
  setRegisteredEventKinds(entries);
}
