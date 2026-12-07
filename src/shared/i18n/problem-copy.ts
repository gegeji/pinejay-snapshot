export const recoveryNextStepDefinitions = {
  'problemCopy.recovery.generic': {},
  'problemCopy.recovery.extensionHandlerFailed': {},
  'problemCopy.recovery.extensionServiceStartFailed': {},
  'problemCopy.recovery.extensionServiceStopTimeout': {},
  'problemCopy.recovery.extensionServiceSkipped': {},
  'problemCopy.recovery.extensionServiceStopFailed': {},
  'problemCopy.recovery.deliveryRetryScheduled': {},
  'problemCopy.recovery.deliveryPermanentCancelled': {},
  'problemCopy.recovery.deliveryAttachmentMissing': {},
  'problemCopy.recovery.learningPreflightRejected': {},
  'problemCopy.recovery.reviewForkFailed': {},
  'problemCopy.recovery.sdkError': {},
  'problemCopy.recovery.toolGuardStartFailed': {},
  'problemCopy.recovery.mcpToolError': {},
  'problemCopy.recovery.mcpToolNotSelected': {},
  'problemCopy.recovery.toolMentionGap': {},
  'problemCopy.recovery.chronicleIngestFailed': {},
  'problemCopy.recovery.turnHookFailed': {},
  'problemCopy.recovery.unknownDestination': {},
  'problemCopy.recovery.noMessageBlocks': {},
  'problemCopy.recovery.outboundWriteDegraded': {},
  'problemCopy.recovery.chatBlockedByTask': {},
  'problemCopy.recovery.containerKilled': {},
  'problemCopy.recovery.containerExited': {},
  'problemCopy.recovery.containerImageMissing': {},
  'problemCopy.recovery.containerHeartbeatStale': {},
  'problemCopy.recovery.containerSpawnFailed': {},
  'problemCopy.recovery.routingDropped': {},
  'problemCopy.recovery.routingAdapterFailed': {},
  'problemCopy.recovery.routingAccessGateFailed': {},
  'problemCopy.recovery.mountDenied': {},
  'problemCopy.recovery.unauthorizedClicker': {},
  'problemCopy.recovery.attachmentRejected': {},
  'problemCopy.recovery.taskFailedAfterMaxRetries': {},
  'problemCopy.recovery.taskParked': {},
  'problemCopy.recovery.recurrenceComputeFailed': {},
  'problemCopy.recovery.installFailed': {},
  'problemCopy.recovery.rebuildFailed': {},
  'problemCopy.recovery.chronicleApplyFailed': {},
  'problemCopy.recovery.chronicleDispatchMalformed': {},
  'problemCopy.recovery.chronicleAccessDenied': {},
  'problemCopy.recovery.chronicleActorOverridden': {},
  'problemCopy.recovery.snapshotParseError': {},
  'problemCopy.recovery.eventWriteFailed': {},
  'problemCopy.recovery.acceptProbeFailed': {},
  'problemCopy.recovery.upstreamDegraded': {},
  'problemCopy.recovery.widgetStartFailed': {},
  'problemCopy.recovery.dbVacuumSkipped': {},
  'problemCopy.recovery.deliveryOutcomeUnknown': {},
  'problemCopy.recovery.toolOutcomeUnknown': {},
  'problemCopy.recovery.duplicateKeys': {},
  'problemCopy.recovery.nmemCliRepair': {},
  'problemCopy.recovery.weatherSource': {},
  'problemCopy.recovery.wordDailyTarget': {},
  'problemCopy.recovery.weatherRecovered': {},
  'problemCopy.recovery.weatherDigestData': {},
  'problemCopy.recovery.backupStale': {},
  'problemCopy.recovery.backupRecovered': {},
  'problemCopy.recovery.weatherBudget': {},
  'problemCopy.recovery.weatherWechatMirror': {},
  'problemCopy.recovery.taskOutcome': {},
  'problemCopy.recovery.silentStreak': {},
  'problemCopy.recovery.errorStreak': {},
  'problemCopy.recovery.inboundJournalWriteFailed': {},
  'problemCopy.recovery.inboundReplayDeadLetter': {},
  'problemCopy.recovery.inboundReplayDeferred': {},
  'problemCopy.recovery.inboundRouteFailed': {},
  'problemCopy.recovery.channelSessionExpired': {},
  'problemCopy.recovery.feedScoreWriteFailed': {},
  'problemCopy.recovery.emailDigestEvidenceDowngraded': {},
  'problemCopy.recovery.emailFetchStale': {},
  'problemCopy.recovery.emailFetchRecovered': {},
  'problemCopy.recovery.emailGateFailed': {},
  'problemCopy.recovery.soulMailWakeFailed': {},
  'problemCopy.recovery.soulWakeFailed': {},
  'problemCopy.recovery.wikiMemoryWritebackFailed': {},
  'problemCopy.recovery.capabilityUnavailableInvoked': {},
  'problemCopy.recovery.xAuthSessionExpired': {},
  'problemCopy.recovery.runtimeRouteInvalid': {},
  'problemCopy.recovery.failureReceiptUndeliverable': {},
  'problemCopy.recovery.findingCaseStalled': {},
} as const;

export const problemCopyDefinitions = {
  ...recoveryNextStepDefinitions,
  'problemCopy.taskEmpty.title.named': {
    seriesId: 'string',
  },
  'problemCopy.taskEmpty.title.unnamed': {},
  'problemCopy.taskEmpty.diagnosis': {},
  'problemCopy.taskEmpty.impact': {},
  'problemCopy.taskEmpty.recommendation': {},
  'problemCopy.noMessageTask.title': {},
  'problemCopy.noMessageTask.diagnosis': {},
  'problemCopy.noMessageTask.impact': {},
  'problemCopy.noMessageTask.recommendation': {},
  'problemCopy.noMessage.title.chat': {},
  'problemCopy.noMessage.title.other': {},
  'problemCopy.noMessage.diagnosis': {},
  'problemCopy.noMessage.impact': {},
  'problemCopy.noMessage.recommendation': {},
  'problemCopy.toolGuardStart.title': {},
  'problemCopy.toolGuardStart.diagnosis': {},
  'problemCopy.toolGuardStart.impact': {},
  'problemCopy.toolGuardStart.recommendation': {},
  'problemCopy.toolMentionGap.title': { tools: 'string' },
  'problemCopy.toolMentionGap.diagnosis': { group: 'string' },
  'problemCopy.toolMentionGap.impact': {},
  'problemCopy.toolMentionGap.recommendation': {},
  'problemCopy.toolNotSelected.title': { tool: 'string' },
  'problemCopy.toolNotSelected.diagnosis': { group: 'string' },
  'problemCopy.toolNotSelected.impact': {},
  'problemCopy.toolNotSelected.recommendation': {},
  'problemCopy.outboundWrite.title.inbound': {},
  'problemCopy.outboundWrite.title.outbound': {},
  'problemCopy.outboundWrite.diagnosis.inbound': {},
  'problemCopy.outboundWrite.diagnosis.outbound': {},
  'problemCopy.outboundWrite.impact.recovered': {},
  'problemCopy.outboundWrite.impact.unconfirmed': {},
  'problemCopy.outboundWrite.recommendation': {},
  'problemCopy.chatBlocked.titleSeconds': {
    waiting: 'number',
    seconds: 'number',
  },
  'problemCopy.chatBlocked.titleMinutes': {
    waiting: 'number',
    minutes: 'number',
    seconds: 'number',
  },
  'problemCopy.chatBlocked.diagnosis.taskEnded': {
    seconds: 'number',
  },
  'problemCopy.chatBlocked.diagnosis.taskActive': {
    seconds: 'number',
  },
  'problemCopy.chatBlocked.impact': {},
  'problemCopy.chatBlocked.recommendation': {},
  'problemCopy.unknownDestination.title': {
    toName: 'string',
  },
  'problemCopy.unknownDestination.titleUnknown': {},
  'problemCopy.unknownDestination.diagnosis': {},
  'problemCopy.unknownDestination.impact': {},
  'problemCopy.unknownDestination.recommendation': {},
  'problemCopy.acceptProbe.title': {
    portName: 'string',
  },
  'problemCopy.acceptProbe.titleUnknown': {},
  'problemCopy.acceptProbe.diagnosis': {},
  'problemCopy.acceptProbe.impact': {},
  'problemCopy.acceptProbe.recommendation': {},
  'problemCopy.containerKilled.title.unknown': {},
  'problemCopy.containerKilled.title.manual': {},
  'problemCopy.containerKilled.title.idle-ceiling': {},
  'problemCopy.containerKilled.title.claim-stuck': {},
  'problemCopy.containerKilled.title.absolute-ceiling': {},
  'problemCopy.containerKilled.diagnosis': {},
  'problemCopy.containerKilled.impact': {},
  'problemCopy.containerKilled.recommendation.manual': {},
  'problemCopy.containerKilled.recommendation.automatic': {},
  'problemCopy.containerExited.title.oom': {},
  'problemCopy.containerExited.title.planned': {},
  'problemCopy.containerExited.title.unexpected': {
    code: 'string',
  },
  'problemCopy.containerExited.title.unexpectedUnknown': {},
  'problemCopy.containerExited.diagnosis.oom': {},
  'problemCopy.containerExited.diagnosis.planned': {},
  'problemCopy.containerExited.diagnosis.unexpected': {},
  'problemCopy.containerExited.impact.planned': {},
  'problemCopy.containerExited.impact.unexpected': {},
  'problemCopy.containerExited.recommendation.oom': {},
  'problemCopy.containerExited.recommendation.unexpected': {},
  'problemCopy.sdkError.title': {
    classification: 'string',
  },
  'problemCopy.sdkError.diagnosis': {},
  'problemCopy.sdkError.impact': {},
  'problemCopy.sdkError.recommendation.rateLimit': {},
  'problemCopy.sdkError.recommendation.capacity': {},
  'problemCopy.sdkError.recommendation.auth': {},
  'problemCopy.sdkError.recommendation.other': {},
  'problemCopy.deliveryRetry.title': {},
  'problemCopy.deliveryRetry.diagnosis': {},
  'problemCopy.deliveryRetry.impact': {},
  'problemCopy.deliveryRetry.recommendation': {},
  'problemCopy.snapshotParse.title.inbound': {},
  'problemCopy.snapshotParse.title.other': {},
  'problemCopy.snapshotParse.diagnosis': {},
  'problemCopy.snapshotParse.impact': {},
  'problemCopy.snapshotParse.recommendation': {},
  'problemCopy.deliveryCancelled.title.exhausted': {},
  'problemCopy.deliveryCancelled.title.other': {},
  'problemCopy.deliveryCancelled.diagnosis.exhausted': {},
  'problemCopy.deliveryCancelled.diagnosis.other': {},
  'problemCopy.deliveryCancelled.impact': {},
  'problemCopy.deliveryCancelled.recommendation': {},
  'problemCopy.routingDropped.title.filtered': {},
  'problemCopy.routingDropped.title.other': {},
  'problemCopy.routingDropped.diagnosis': {},
  'problemCopy.routingDropped.impact': {},
  'problemCopy.routingDropped.recommendation': {},
  'problemCopy.silentStreak.title.named': {
    seriesId: 'string',
  },
  'problemCopy.silentStreak.title.unnamed': {},
  'problemCopy.silentStreak.diagnosis.count': {
    count: 'number',
  },
  'problemCopy.silentStreak.diagnosis.unknownCount': {},
  'problemCopy.silentStreak.impact': {},
  'problemCopy.silentStreak.recommendation': {},
  'problemCopy.errorStreak.title.named': {
    seriesId: 'string',
  },
  'problemCopy.errorStreak.title.unnamed': {},
  'problemCopy.errorStreak.diagnosis.count': {
    count: 'number',
  },
  'problemCopy.errorStreak.diagnosis.unknownCount': {},
  'problemCopy.errorStreak.impact': {},
  'problemCopy.errorStreak.recommendation': {},
  'problemCopy.reviewFork.title.auth': {},
  'problemCopy.reviewFork.title.other': {},
  'problemCopy.reviewFork.diagnosis.auth': {
    provider: 'string',
  },
  'problemCopy.reviewFork.diagnosis.authGeneric': {},
  'problemCopy.reviewFork.diagnosis.other': {
    provider: 'string',
  },
  'problemCopy.reviewFork.diagnosis.otherGeneric': {},
  'problemCopy.reviewFork.impact': {},
  'problemCopy.reviewFork.recommendation.auth': {
    provider: 'string',
  },
  'problemCopy.reviewFork.recommendation.authGeneric': {},
  'problemCopy.reviewFork.recommendation.other': {},
  'problemCopy.reviewFork.disambiguated.auth': {},
  'problemCopy.reviewFork.disambiguated.authProvider': { provider: 'string' },
  'problemCopy.reviewFork.disambiguated.timeout': {},
  'problemCopy.reviewFork.disambiguated.timeoutProvider': { provider: 'string' },
  'problemCopy.reviewFork.disambiguated.rateLimit': {},
  'problemCopy.reviewFork.disambiguated.rateLimitProvider': { provider: 'string' },
  'problemCopy.reviewFork.disambiguated.runtime': {},
  'problemCopy.reviewFork.disambiguated.runtimeProvider': { provider: 'string' },
  'problemCopy.reviewFork.disambiguated.provider': { provider: 'string' },
  'problemCopy.evidence.execution.delivery': { channel: 'string', id: 'string' },
  'problemCopy.evidence.execution.deliveryUnspecified': { id: 'string' },
  'problemCopy.evidence.execution.deliveryTelegram': { id: 'string' },
  'problemCopy.evidence.execution.deliveryWechat': { id: 'string' },
  'problemCopy.evidence.execution.deliveryWhatsApp': { id: 'string' },
  'problemCopy.evidence.execution.container': { id: 'string' },
  'problemCopy.evidence.execution.reviewFork': { id: 'string', provider: 'string' },
  'problemCopy.evidence.execution.reviewForkGeneric': { id: 'string' },
  'problemCopy.evidence.execution.snapshotInbound': {},
  'problemCopy.evidence.execution.snapshotRuntime': {},
  'problemCopy.toolCall.title.named': {
    tool: 'string',
  },
  'problemCopy.toolCall.title.unnamed': {},
  'problemCopy.toolCall.title.input': {},
  'problemCopy.toolCall.title.service': {},
  'problemCopy.toolCall.diagnosis.service': {},
  'problemCopy.toolCall.diagnosis.input': {},
  'problemCopy.toolCall.diagnosis.operation': {},
  'problemCopy.toolCall.impact': {},
  'problemCopy.toolCall.recommendation.input': {},
  'problemCopy.toolCall.recommendation.operation': {},
  'problemCopy.scheduleFailed.title': {},
  'problemCopy.scheduleFailed.diagnosis': {},
  'problemCopy.scheduleFailed.impact': {},
  'problemCopy.scheduleFailed.recommendation': {},
  'problemCopy.scheduleFailed.namedTitle': { task: 'string' },
  'problemCopy.receiptUndeliverable.title': { task: 'string' },
  'problemCopy.receiptUndeliverable.diagnosis': {},
  'problemCopy.receiptUndeliverable.impact': {},
  'problemCopy.receiptUndeliverable.recommendation': {},
  'problemCopy.findingCaseStalled.title.reviewBacklog': {},
  'problemCopy.findingCaseStalled.title.dailyLimit': {},
  'problemCopy.findingCaseStalled.title.failedRepeatedly': {},
  'problemCopy.findingCaseStalled.diagnosis.reviewBacklog': { count: 'number', hours: 'number' },
  'problemCopy.findingCaseStalled.diagnosis.dailyLimit': { count: 'number' },
  'problemCopy.findingCaseStalled.diagnosis.failedRepeatedly': { count: 'number' },
  'problemCopy.findingCaseStalled.impact': {},
  'problemCopy.findingCaseStalled.recommendation': {},
  'problemCopy.deliveryGeneric.title': {},
  'problemCopy.deliveryGeneric.impact': {},
  'problemCopy.deliveryGeneric.recommendation': {},
  'problemCopy.sdkDiagnosis.quota': {},
  'problemCopy.sdkDiagnosis.rate-limit': {},
  'problemCopy.sdkDiagnosis.capacity': {},
  'problemCopy.sdkDiagnosis.network': {},
  'problemCopy.sdkDiagnosis.auth': {},
  'problemCopy.sdkDiagnosis.context-overflow': {},
  'problemCopy.sdkDiagnosis.client-error': {},
  'problemCopy.sdkDiagnosis.unknown': {},
  'problemCopy.routingDiagnosis.no-binding': {},
  'problemCopy.routingDiagnosis.denied-by-owner': {},
  'problemCopy.routingDiagnosis.gate-filtered': {},
  'problemCopy.routingDiagnosis.not-engaged': {},
} as const;

export const problemCopyZhCN = {
  problemCopy: {
    recovery: {
      generic: '检查该事件的详细上下文以确定后续操作。',
      extensionHandlerFailed: '按 componentId 和 hook 定位扩展；门控拒绝需检查失败类别及原始错误，确认恢复后重试。',
      extensionServiceStartFailed: '按 componentId 和 service 查看启动错误；降级运行的服务在修复后重启 Host 才会恢复。',
      extensionServiceStopTimeout: '按 componentId 和 service 检查停止函数为何超时；下次停机前确认它能在时限内结束。',
      extensionServiceSkipped: '按 unmet 找到没有运行的依赖服务，先修复它；修复后重启 Host，本服务才会启动。',
      extensionServiceStopFailed:
        '按 componentId、service 和 reason 查看封口或停止为何失败；截断的工作会在下次启动时重放。',
      deliveryRetryScheduled: '消息仍在重试；若长时间未解决，检查目标渠道连通性与凭据。',
      deliveryPermanentCancelled: '消息已永久取消；检查该频道出口配置并决定是否人工重发。',
      deliveryAttachmentMissing:
        '正文已送达但声明的附件不存在；检查 agent 是否真的写入了会话 outbox，必要时让它重发该文件。',
      learningPreflightRejected:
        '该学习回复未通过投递前校验，已取消而非重试；按 reason 检查 manifest 版本、episode 阶段或课程激活状态。',
      reviewForkFailed: '检查该 provider 的会话记录后重新发起复盘，或重新登录（凭据类失败）。',
      toolGuardStartFailed: '系统会自动重试；反复出现时查看事件里每次尝试的失败原因。',
      sdkError: '检查模型服务状态与凭据；若是限流/配额，等待窗口重置后重试。',
      mcpToolError: '检查原始错误并修正参数；同一智能体后续成功使用该工具后会自动解除。',
      mcpToolNotSelected:
        '确认这个组是否该有这个工具；需要就在组配置里加上，之后成功调用时会自动解除，不需要就不用处理。',
      toolMentionGap:
        '确认这个组是否该有这些工具：需要就在组配置里加上，不需要就改掉提到它们的说明；下次启动时一致就会自动解除。',
      chronicleIngestFailed: '检查 chronicle 摄取错误详情，确认消息格式或存储可用性。',
      turnHookFailed:
        '按事件的 hookOwner 字段定位负责模块；hook 失败不影响该 turn 本身是否完成，检查该模块的报错详情后判断是否需要修复。',
      unknownDestination: '检查该目的地名是否已从路由配置中删除或改名；确认这是配置漂移还是模型幻觉。',
      noMessageBlocks: '检查该会话的目的地配置与提示词模板，确认为何本轮没有产生可投递的消息块。',
      outboundWriteDegraded: '检查会话数据库的原始错误与读取验证记录；收件库读取成功不能证明出站库句柄已恢复。',
      chatBlockedByTask: '等待后台任务结束后确认排队聊天已恢复投递；若持续阻塞，检查该任务的执行记录。',
      containerKilled: '检查该会话容器为何被回收（idle-ceiling/claim-stuck/absolute-ceiling），确认是否需要人工重启。',
      containerExited: '检查退出码与是否疑似 OOM，必要时人工重启该会话容器。',
      containerImageMissing: '按事件中的镜像名和修复命令恢复镜像，再启动 Host；分组镜像会按保存的包配置重建。',
      containerHeartbeatStale: '容器心跳过期；检查该会话容器是否卡死，必要时人工停止后重启。',
      containerSpawnFailed: '按报错原文检查该智能体的运行配置和容器环境；修好后下一次唤醒会自动启动，不需要重发消息。',
      routingDropped: '检查该消息的路由绑定、权限与网关过滤配置。',
      routingAdapterFailed: '检查该渠道适配器的连接状态与凭据。',
      routingAccessGateFailed:
        '按 detail.gate 定位失败的访问闸门，检查失败类别及原始错误；被拒的消息不会重放，恢复后需要发送者重新发送。',
      mountDenied: '检查容器挂载白名单配置是否需要为该路径新增授权。',
      unauthorizedClicker: '确认该审批点击是否为探测行为；必要时检查审批链接分发范围。',
      attachmentRejected: '检查附件大小/路径/频率限制是否需要调整，或提醒发送方调整附件。',
      taskFailedAfterMaxRetries: '任务已用尽自动重试次数；检查最近错误并手动恢复或重新入队该任务。',
      taskParked:
        '任务按 fail-closed 策略停放；核实崩溃前副作用是否已发生，再决定用 resume_task 恢复，或放弃该次执行。',
      recurrenceComputeFailed: '检查该任务的 recurrence 表达式是否合法。',
      installFailed: '检查依赖安装错误详情，确认包名/版本/网络可用性。',
      rebuildFailed: '检查镜像重建错误详情，确认 Dockerfile/Apple Container 构建上下文。',
      chronicleApplyFailed: '检查 chronicle 写入错误详情与重试状态。',
      chronicleDispatchMalformed: '检查该 dispatch 载荷格式，确认上游序列化是否漂移。',
      chronicleAccessDenied:
        '查看被拒绝的操作、入口和原因；确认该智能体的提示词或代码是否在调用它无权调用的 Chronicle 操作。',
      chronicleActorOverridden:
        '查看声称的署名和主机实际署名；确认该智能体的提示词或代码为什么用别的写入者的名字写史库。',
      snapshotParseError: '检查该来源（inbound/outbound/heartbeat）的快照格式是否发生漂移。',
      eventWriteFailed: '检查事件写入失败原因；若持续发生，确认磁盘/central DB 是否健康。',
      acceptProbeFailed: '主机自探测连续失败；检查 accept 路径是否卡死（fd 耗尽等），可能需要重启主机进程。',
      upstreamDegraded: '检查该来源的可达性、凭据和限额；来源恢复后问题自动解除。',
      widgetStartFailed:
        'Widget 监听未启动；检查事件中的 host、port 与原始错误，确认端口冲突或资源初始化失败后重启宿主。',
      duplicateKeys:
        '会话库里同一个任务系列有不止一条待执行行，唯一索引没有建；按 keys 查看这些系列，取消多余的一条，下次打开会话库时自动建索引。',
      toolOutcomeUnknown:
        '容器在工具调用中途结束，这次调用的结果未知，系统不会自动重跑；按 toolName 和 messageId 核实外部副作用是否已经发生，再决定是否手动补做。',
      deliveryOutcomeUnknown:
        'Host 在发送途中退出，不知道渠道是否已经收到这条消息，所以没有重发；到渠道里确认对方是否收到，没收到就在问题详情里重试投递，收到了就取消。',
      dbVacuumSkipped:
        '中心库有大量可回收空间但启动时没有执行 VACUUM；按事件里的目录和所需空间腾出磁盘，或查看原始错误，下次启动 Host 会自动重试。',
      nmemCliRepair: '检查 nmem 容器是否在运行，以及宿主上 nmem 命令行所在目录能否写入。',
      weatherSource: '检查天气来源的错误、最后成功时间及备用源状态。',
      wordDailyTarget:
        '按 targetChannelId 检查每日词组的目标逻辑频道：频道是否存在、有没有主绑定、绑定的聊天是否已登记；目标由 WORD_DAILY_DELIVER_VIA 指定，未设时为 word-daily。',
      weatherRecovered: '来源已恢复，核对最新数据时间。',
      weatherDigestData:
        '早报的这部分数据重试后仍未取到，早报文字已写明。检查该天气来源能否连上；下一次早报读到时自动恢复。',
      backupStale:
        '查看 Mac 上 NANOCLAW_BACKUP_DIR 指定目录的 receipts 子目录里的最新回执和日志，未设置时使用默认备份目录；拉取任务是否仍在 launchd 中启用。',
      backupRecovered: '备份已恢复，核对最新一次运行的时间。',
      weatherBudget: '检查和风账户用量及请求频率；达到上限后暂停请求，次日或次月预算自动恢复。',
      weatherWechatMirror:
        '早报或预警的微信副本没有发出：没有微信私聊，或有不止一个，或写入失败。按事件里的 reason 和 error 处理；修好后下一次早报或预警自动恢复，Telegram 那份不受影响。',
      taskOutcome: '检查该轮任务为何未产生任何可观察结果（无文件变更/消息/外部调用）。',
      silentStreak: '检查该系列最近几次运行为何持续无产出。',
      errorStreak: '检查该系列最近几次运行的错误详情，确认是否为同一根因。',
      inboundJournalWriteFailed: '收件日志写入失败，消息可能面临丢失；检查磁盘状态并确认上游位点。',
      inboundReplayDeadLetter: '该消息已被判定为死信；检查重放窗口和上游位点，决定是否需要人工补发。',
      inboundReplayDeferred: '启动重放被推迟且日志中仍有滞留行；确认锁持有方/网络状态后重启宿主以触发重放。',
      inboundRouteFailed: '消息分发失败，正在按退避自动重试；反复失败时看错误详情，累计 8 次后转为死信。',
      channelSessionExpired: '渠道登录失效，轮询每小时重试一次；一小时后仍未恢复就重新扫码登录。',
      feedScoreWriteFailed:
        '检查 feed.db 所在磁盘/挂载在事件发生时是否处于主机高负载竞态窗口；若持续复发（非孤立事件），需要专项定位写入竞态源头。',
      emailDigestEvidenceDowngraded:
        '按 issues 核对未通过的引用：链接注记、标点等格式差异说明归一化需要补充；改写或编造说明 Agent 未照抄原文。被降级的邮件保持未摘要，会在下一窗口重读。',
      emailFetchStale:
        '配置缺失时把 email-accounts.yaml 恢复到安装声明的配置根（该文件不受版本库管理）；没有成功抓取时查 Host 日志里的邮件抓取错误和账户凭据。',
      emailFetchRecovered: '邮件抓取已恢复，核对最近一次成功抓取的时间和未摘要的积压邮件。',
      emailGateFailed:
        '按 error 判断：额度或登录错误先恢复 Host 的 ChatGPT 登录；结构不合格或超时属于偶发，邮件会在下次抓取后重试，最多三次。闸门判不了的邮件 Soul 只看得到发件人和主题。',
      soulWakeFailed:
        '按 reason 判断：task-failed 或 stalled 看这次任务的会话日志；no-private-chat 说明 Soul 的对话没有绑私聊，或 soul_agent 的发送目的地里没有这个私聊，先补好；insert-failed 看 error，这一次会用同一个任务重试。其余原因下这次的内容不再交给 Soul，下一次照常。',
      soulMailWakeFailed:
        '按 reason 判断：task-failed 或 stalled 看这次任务的会话日志；no-private-chat 说明 Soul 的对话没有绑私聊，或 soul_agent 的发送目的地里没有这个私聊，先补好；insert-failed 看 error，这一批会用同一个任务重试。其余原因下这批邮件不再交给 Soul，下一批照常。',
      wikiMemoryWritebackFailed:
        '按 reason 判断：cli-failed 或 missing-cli 看 error，检查记忆库地址、密钥和 Host 上的 nmem 命令行，恢复后会自动重试；label-mismatch 说明这一页编号下的记忆被改过标签，Host 不覆盖也不删除，到记忆库里看这条记忆，删掉或补回“百科页”和页面标签后会重试；rejected 说明记忆库拒收了这一版的内容（error 里是 400、413 或 422），这一版不再重试，页面改出新版本后自动再写，同一页反复出现就登记问题。要停掉写回，把 NANOCLAW_WIKI_MEMORY_WRITEBACK 设为 off。',
      capabilityUnavailableInvoked:
        '此部署未提供该能力（NANOCLAW_UNAVAILABLE_CAPABILITIES）；按 entryPoint 找到仍在调用它的技能、提示或配置并移除，或在具备该能力的主机上运行。',
      xAuthSessionExpired:
        'X 登录已失效：在 Mac 上运行 pnpm exec tsx scripts/x-auth-sync.ts，把 Edge 里的 X 登录重新同步到服务器；Edge 里没有登录 X 时先登录。不需要重启 Host。',
      runtimeRouteInvalid:
        '打开该智能体的运行路由配置，补全 Agent 运行时、原生模型和认证方式；API Key 路由还必须选择协议兼容的出口。修复并重建前不要恢复已停放消息。',
      failureReceiptUndeliverable:
        '该任务失败后没有可投递的通知目标；在运行面板查看同一任务的失败问题并决定是否重新入队。',
      findingCaseStalled:
        '打开系统核查页，看处理失败的疑点和运行问题里记下的原因；多半是某个模型的凭据失效或额度用完。',
    },
    taskEmpty: {
      title: {
        named: '任务空跑：{{seriesId}}',
        unnamed: '任务空跑：未命名系列',
      },
      diagnosis: '本轮任务运行完成，但没有产生任何可观察的结果（无文件变更、无消息、无外部调用）。',
      impact: '这个系列既定的工作这一轮可能没有真正执行。',
      recommendation: '检查该系列最近的运行日志，确认任务逻辑是否被正确触发。',
    },
    noMessageTask: {
      title: '后台任务本轮没有产出可投递的消息',
      diagnosis: '该任务回合已经结束，没有可投递消息。',
      impact: '仅记录本轮任务输出。',
      recommendation: '查看任务结果和执行记录，确认是否产生预期结果；如有聊天等待，查看聊天阻塞问题。',
    },
    noMessage: {
      title: {
        chat: '回合结束但没有回复发出',
        other: 'Agent 输出未生成任何消息',
      },
      diagnosis: 'Agent 产生了文本结果，但没有匹配到可投递的消息块，也没有可用的兜底投递渠道。',
      impact: '这一轮的回复内容被丢弃，对方没有收到任何回复。',
      recommendation: '检查该会话的目的地配置与提示词模板，确认为何没有产生消息块。',
    },
    toolGuardStart: {
      title: '工具保护启动失败',
      diagnosis: '启动前无法确认工具调用保护已生效，所以这次没有启动 Agent。',
      impact: '这条消息的回复会延迟，重试次数用完前系统会自动重试。',
      recommendation: '查看事件里每次尝试的失败原因，不需要检查模型凭据。',
    },
    toolMentionGap: {
      title: '说明提到了名单里没有的工具：{{tools}}',
      diagnosis: '组 {{group}} 的说明里写到了这些工具，但它的工具名单里没有。',
      impact: 'Agent 照说明去用这些工具时，调用会被拒绝。',
      recommendation: '需要就在组配置里加上这些工具，不需要就改掉提到它们的说明；下次启动时一致就会自动解除。',
    },
    toolNotSelected: {
      title: '调用了名单里没有的工具：{{tool}}',
      diagnosis: '组 {{group}} 的 Agent 调用了工具名单之外的工具，调用被拒绝。',
      impact: '这次调用没有执行。',
      recommendation: '需要就在组配置里加上这个工具，之后成功调用时会自动解除；不需要就不用处理。',
    },
    outboundWrite: {
      title: {
        inbound: '会话收件库读取失败',
        outbound: '会话出站库句柄失效',
      },
      diagnosis: {
        inbound: '只读查询未成功，本条写入采用备用序号。',
        outbound: '原出站库句柄不可用，运行器已尝试重新打开。',
      },
      impact: {
        recovered: '本条消息已写入，但数据库访问曾发生异常。',
        unconfirmed: '本条消息尚未确认写入。',
      },
      recommendation: '检查原始数据库错误和后续读取验证，不要将写入保护成功当作数据库已经恢复。',
    },
    chatBlocked: {
      titleSeconds: '聊天被后台任务阻塞：{{waiting}} 条消息最长已等 {{seconds}} 秒',
      titleMinutes: '聊天被后台任务阻塞：{{waiting}} 条消息最长已等 {{minutes}} 分 {{seconds}} 秒',
      diagnosis: {
        taskEnded_other: '后台任务已结束，但聊天队列尚未处理完；最早一条聊天已等待 {{seconds}} 秒。',
        taskActive_other: '后台任务仍在占用该会话；最早一条聊天已等待 {{seconds}} 秒。',
      },
      impact: '等待中的聊天尚未获得回复。',
      recommendation: '等待任务结束并确认消息恢复投递；持续阻塞时检查该任务执行记录。',
    },
    unknownDestination: {
      title: '消息目的地未注册：{{toName}}',
      titleUnknown: '消息目的地未注册：未知目的地',
      diagnosis: 'Agent 试图把一段消息发给一个不在路由配置里的目的地名。',
      impact: '这段消息内容被丢弃，没有送达任何渠道。',
      recommendation: '确认该目的地名是路由配置漂移（已删除/改名）还是模型幻觉。',
    },
    acceptProbe: {
      title: '主机端口自检失败：{{portName}}',
      titleUnknown: '主机端口自检失败：未知端口',
      diagnosis: '主机对自己的 HTTP 监听端口连续探活失败，accept 路径可能已经卡死。',
      impact: '该端口可能无法再接受新连接，影响随端口用途扩大。',
      recommendation: '检查连接数/文件描述符是否耗尽，必要时重启主机进程。',
    },
    containerKilled: {
      title: {
        unknown: '容器被终止：未知原因',
        manual: '容器被终止：操作者或系统执行了手动停止',
        'idle-ceiling': '容器被终止：容器长时间没有活动',
        'claim-stuck': '容器被终止：任务占用状态长时间没有推进',
        'absolute-ceiling': '容器被终止：运行时间超过绝对上限',
      },
      diagnosis: 'Host 主动终止了这个会话容器。',
      impact: '容器内尚未完成的当前步骤已经中断。',
      recommendation: {
        manual: '若仍需继续，请重新启动相关任务。',
        automatic: '先检查任务是否卡住，再重新运行。',
      },
    },
    containerExited: {
      title: {
        oom: '容器疑似因内存不足退出',
        planned: '容器已按计划停止',
        unexpected: '容器异常退出（退出码 {{code}}）',
        unexpectedUnknown: '容器异常退出（退出码 未知）',
      },
      diagnosis: {
        oom: '容器以宿主没有主动发出的信号退出，退出码指向资源耗尽。',
        planned: 'Host 主动结束了这个容器，不代表 Agent 自身崩溃。',
        unexpected: '容器在没有被主机主动终止的情况下结束。',
      },
      impact: {
        planned: '容器内当前进程已经结束，后续任务会按需重新启动。',
        unexpected: '容器内尚未完成的当前步骤可能中断。',
      },
      recommendation: {
        oom: '检查容器内存占用与并发查询，再重新运行受影响任务。',
        unexpected: '结合本会话最近的 Agent 错误确认退出原因，再决定是否重试。',
      },
    },
    sdkError: {
      title: '模型服务调用异常：{{classification}}',
      diagnosis: '模型服务没有返回可用响应。',
      impact: '本次模型请求遇到错误；查看回合后续记录，确认是否产生回复或任务结果。',
      recommendation: {
        rateLimit: '等待限制窗口恢复后重试。',
        capacity: '上游模型已满，等待其恢复或改用其他模型；定时任务会自动按更长的间隔重试。',
        auth: '更新模型服务登录或凭据后重试。',
        other: '根据技术诊断修复请求或服务状态后重试。',
      },
    },
    deliveryRetry: {
      title: '消息投递失败，正在重试',
      diagnosis: '这次发送遇到暂时性故障，系统会按退避策略再次发送。',
      impact: '收件人尚未收到这条消息，送达会有延迟。',
      recommendation: '先等待自动重试；若持续失败，再检查对应频道连接与凭据。',
    },
    snapshotParse: {
      title: {
        inbound: '快照解析失败：会话收件库无法打开',
        other: '运行快照解析失败',
      },
      diagnosis: '运行面板读取已保存的会话快照时，无法解析其中一项运行时记录。',
      impact: '这一次快照中的部分会话上下文不可用，但不会改写原始事件。',
      recommendation: '查看原始错误并检查对应会话库或快照文件是否仍可读取。',
    },
    deliveryCancelled: {
      title: {
        exhausted: '消息重试超限被放弃',
        other: '消息发送已被放弃',
      },
      diagnosis: {
        exhausted: '消息已用尽自动重试次数，投递循环不会再继续尝试。',
        other: '发送故障被判定为不可自动恢复，继续重试不会解决当前问题。',
      },
      impact: '收件人没有收到这条消息。',
      recommendation: '修复频道配置或权限后，从任务或事件详情手动重新发送。',
    },
    routingDropped: {
      title: {
        filtered: '消息被权限网关拦截',
        other: '收到的消息没有进入 Agent',
      },
      diagnosis: '消息没有匹配到可执行的路由。',
      impact: '这条消息没有创建 Agent 处理轮次，也不会产生回复。',
      recommendation: '检查频道绑定、所有者权限和入口规则后重新发送。',
    },
    silentStreak: {
      title: {
        named: '任务连续空跑：{{seriesId}}',
        unnamed: '任务连续空跑：未命名系列',
      },
      diagnosis: {
        count: '该系列最近 {{count}} 次运行都没有产生任何可观察结果。',
        unknownCount: '该系列最近几次运行都没有产生任何可观察结果。',
      },
      impact: '这个系列既定的工作可能已经停止真正执行。',
      recommendation: '检查该系列最近几次运行为何持续无产出。',
    },
    errorStreak: {
      title: {
        named: '任务连续出错：{{seriesId}}',
        unnamed: '任务连续出错：未命名系列',
      },
      diagnosis: {
        count: '该系列最近 {{count}} 次运行都以错误结束。',
        unknownCount: '该系列最近几次运行都以错误结束。',
      },
      impact: '这个系列既定的工作持续失败。',
      recommendation: '检查该系列最近几次运行的错误详情，确认是否为同一根因。',
    },
    reviewFork: {
      title: {
        auth: '复盘无法启动',
        other: '复盘执行失败',
      },
      diagnosis: {
        auth: '{{provider}} 凭据已过期或不可用',
        authGeneric: '模型服务凭据已过期或不可用',
        other: '{{provider}} 复盘执行失败',
        otherGeneric: '模型服务的复盘执行失败',
      },
      impact: '未产生复盘结果',
      recommendation: {
        auth: '重新登录 {{provider}}',
        authGeneric: '重新登录模型服务',
        other: '检查会话记录后重新发起复盘',
      },
      disambiguated: {
        auth: '复盘无法启动（鉴权失败）',
        authProvider: '复盘无法启动（{{provider}}，鉴权失败）',
        timeout: '复盘执行失败（超时）',
        timeoutProvider: '复盘执行失败（{{provider}}，超时）',
        rateLimit: '复盘执行失败（限流）',
        rateLimitProvider: '复盘执行失败（{{provider}}，限流）',
        runtime: '复盘执行失败（运行时错误）',
        runtimeProvider: '复盘执行失败（{{provider}}，运行时错误）',
        provider: '复盘执行失败（{{provider}}）',
      },
    },
    evidence: {
      execution: {
        delivery: '向{{channel}}用户 {{id}} 投递消息',
        deliveryUnspecified: '向目标渠道用户 {{id}} 投递消息',
        deliveryTelegram: '向Telegram用户 {{id}} 投递消息',
        deliveryWechat: '向微信用户 {{id}} 投递消息',
        deliveryWhatsApp: '向WhatsApp用户 {{id}} 投递消息',
        container: '运行容器 {{id}}',
        reviewFork: '复盘运行 {{id}}（{{provider}}）',
        reviewForkGeneric: '复盘运行 {{id}}',
        snapshotInbound: '读取入站快照',
        snapshotRuntime: '读取运行快照',
      },
    },
    toolCall: {
      title: {
        named: '{{tool}} 调用失败',
        unnamed: 'Agent 工具调用失败',
        input: 'Agent 提交被拒绝',
        service: '工具服务不可用',
      },
      diagnosis: {
        input: '这一次请求的参数或查询不符合工具契约',
        service: '工具依赖的服务连接失败或不可达',
        operation: '工具这一次没有返回可用结果',
      },
      impact: '本次调用未完成；同一智能体后续成功使用该工具时，问题会自动解除',
      recommendation: {
        input: '按原始错误修正参数；query-sql 先读取 schema，再重试',
        operation: '检查工具依赖的服务状态与原始错误后重试',
      },
    },
    scheduleFailed: {
      title: '计划任务多次重试后仍失败',
      namedTitle: '计划任务多次重试后仍失败：{{task}}',
      diagnosis: '任务已用尽自动重试次数',
      impact: '计划中的工作没有完成',
      recommendation: '检查最近错误并手动恢复任务',
    },
    receiptUndeliverable: {
      title: '任务失败通知无法送达：{{task}}',
      diagnosis: '任务已用尽重试次数，但没有可投递的聊天目标，失败通知未发出',
      impact: '除运行面板外，没有人会收到这次失败的通知',
      recommendation: '查看同一任务的失败问题，确认原因后决定是否重新入队',
    },
    findingCaseStalled: {
      title: {
        reviewBacklog: '核查发现长时间等不到复核',
        dailyLimit: '自动修正达到当日上限',
        failedRepeatedly: '系统核查反复失败',
      },
      diagnosis: {
        reviewBacklog: '{{count}} 条核查发现在等另一个模型复核，最早的已等待 {{hours}} 小时',
        dailyLimit: '今天已达自动修正上限，还有 {{count}} 条两个模型一致的发现等到明天',
        failedRepeatedly: '{{count}} 个核查目标连续失败 3 次，已停止自动重试',
      },
      impact: '这些发现还没有结果，已确认的错误也没有改正',
      recommendation:
        '打开核查发现页看发现停在哪一步；复核积压先检查另一个模型的凭据，达到上限时检查最近的自动修正是否批量误判',
    },
    deliveryGeneric: {
      title: '消息投递需要处理',
      impact: '目标渠道可能没有收到消息',
      recommendation: '检查投递错误与重试状态',
    },
    sdkDiagnosis: {
      quota: '模型账户额度不足',
      'rate-limit': '模型服务触发速率限制',
      capacity: '模型服务容量已满',
      network: '模型服务网络连接失败',
      auth: '模型服务身份认证失败',
      'context-overflow': '当前上下文超过模型可处理范围',
      'client-error': '模型请求参数或客户端状态无效',
      unknown: '模型请求发生未分类错误',
    },
    routingDiagnosis: {
      'no-binding': '当前频道没有绑定可接收消息的智能体',
      'denied-by-owner': '消息发送者没有通过所有者权限校验',
      'gate-filtered': '消息被频道入口规则过滤',
      'not-engaged': '当前对话没有进入 Agent 处理状态',
    },
  },
} as const;

export const problemCopyEn = {
  problemCopy: {
    recovery: {
      generic: 'Inspect this event’s detailed context to determine the next action.',
      extensionHandlerFailed:
        'Locate the extension by componentId and hook. For a rejected gate, inspect the failure class and original error before retrying.',
      extensionServiceStartFailed:
        'Check the start error by componentId and service. A degraded service returns only after the fix and a Host restart.',
      extensionServiceStopTimeout:
        'Check why the service stop outlasted its bound by componentId and service, and confirm it finishes in time before the next shutdown.',
      extensionServiceSkipped:
        'Find the required service named in unmet and fix it first; this service starts after the fix and a Host restart.',
      extensionServiceStopFailed:
        'Check why sealing or stopping failed by componentId, service and reason; truncated work replays on the next start.',
      deliveryRetryScheduled:
        'Delivery is still retrying. If it remains unresolved, check destination connectivity and credentials.',
      deliveryPermanentCancelled:
        'Delivery was permanently cancelled. Check the channel egress configuration and decide whether to resend manually.',
      deliveryAttachmentMissing:
        'The body was delivered but a declared attachment is missing. Confirm the agent wrote it to the session outbox, then ask it to resend if needed.',
      learningPreflightRejected:
        'This learning reply failed pre-delivery validation and was cancelled rather than retried. Check its reason, manifest version, episode stage, or course activation.',
      reviewForkFailed:
        'Inspect this provider’s session record before starting another review, or sign in again for a credential failure.',
      toolGuardStartFailed:
        'The system retries automatically; if this keeps happening, read the reason recorded for each attempt.',
      sdkError:
        'Check the model service and credentials. For rate limits or quota, wait for the window to reset before retrying.',
      mcpToolError:
        'Inspect the original error and correct the parameters. Later successful use of this tool by the same agent resolves the problem.',
      mcpToolNotSelected:
        'Decide whether this group should have the tool. If so, add it to the group configuration and the next successful call resolves the problem; otherwise no action is needed.',
      toolMentionGap:
        'Decide whether this group should have these tools. Add them to the group configuration, or change the instructions that mention them; the problem resolves at the next start once they agree.',
      chronicleIngestFailed:
        'Inspect the Chronicle ingestion error and confirm message format or storage availability.',
      turnHookFailed:
        'Use hookOwner to locate the responsible module. A hook failure does not prove the turn failed; inspect that module’s error before deciding whether to repair it.',
      unknownDestination:
        'Check whether this destination was deleted or renamed in routing configuration, and whether this is configuration drift or a model invention.',
      noMessageBlocks:
        'Check this session’s destination configuration and prompt template to determine why this turn produced no deliverable message block.',
      outboundWriteDegraded:
        'Inspect the session database error and read-verification record. A successful inbox read does not prove the outbox handle recovered.',
      chatBlockedByTask:
        'Wait for the background task to finish and confirm queued chat delivery resumes. If it stays blocked, inspect that task’s execution record.',
      containerKilled:
        'Check why this session container was reaped (idle-ceiling, claim-stuck, or absolute-ceiling) and whether it needs a manual restart.',
      containerImageMissing:
        'Restore the image using the image name and repair command in the event, then start Host. Agent images rebuild from saved package declarations.',
      containerExited:
        'Check the exit code and whether OOM is suspected, then manually restart this session container if needed.',
      containerHeartbeatStale:
        'The container heartbeat expired. Check whether this session container is stuck, then stop and restart it manually if necessary.',
      containerSpawnFailed:
        'Use the original error to check this agent’s runtime configuration and container environment. Once fixed, the next wake starts it automatically; messages do not need to be sent again.',
      routingDropped: 'Check this message’s routing binding, permissions, and gateway filtering configuration.',
      routingAdapterFailed: 'Check this channel adapter’s connection state and credentials.',
      routingAccessGateFailed:
        'Use detail.gate to find the failing access gate and check the failure class and original error. The denied message is not replayed; the sender must send it again once the cause is fixed.',
      mountDenied: 'Check whether the container mount allowlist needs authorization for this path.',
      unauthorizedClicker:
        'Confirm whether this approval click was a probe, then inspect the approval-link distribution if needed.',
      attachmentRejected:
        'Check whether attachment size, path, or rate limits need adjustment, or ask the sender to adjust the attachment.',
      taskFailedAfterMaxRetries:
        'This task exhausted automatic retries. Inspect the latest error and restore or requeue it manually.',
      taskParked:
        'The task was parked fail-closed. Verify whether side effects occurred before the crash, then decide whether to resume with resume_task or abandon this execution.',
      recurrenceComputeFailed: 'Check whether this task’s recurrence expression is valid.',
      installFailed:
        'Inspect the dependency installation error and confirm package name, version, and network availability.',
      rebuildFailed: 'Inspect the image rebuild error and confirm the Dockerfile and Apple Container build context.',
      chronicleApplyFailed: 'Inspect the Chronicle write error and retry state.',
      chronicleDispatchMalformed:
        'Inspect this dispatch payload format and confirm whether upstream serialization drifted.',
      chronicleAccessDenied:
        'Inspect the refused operation, entry point and reason; check whether this agent’s prompt or code calls a Chronicle operation it is not granted.',
      chronicleActorOverridden:
        'Compare the claimed signature with the one the Host used; find out why this agent’s prompt or code writes Chronicle under another writer’s name.',
      snapshotParseError: 'Check whether the inbound, outbound, or heartbeat snapshot format drifted.',
      eventWriteFailed: 'Inspect why event writing failed. If it persists, confirm disk and central DB health.',
      acceptProbeFailed:
        'Host self-probes are repeatedly failing. Check whether the accept path is stuck, for example through file-descriptor exhaustion, and restart the host if needed.',
      upstreamDegraded:
        'Check whether the source is reachable, its credentials and its quota. The issue clears once the source answers again.',
      widgetStartFailed:
        'The Widget listener did not start. Check the event host, port, and raw error; resolve port conflict or resource initialization failure, then restart the host.',
      duplicateKeys:
        'The session database has more than one pending row for the same task series, so the unique index was not created. Look up the series in keys and cancel the extra row; the index is created the next time the session database is opened.',
      toolOutcomeUnknown:
        'The container ended in the middle of a tool call, so its outcome is unknown and it is not re-run automatically. Use toolName and messageId to check whether the external side effect happened, then decide whether to redo it by hand.',
      deliveryOutcomeUnknown:
        'The Host exited while sending, so it is unknown whether the channel received this message, and it was not sent again. Check the channel: if it did not arrive, retry the delivery from the issue details; if it did, cancel it.',
      dbVacuumSkipped:
        'The central database has a large amount of reclaimable space but VACUUM did not run at startup. Free the disk space the event names, or read the raw error; the next Host start retries automatically.',
      nmemCliRepair:
        'Check that the nmem container is running and that the host directory holding the nmem CLI is writable.',
      weatherSource: 'Check the weather source error, last successful fetch, and fallback status.',
      wordDailyTarget:
        'Check the daily vocabulary target channel named by targetChannelId: that it exists, has a primary binding, and its chat is registered. WORD_DAILY_DELIVER_VIA sets the target; the default is word-daily.',
      weatherRecovered: 'The source recovered. Check the latest observation timestamp.',
      weatherDigestData:
        'This part of the morning digest stayed unread after retries, and the digest text says so. Check that the weather source is reachable; the next digest that reads it closes this.',
      backupStale:
        'On the Mac, read the latest receipt and log in the receipts subdirectory of NANOCLAW_BACKUP_DIR, or the default backup directory if unset, and check that the pull job is still enabled in launchd.',
      backupRecovered: 'The backup recovered. Check the time of the latest run.',
      weatherBudget:
        'Check QWeather account usage and request frequency. Requests pause at the limit and the next daily or monthly budget opens automatically.',
      weatherWechatMirror:
        'The WeChat copy of the digest or warning was not sent: the owner has no private WeChat chat, has more than one, or the write failed. Follow the reason and error in the event; the next digest or warning recovers on its own, and the Telegram message is not affected.',
      taskOutcome:
        'Check why this task run produced no observable result: no file changes, messages, or external calls.',
      silentStreak: 'Check why this series’ recent runs continue to produce no output.',
      errorStreak: 'Inspect the recent errors from this series and determine whether they share one root cause.',
      inboundJournalWriteFailed:
        'Inbox journal writing failed and messages may be at risk. Check disk state and confirm the upstream cursor.',
      inboundReplayDeadLetter:
        'This message was classified as dead letter. Check the replay window and upstream cursor, then decide whether a manual resend is needed.',
      inboundReplayDeferred:
        'Startup replay was deferred while journal rows remain. Confirm the lock holder or network state, then restart the host to trigger replay.',
      inboundRouteFailed:
        'Routing this message failed and it is being retried automatically with backoff. If it keeps failing, check the error; after 8 attempts it becomes a dead letter.',
      channelSessionExpired:
        'The channel login expired. Polling retries every hour; if it has not recovered after an hour, scan the QR code again.',
      feedScoreWriteFailed:
        'Check whether the feed.db disk or mount was in a high-load host race window when the event occurred. If failures keep recurring rather than remaining isolated, investigate the write-race source separately.',
      emailDigestEvidenceDowngraded:
        'Check the failed quotes in issues: link annotations or punctuation differences mean normalization needs extending; paraphrase or invention means the agent did not copy the source. Downgraded emails stay unsummarized and are read again in the next window.',
      emailFetchStale:
        'If the config is missing, restore email-accounts.yaml in the declared installation config root (it is not under version control). If no fetch succeeded, check the email fetch errors in the Host log and the account credentials.',
      emailFetchRecovered:
        'Email fetching recovered. Check the latest successful fetch time and the unsummarized backlog.',
      emailGateFailed:
        'Read error: a quota or login error means restoring the Host ChatGPT login first; a malformed answer or a timeout is occasional, and the email is retried after the next fetch, up to three times. Soul sees only the sender and subject of an email the gate could not judge.',
      soulWakeFailed:
        "Read reason: for task-failed or stalled, open the session log of the task; no-private-chat means no private chat is bound to Soul's conversation, or soul_agent may not send to it, so fix that first; for insert-failed read error, and the same task is tried again. For the other reasons what this check covered is not handed to Soul again, and the next check runs as usual.",
      soulMailWakeFailed:
        "Read reason: for task-failed or stalled, open the session log of the task; no-private-chat means no private chat is bound to Soul's conversation, or soul_agent may not send to it, so fix that first; for insert-failed, read error; the same batch is retried as the same task. Otherwise the batch is not handed to Soul again, and the next batch goes as usual.",
      wikiMemoryWritebackFailed:
        'Read reason: for cli-failed or missing-cli, read error and check the memory server address, key and the Host nmem CLI; the write is retried once they work. label-mismatch means the memory under this page id had its labels changed, so the Host neither overwrites nor deletes it; look at that memory in the memory store, then delete it or restore the 百科页 and page labels, and the write is retried. rejected means the memory store refused the content of this version (400, 413 or 422 in error); this version is not retried, the next page version is written automatically, and if one page keeps hitting it, file an issue. To stop the writeback, set NANOCLAW_WIKI_MEMORY_WRITEBACK to off.',
      capabilityUnavailableInvoked:
        'This deployment does not provide the capability (NANOCLAW_UNAVAILABLE_CAPABILITIES). Use entryPoint to find the skill, prompt, or configuration still invoking it and remove it, or run the work on a host that has the capability.',
      xAuthSessionExpired:
        'The X login has expired. On the Mac, run pnpm exec tsx scripts/x-auth-sync.ts to copy the X login from Edge to the server again; sign in to X in Edge first if needed. No Host restart is needed.',
      runtimeRouteInvalid:
        'Open this agent’s runtime routing configuration and complete its agent runtime, native model, and authentication mode. API-key routes also need a protocol-compatible egress. Do not resume parked messages before repair and rebuild.',
      failureReceiptUndeliverable:
        'This task failed with no destination for its failure notice. Open the failure issue for the same task on the runtime board and decide whether to requeue it.',
      findingCaseStalled:
        'Open the system check page and look at the failed items and the reason on the runtime problem; usually a model credential expired or its quota ran out.',
    },
    taskEmpty: {
      title: {
        named: 'Task produced no result: {{seriesId}}',
        unnamed: 'Task produced no result: unnamed series',
      },
      diagnosis: 'The run completed without observable results: no file changes, messages, or external calls.',
      impact: 'The work assigned to this series may not have been carried out in this run.',
      recommendation: "Check the series' recent run logs to confirm that its task logic was invoked.",
    },
    noMessageTask: {
      title: 'The background task produced no deliverable message',
      diagnosis: 'This task turn ended without a deliverable message.',
      impact: 'This records only the output of this task turn.',
      recommendation:
        'Check the task result and execution record; if chat is waiting, inspect the chat-blocking problem.',
    },
    noMessage: {
      title: {
        chat: 'The turn ended without sending a reply',
        other: 'Agent output produced no message',
      },
      diagnosis:
        'The agent produced text, but no deliverable message block matched and no fallback channel was available.',
      impact: 'The reply from this turn was discarded and did not reach its recipient.',
      recommendation:
        'Check the session destinations and prompt template to determine why no message block was produced.',
    },
    toolGuardStart: {
      title: 'Tool guard failed to start',
      diagnosis: 'The tool-call guard could not be confirmed before starting, so the agent did not start.',
      impact: 'The reply to this message is delayed. The system retries automatically until its retries run out.',
      recommendation: 'Read the reason recorded for each attempt. Model credentials do not need checking.',
    },
    toolMentionGap: {
      title: 'Instructions mention tools missing from the allowlist: {{tools}}',
      diagnosis:
        'The instructions of group {{group}} mention these tools, but its tool allowlist does not include them.',
      impact: 'If the agent follows the instructions and calls these tools, the calls are refused.',
      recommendation:
        'Add the tools to the group configuration if it needs them, or change the instructions that mention them. The problem resolves at the next start once they agree.',
    },
    toolNotSelected: {
      title: 'Called a tool missing from the allowlist: {{tool}}',
      diagnosis: 'The agent of group {{group}} called a tool outside its tool allowlist, and the call was refused.',
      impact: 'This call did not run.',
      recommendation:
        'Add the tool to the group configuration if it needs it; the next successful call resolves the problem. Otherwise no action is needed.',
    },
    outboundWrite: {
      title: {
        inbound: 'Session inbox could not be read',
        outbound: 'Session outbox handle became invalid',
      },
      diagnosis: {
        inbound: 'The read-only query failed; this write used a fallback sequence number.',
        outbound: 'The original outbox handle was unavailable; the runner attempted to reopen it.',
      },
      impact: {
        recovered: 'This message was written, but database access encountered an error.',
        unconfirmed: 'This message has not been confirmed written.',
      },
      recommendation:
        'Inspect the original database error and subsequent read verification; a protected write does not establish database recovery.',
    },
    chatBlocked: {
      titleSeconds: 'Chat blocked by a task; waiting messages: {{waiting}}; longest wait: {{seconds}} s',
      titleMinutes:
        'Chat blocked by a task; waiting messages: {{waiting}}; longest wait: {{minutes}} min {{seconds}} s',
      diagnosis: {
        taskEnded_one:
          'The background task ended, but the chat queue is not drained. The oldest message has waited {{seconds}} second.',
        taskEnded_other:
          'The background task ended, but the chat queue is not drained. The oldest message has waited {{seconds}} seconds.',
        taskActive_one:
          'The background task still occupies this session. The oldest message has waited {{seconds}} second.',
        taskActive_other:
          'The background task still occupies this session. The oldest message has waited {{seconds}} seconds.',
      },
      impact: 'The waiting chat messages have not received replies.',
      recommendation:
        "Wait for the task to finish and confirm delivery resumes; if blocking persists, inspect that task's execution record.",
    },
    unknownDestination: {
      title: 'Message destination is not registered: {{toName}}',
      titleUnknown: 'Message destination is not registered: unknown destination',
      diagnosis: 'The agent tried to send a message to a destination name absent from routing configuration.',
      impact: 'The message was discarded without reaching any channel.',
      recommendation: 'Check whether the destination was deleted or renamed, or whether the model invented it.',
    },
    acceptProbe: {
      title: 'Host port self-check failed: {{portName}}',
      titleUnknown: 'Host port self-check failed: unknown port',
      diagnosis: "Repeated probes of the host's HTTP listener failed; its accept path may be stuck.",
      impact: 'The port may no longer accept connections; the impact depends on its purpose.',
      recommendation: 'Check connection and file-descriptor limits; restart the host if necessary.',
    },
    containerKilled: {
      title: {
        unknown: 'Container stopped: unknown reason',
        manual: 'Container stopped: stopped manually by the operator or system',
        'idle-ceiling': 'Container stopped: container was idle for too long',
        'claim-stuck': 'Container stopped: task ownership remained stuck',
        'absolute-ceiling': 'Container stopped: runtime exceeded the absolute limit',
      },
      diagnosis: 'The host stopped this session container.',
      impact: 'The unfinished step inside the container was interrupted.',
      recommendation: {
        manual: 'Restart the relevant task if it still needs to continue.',
        automatic: 'Check whether the task is stuck before running it again.',
      },
    },
    containerExited: {
      title: {
        oom: 'Container may have exited due to insufficient memory',
        planned: 'Container stopped as planned',
        unexpected: 'Container exited unexpectedly (exit code {{code}})',
        unexpectedUnknown: 'Container exited unexpectedly (exit code unknown)',
      },
      diagnosis: {
        oom: 'The container exited with a signal the host did not send, and its exit code indicates resource exhaustion.',
        planned: 'The host ended this container intentionally; this does not indicate an agent crash.',
        unexpected: 'The container ended without an intentional host stop.',
      },
      impact: {
        planned: 'The current container process ended; subsequent tasks will start it when needed.',
        unexpected: 'The unfinished step inside the container may have been interrupted.',
      },
      recommendation: {
        oom: 'Inspect container memory use and concurrent queries before rerunning affected tasks.',
        unexpected: "Check the session's recent agent errors before deciding whether to retry.",
      },
    },
    sdkError: {
      title: 'Model service error: {{classification}}',
      diagnosis: 'The model service did not return a usable response.',
      impact:
        'This model request encountered an error. Check the subsequent turn record to confirm whether a reply or task result was produced.',
      recommendation: {
        rateLimit: 'Wait for the rate-limit window to reset before retrying.',
        capacity:
          'The upstream model is full — wait for it to recover or route to another model; scheduled tasks retry on their own at a longer interval.',
        auth: 'Refresh the model-service sign-in or credentials before retrying.',
        other: 'Use the session record to correct the request or service state before retrying.',
      },
    },
    deliveryRetry: {
      title: 'Message delivery failed; retrying',
      diagnosis: 'This send encountered a temporary failure and will be retried with backoff.',
      impact: 'The recipient has not received the message; delivery is delayed.',
      recommendation:
        'Wait for automatic retries; if failures persist, inspect the channel connection and credentials.',
    },
    snapshotParse: {
      title: {
        inbound: 'Snapshot parsing failed: session inbox could not be opened',
        other: 'Runtime snapshot parsing failed',
      },
      diagnosis: 'The runtime board could not parse a saved session runtime record.',
      impact: 'Some session context is unavailable in this snapshot; original events are not rewritten.',
      recommendation: 'Inspect the original error and check whether the session database or snapshot remains readable.',
    },
    deliveryCancelled: {
      title: {
        exhausted: 'Message abandoned after exhausting retries',
        other: 'Message delivery was abandoned',
      },
      diagnosis: {
        exhausted: 'The message exhausted automatic retries; the delivery loop will not try again.',
        other: 'The sending failure cannot recover automatically; further retries will not resolve it.',
      },
      impact: 'The recipient did not receive this message.',
      recommendation: 'Correct channel configuration or permissions, then resend from the task or event details.',
    },
    routingDropped: {
      title: {
        filtered: 'Message blocked by the access gate',
        other: 'Incoming message did not reach an agent',
      },
      diagnosis: 'The message did not match an executable route.',
      impact: 'This message did not create an agent turn and will not receive a reply.',
      recommendation: 'Check channel bindings, owner permissions, and entry rules before resending.',
    },
    silentStreak: {
      title: {
        named: 'Repeated runs produced no result: {{seriesId}}',
        unnamed: 'Repeated runs produced no result: unnamed series',
      },
      diagnosis: {
        count: 'Recent runs of this series without observable results: {{count}}.',
        unknownCount: 'The recent runs of this series produced no observable results.',
      },
      impact: 'The work assigned to this series may no longer be getting done.',
      recommendation: "Inspect why this series' recent runs repeatedly produced no output.",
    },
    errorStreak: {
      title: {
        named: 'Repeated task failures: {{seriesId}}',
        unnamed: 'Repeated task failures: unnamed series',
      },
      diagnosis: {
        count: 'Recent runs of this series ending in error: {{count}}.',
        unknownCount: 'The recent runs of this series ended in error.',
      },
      impact: 'The work assigned to this series continues to fail.',
      recommendation: 'Inspect recent run errors to determine whether they share a cause.',
    },
    reviewFork: {
      title: {
        auth: 'Review could not start',
        other: 'Review execution failed',
      },
      diagnosis: {
        auth: '{{provider}} credentials expired or are unavailable',
        authGeneric: 'model service credentials expired or are unavailable',
        other: '{{provider}} review failed',
        otherGeneric: 'Model service review failed',
      },
      impact: 'No review result was produced',
      recommendation: {
        auth: 'Sign in to {{provider}} again',
        authGeneric: 'Sign in to model service again',
        other: 'Inspect the session record before starting another review',
      },
      disambiguated: {
        auth: 'Review could not start (authentication failure)',
        authProvider: 'Review could not start ({{provider}}, authentication failure)',
        timeout: 'Review execution failed (timeout)',
        timeoutProvider: 'Review execution failed ({{provider}}, timeout)',
        rateLimit: 'Review execution failed (rate limited)',
        rateLimitProvider: 'Review execution failed ({{provider}}, rate limited)',
        runtime: 'Review execution failed (runtime error)',
        runtimeProvider: 'Review execution failed ({{provider}}, runtime error)',
        provider: 'Review execution failed ({{provider}})',
      },
    },
    evidence: {
      execution: {
        delivery: 'Delivering message to {{channel}} user {{id}}',
        deliveryUnspecified: 'Delivering message to recipient {{id}} on the target channel',
        deliveryTelegram: 'Delivering message to Telegram user {{id}}',
        deliveryWechat: 'Delivering message to WeChat user {{id}}',
        deliveryWhatsApp: 'Delivering message to WhatsApp user {{id}}',
        container: 'Running container {{id}}',
        reviewFork: 'Review run {{id}} ({{provider}})',
        reviewForkGeneric: 'Review run {{id}}',
        snapshotInbound: 'Reading inbound snapshot',
        snapshotRuntime: 'Reading runtime snapshot',
      },
    },
    toolCall: {
      title: {
        named: '{{tool}} call failed',
        unnamed: 'Agent tool call failed',
        input: 'Agent submission rejected',
        service: 'Tool service unavailable',
      },
      diagnosis: {
        input: 'The request parameters or query do not satisfy the tool contract',
        service: 'The service required by this tool could not be reached',
        operation: 'The tool did not return a usable result for this call',
      },
      impact: 'This call did not complete; later successful use of the same tool by this agent resolves the problem',
      recommendation: {
        input: 'Correct the parameters using the original error; inspect the schema before retrying query-sql',
        operation: "Inspect the tool's dependent service and original error before retrying",
      },
    },
    scheduleFailed: {
      title: 'Scheduled task failed after exhausting retries',
      namedTitle: 'Scheduled task failed after exhausting retries: {{task}}',
      diagnosis: 'The task exhausted automatic retries',
      impact: 'The scheduled work did not complete',
      recommendation: 'Inspect the latest error and restore the task manually',
    },
    receiptUndeliverable: {
      title: 'Task failure notice could not be delivered: {{task}}',
      diagnosis: 'The task exhausted its retries, but it has no chat destination, so no failure notice was sent',
      impact: 'Nobody is notified of this failure outside the runtime board',
      recommendation: 'Open the failure issue for the same task, confirm the cause, and decide whether to requeue it',
    },
    findingCaseStalled: {
      title: {
        reviewBacklog: 'Check findings have waited too long for review',
        dailyLimit: 'Automatic corrections reached the daily limit',
        failedRepeatedly: 'The system check keeps failing',
      },
      diagnosis: {
        reviewBacklog:
          "{{count}} findings are waiting for the other model's review; the oldest has waited {{hours}} hours",
        dailyLimit:
          'The daily limit of automatic corrections is reached; {{count}} findings both models agree on wait until tomorrow',
        failedRepeatedly: '{{count}} check targets failed three times in a row; automatic retries have stopped',
      },
      impact: 'These findings have no result yet, and errors already confirmed are not corrected',
      recommendation:
        "Open the findings page to see where they stop. For a review backlog check the other model's credentials first; at the limit, check whether recent automatic corrections were wrong in bulk",
    },
    deliveryGeneric: {
      title: 'Message delivery needs attention',
      impact: 'The destination channel may not have received the message',
      recommendation: 'Inspect delivery errors and retry status',
    },
    sdkDiagnosis: {
      quota: 'The model account has insufficient quota',
      'rate-limit': 'The model service rate limit was reached',
      capacity: 'The model service is at capacity',
      network: 'The model service network connection failed',
      auth: 'Model service authentication failed',
      'context-overflow': 'The context exceeds the model limit',
      'client-error': 'The model request parameters or client state are invalid',
      unknown: 'The model request failed with an unclassified error',
    },
    routingDiagnosis: {
      'no-binding': 'The channel has no receiving agent',
      'denied-by-owner': 'The sender did not pass the owner permission check',
      'gate-filtered': 'The message was filtered by channel entry rules',
      'not-engaged': 'This conversation did not engage an agent',
    },
  },
} as const;

export const problemCopyPluralParameters = {
  'problemCopy.chatBlocked.diagnosis.taskEnded': 'seconds',
  'problemCopy.chatBlocked.diagnosis.taskActive': 'seconds',
} as const;

export const problemCopyZhHK = {
  problemCopy: {
    recovery: {
      generic: '查看事件的詳細資料，再決定下一步。',
      extensionHandlerFailed:
        '按 componentId 和 hook 找出相關擴充功能；如被門控拒絕，先查看失敗類別和原始錯誤，確認恢復後再重試。',
      extensionServiceStartFailed:
        '按 componentId 和 service 查看啟動錯誤；服務若已降級運作，修復後須重新啟動 Host 才會恢復。',
      extensionServiceStopTimeout: '按 componentId 和 service 檢查停止函數為何逾時；下次停止前，確認它能在時限內完成。',
      extensionServiceSkipped: '按 unmet 找出沒有運行的依賴服務，先修復它；修復後重新啟動 Host，本服務才會啟動。',
      extensionServiceStopFailed:
        '按 componentId、service 和 reason 查看封口或停止為何失敗；被截斷的工作會在下次啟動時重放。',
      deliveryRetryScheduled: '訊息仍在重試傳送；若長時間未能解決，檢查目標頻道的連線和憑證。',
      deliveryPermanentCancelled: '這次訊息傳送已永久取消；檢查該頻道的出口設定，再決定是否手動重發。',
      deliveryAttachmentMissing:
        '訊息正文已送達，但指定的附件不存在；檢查 Agent 是否真的將檔案寫入會話的 outbox，必要時請它重新傳送檔案。',
      learningPreflightRejected:
        '這則學習回覆未通過傳送前驗證，已取消且不會重試；按 reason 檢查 manifest 版本、episode 階段或課程啟用狀態。',
      reviewForkFailed: '查看該服務供應商的會話記錄後，再發起復盤；如屬憑證問題，請重新登入。',
      toolGuardStartFailed: '系統會自動重試；如反覆出現，請查看事件中每次嘗試的失敗原因。',
      sdkError: '檢查模型服務狀態和憑證；如屬速率限制或用量配額問題，等限制窗口重設後再重試。',
      mcpToolError: '查看原始錯誤並修正參數；同一智能體之後成功使用這項工具，問題便會自動解除。',
      mcpToolNotSelected:
        '確認這個組是否應該有這項工具；需要的話在組設定中加上，之後成功呼叫時便會自動解除，不需要則毋須處理。',
      toolMentionGap:
        '確認這個組是否應該有這些工具：需要的話在組設定中加上，不需要則修改提到它們的說明；下次啟動時一致便會自動解除。',
      chronicleIngestFailed: '查看 Chronicle 資料匯入錯誤，檢查訊息格式或儲存系統是否可用。',
      turnHookFailed:
        '按事件的 hookOwner 欄位找出負責模組；hook 失敗不代表該回合失敗，查看該模組的錯誤後，再判斷是否需要修復。',
      unknownDestination: '檢查路由設定中的目的地名稱是否已刪除或改名，再確認是設定不一致，還是模型自行編造了目的地。',
      noMessageBlocks: '檢查會話的目的地設定和提示詞範本，確認為何本回合沒有產生可傳送的訊息區塊。',
      outboundWriteDegraded:
        '查看會話資料庫的原始錯誤和讀取驗證記錄；收件資料庫讀取成功，不代表寄件資料庫的句柄已恢復。',
      chatBlockedByTask: '等待後台任務結束，再確認排隊中的聊天訊息已恢復傳送；若仍受阻，檢查該任務的執行記錄。',
      containerKilled:
        '檢查會話容器被回收的原因（idle-ceiling、claim-stuck、absolute-ceiling），再確認是否需要手動重新啟動。',
      containerExited: '檢查退出碼，以及是否疑似記憶體不足；必要時手動重新啟動該會話的容器。',
      containerImageMissing: '按事件中的映像名稱和修復指令還原映像，再啟動 Host；智能體映像會按已儲存的套件設定重建。',
      containerHeartbeatStale: '容器心跳已逾期；檢查會話容器是否停滯，必要時手動停止後重新啟動。',
      containerSpawnFailed:
        '按錯誤原文檢查該智能體的執行設定和容器環境；修好後下一次喚醒會自動啟動，不需要重新傳送訊息。',
      routingDropped: '檢查這則訊息的路由綁定、權限和閘道篩選設定。',
      routingAdapterFailed: '檢查該頻道適配器的連線狀態和憑證。',
      routingAccessGateFailed:
        '按 detail.gate 找出失敗的存取閘門，檢查失敗類別和原始錯誤；被拒的訊息不會重送，問題解決後需要發送者再傳一次。',
      mountDenied: '檢查容器掛載允許清單，確認是否需要為這個路徑新增授權。',
      unauthorizedClicker: '確認這次批核點擊是否屬於試探行為；必要時檢查批核連結的分享範圍。',
      attachmentRejected: '檢查是否需要調整附件大小、路徑或頻率限制，或請傳送者調整附件。',
      taskFailedAfterMaxRetries: '任務已用盡自動重試次數；查看最近的錯誤，再手動恢復或將任務重新加入隊列。',
      taskParked: '任務已按安全優先策略暫停；先核實崩潰前是否已產生副作用，再決定用 resume_task 恢復，或放棄這次執行。',
      recurrenceComputeFailed: '檢查該任務的 recurrence 表達式是否有效。',
      installFailed: '查看相依套件的安裝錯誤，檢查套件名稱、版本和網絡是否可用。',
      rebuildFailed: '查看映像重建錯誤，確認 Dockerfile 和 Apple Container 的建構內容。',
      chronicleApplyFailed: '查看 Chronicle 寫入錯誤和重試狀態。',
      chronicleDispatchMalformed: '檢查 dispatch 的資料格式，確認上游序列化方式是否已改變。',
      chronicleAccessDenied:
        '查看被拒絕的操作、入口和原因；確認該智能體的提示詞或程式碼是否在呼叫未獲授權的 Chronicle 操作。',
      chronicleActorOverridden:
        '對照聲稱的署名和主機實際署名；確認該智能體的提示詞或程式碼為何用其他寫入者的名字寫入 Chronicle。',
      snapshotParseError: '檢查該來源（inbound、outbound、heartbeat）的快照格式是否已改變。',
      eventWriteFailed: '檢查事件寫入失敗的原因；若持續發生，確認磁碟和中央資料庫是否正常。',
      acceptProbeFailed: '主機自我探測連續失敗；檢查連線接受流程是否停滯，例如檔案描述元耗盡，必要時重新啟動主機程序。',
      upstreamDegraded: '檢查該來源的連線能力、憑證和額度；來源恢復後問題會自動解除。',
      widgetStartFailed:
        'Widget 監聽服務未啟動；查看事件中的 host、port 和原始錯誤，確認並處理端口衝突或資源初始化失敗後，再重新啟動主機程序。',
      duplicateKeys:
        '會話資料庫裡同一個任務系列有不止一條待執行的列，唯一索引沒有建立；按 keys 查看這些系列，取消多餘的一條，下次開啟會話資料庫時會自動建立索引。',
      toolOutcomeUnknown:
        '容器在工具呼叫途中結束，這次呼叫的結果未知，系統不會自動重跑；按 toolName 和 messageId 核實外部副作用是否已經發生，再決定是否手動補做。',
      deliveryOutcomeUnknown:
        'Host 在發送途中退出，不知道渠道是否已經收到這條訊息，所以沒有重發；到渠道裡確認對方是否收到，沒收到就在問題詳情裡重試投遞，收到了就取消。',
      dbVacuumSkipped:
        '中央資料庫有大量可回收空間，但啟動時未執行 VACUUM；按事件中的目錄和所需空間釋放磁碟空間，或查看原始錯誤。下次啟動 Host 時會自動重試。',
      nmemCliRepair: '檢查 nmem 容器是否正在運作，以及主機上 nmem 命令行工具所在的目錄是否可寫入。',
      weatherSource: '查看天氣資料來源的錯誤、最後成功時間和備用來源狀態。',
      wordDailyTarget:
        '按 targetChannelId 檢查每日詞組的目標邏輯頻道：頻道是否存在、是否有主要綁定，以及綁定的聊天是否已登記。目標由 WORD_DAILY_DELIVER_VIA 指定，未設定時為 word-daily。',
      weatherRecovered: '資料來源已恢復，請核對最新資料的時間。',
      weatherDigestData:
        '早報這部分資料重試後仍未取得，早報文字已註明。請檢查該天氣來源能否連線；下次早報取得資料時會自動恢復。',
      backupStale:
        '查看 Mac 上 NANOCLAW_BACKUP_DIR 指定目錄內 receipts 子目錄中最新的回執和日誌，未設定時使用預設備份目錄；確認拉取任務仍在 launchd 中啟用。',
      backupRecovered: '備份已恢復，請核對最近一次執行的時間。',
      weatherBudget: '檢查和風天氣帳戶用量和請求頻率；達到上限後會暫停請求，預算會在翌日或下個月自動恢復。',
      weatherWechatMirror:
        '早報或預警的微信副本沒有發出：沒有微信私聊、有不止一個，或寫入失敗。請按事件中的 reason 和 error 處理；修好後下一次早報或預警會自動恢復，Telegram 那份不受影響。',
      taskOutcome: '檢查這次任務執行為何沒有產生可觀察的結果，包括檔案變更、訊息或外部呼叫。',
      silentStreak: '檢查該系列最近數次執行為何持續沒有產出。',
      errorStreak: '查看該系列最近數次執行的錯誤，確認是否出於同一原因。',
      inboundJournalWriteFailed: '收件日誌寫入失敗，訊息可能遺失；檢查磁碟狀態，並確認上游讀取位置。',
      inboundReplayDeadLetter: '這則訊息已列為無法自動處理的訊息；檢查重播窗口和上游讀取位置，再決定是否需要手動補發。',
      inboundReplayDeferred:
        '啟動時的重播已延後，日誌仍有待處理記錄；確認鎖定持有者和網絡狀態後，重新啟動主機程序以觸發重播。',
      inboundRouteFailed: '訊息分派失敗，正以退避方式自動重試；反覆失敗時查看錯誤詳情，累計 8 次後不再重試。',
      channelSessionExpired: '頻道登入已失效，輪詢會每小時重試一次；一小時後仍未恢復，就重新掃碼登入。',
      feedScoreWriteFailed:
        '檢查事件發生時，feed.db 所在的磁碟或掛載位置是否遇到主機高負載下的競爭情況；若持續重複發生而非個別事件，須另行調查寫入競爭的來源。',
      emailDigestEvidenceDowngraded:
        '按 issues 核對未通過的引文：如屬連結註記、標點等格式差異，須補充正規化處理；如屬改寫或編造，則表示 Agent 未有照錄原文。被降級的郵件會保留為未摘要，並在下個窗口重新讀取。',
      emailFetchStale:
        '如設定檔遺失，將 email-accounts.yaml 還原至安裝聲明的設定根目錄，該檔案不受版本控制；如未能成功擷取郵件，查看 Host 日誌中的郵件擷取錯誤和帳戶憑證。',
      emailFetchRecovered: '郵件擷取已恢復，請核對最近一次成功擷取的時間和仍未摘要的積壓郵件。',
      emailGateFailed:
        '按 error 判斷：額度或登入錯誤須先恢復 Host 的 ChatGPT 登入；回答格式不符或逾時屬偶發，郵件會在下次擷取後重試，最多三次。閘門未能判斷的郵件，Soul 只看得到寄件人和主旨。',
      soulWakeFailed:
        '按 reason 判斷：task-failed 或 stalled 請查看該任務的會話日誌；no-private-chat 表示 Soul 的對話未綁定私聊，或 soul_agent 的發送目的地沒有這個私聊，請先補上；insert-failed 請看 error，這一次會用同一個任務重試。其他原因下，這次的內容不會再交給 Soul，下一次照常。',
      soulMailWakeFailed:
        '按 reason 判斷：task-failed 或 stalled 請查看該任務的會話日誌；no-private-chat 表示 Soul 的對話未綁定私聊，或 soul_agent 的發送目的地沒有這個私聊，請先補好；insert-failed 請查看 error，這一批會以同一個任務重試。其餘原因下這批郵件不再交給 Soul，下一批照常。',
      wikiMemoryWritebackFailed:
        '按 reason 判斷：cli-failed 或 missing-cli 請查看 error，檢查記憶庫位址、密鑰和 Host 上的 nmem 命令行，恢復後會自動重試；label-mismatch 表示這一頁編號下的記憶被改過標籤，Host 不覆寫也不刪除，請到記憶庫查看這條記憶，刪除或補回「百科页」和頁面標籤後會重試；rejected 表示記憶庫拒收了這一版的內容（error 裡是 400、413 或 422），這一版不再重試，頁面改出新版本後會自動再寫，同一頁反覆出現就登記問題。要停止寫回，把 NANOCLAW_WIKI_MEMORY_WRITEBACK 設為 off。',
      capabilityUnavailableInvoked:
        '這個部署未提供該功能（NANOCLAW_UNAVAILABLE_CAPABILITIES）；按 entryPoint 找出並移除仍在呼叫它的技能、提示詞或設定，或改在提供該功能的主機上執行。',
      xAuthSessionExpired:
        'X 登入已失效：在 Mac 執行 pnpm exec tsx scripts/x-auth-sync.ts，將 Edge 的 X 登入狀態重新同步至伺服器；如 Edge 尚未登入 X，請先登入。毋須重新啟動 Host。',
      runtimeRouteInvalid:
        '開啟該智能體的執行路由設定，補齊 Agent 執行環境、原生模型和驗證方式；API Key 路由亦須選擇協定相容的出口。修復並重建前，請勿恢復已暫停的訊息。',
      failureReceiptUndeliverable:
        '任務失敗後沒有可用的通知目的地；請在執行面板查看同一任務的失敗問題，再決定是否重新加入隊列。',
      findingCaseStalled:
        '開啟系統核查頁，查看處理失敗的疑點和運行問題記下的原因；多半是某個模型的憑證失效或額度用完。',
    },
    taskEmpty: {
      title: {
        named: '任務執行沒有產出：{{seriesId}}',
        unnamed: '任務執行沒有產出：未命名系列',
      },
      diagnosis: '這次任務已執行完畢，但沒有產生可觀察的結果，包括檔案變更、訊息或外部呼叫。',
      impact: '這個系列原定的工作，在本次執行中可能未有實際進行。',
      recommendation: '查看該系列最近的執行日誌，確認任務邏輯是否有正確觸發。',
    },
    noMessageTask: {
      title: '後台任務本回合沒有可傳送的訊息',
      diagnosis: '該任務回合已結束，沒有可傳送的訊息。',
      impact: '僅記錄本回合的任務輸出。',
      recommendation: '查看任務結果和執行記錄，確認是否有預期產出；如有聊天正在等待，請查看聊天受阻的問題。',
    },
    noMessage: {
      title: {
        chat: '回合已結束，但沒有回覆發出',
        other: 'Agent 輸出未有產生訊息',
      },
      diagnosis: 'Agent 已產生文字，但未能匹配可傳送的訊息區塊，也沒有可用的後備傳送頻道。',
      impact: '本回合的回覆內容已被捨棄，對方沒有收到回覆。',
      recommendation: '檢查會話的目的地設定和提示詞範本，確認為何沒有產生訊息區塊。',
    },
    toolGuardStart: {
      title: '工具保護啟動失敗',
      diagnosis: '啟動前無法確認工具呼叫保護已生效，因此這次沒有啟動 Agent。',
      impact: '這則訊息的回覆會延遲，重試次數用完前系統會自動重試。',
      recommendation: '請查看事件中每次嘗試的失敗原因，毋須檢查模型憑證。',
    },
    toolMentionGap: {
      title: '說明提到了名單中沒有的工具：{{tools}}',
      diagnosis: '組 {{group}} 的說明寫到了這些工具，但它的工具名單中沒有。',
      impact: 'Agent 按說明使用這些工具時，呼叫會被拒絕。',
      recommendation: '需要的話在組設定中加上這些工具，不需要則修改提到它們的說明；下次啟動時一致便會自動解除。',
    },
    toolNotSelected: {
      title: '呼叫了名單中沒有的工具：{{tool}}',
      diagnosis: '組 {{group}} 的 Agent 呼叫了工具名單以外的工具，呼叫被拒絕。',
      impact: '這次呼叫沒有執行。',
      recommendation: '需要的話在組設定中加上這項工具，之後成功呼叫時便會自動解除；不需要則毋須處理。',
    },
    outboundWrite: {
      title: {
        inbound: '會話收件資料庫讀取失敗',
        outbound: '會話寄件資料庫的句柄失效',
      },
      diagnosis: {
        inbound: '唯讀查詢未能完成，這次寫入採用了後備序號。',
        outbound: '原有寄件資料庫的句柄無法使用，執行器已嘗試重新開啟。',
      },
      impact: {
        recovered: '這則訊息已寫入，但資料庫存取曾經出錯。',
        unconfirmed: '尚未確認這則訊息已寫入。',
      },
      recommendation: '查看原始資料庫錯誤和其後的讀取驗證；寫入保護成功，不代表資料庫已恢復。',
    },
    chatBlocked: {
      titleSeconds: '聊天被後台任務阻塞：{{waiting}} 則訊息最長已等候 {{seconds}} 秒',
      titleMinutes: '聊天被後台任務阻塞：{{waiting}} 則訊息最長已等候 {{minutes}} 分 {{seconds}} 秒',
      diagnosis: {
        taskEnded_other: '後台任務已結束，但聊天隊列尚未處理完；最早一則訊息已等候 {{seconds}} 秒。',
        taskActive_other: '後台任務仍佔用這個會話；最早一則訊息已等候 {{seconds}} 秒。',
      },
      impact: '等待中的聊天訊息尚未獲得回覆。',
      recommendation: '等待任務結束，再確認訊息已恢復傳送；若持續受阻，檢查該任務的執行記錄。',
    },
    unknownDestination: {
      title: '訊息目的地未登記：{{toName}}',
      titleUnknown: '訊息目的地未登記：目的地不明',
      diagnosis: 'Agent 嘗試將訊息傳送至路由設定中不存在的目的地名稱。',
      impact: '這段訊息內容已被捨棄，沒有送達任何頻道。',
      recommendation: '確認該目的地是否已刪除或改名，還是由模型自行編造。',
    },
    acceptProbe: {
      title: '主機端口自我檢查失敗：{{portName}}',
      titleUnknown: '主機端口自我檢查失敗：端口不明',
      diagnosis: '主機連續無法探測自身的 HTTP 監聽端口，連線接受流程可能已停滯。',
      impact: '該端口可能無法接受新連線，影響取決於端口的用途。',
      recommendation: '檢查連線數和檔案描述元是否已耗盡，必要時重新啟動主機程序。',
    },
    containerKilled: {
      title: {
        unknown: '容器已終止：原因不明',
        manual: '容器已終止：操作者或系統手動停止',
        'idle-ceiling': '容器已終止：長時間沒有活動',
        'claim-stuck': '容器已終止：任務佔用狀態長時間未有進展',
        'absolute-ceiling': '容器已終止：執行時間超過絕對上限',
      },
      diagnosis: 'Host 主動終止了這個會話的容器。',
      impact: '容器內尚未完成的步驟已中斷。',
      recommendation: {
        manual: '如仍需繼續，請重新啟動相關任務。',
        automatic: '先檢查任務是否停滯，再重新執行。',
      },
    },
    containerExited: {
      title: {
        oom: '容器疑似因記憶體不足而退出',
        planned: '容器已按計劃停止',
        unexpected: '容器異常退出（退出碼 {{code}}）',
        unexpectedUnknown: '容器異常退出（退出碼不明）',
      },
      diagnosis: {
        oom: '容器因主機未主動發出的訊號而退出，退出碼顯示資源已耗盡。',
        planned: 'Host 主動結束了這個容器，不代表 Agent 本身崩潰。',
        unexpected: '容器在未經主機主動終止的情況下結束。',
      },
      impact: {
        planned: '容器內目前的程序已結束，之後有任務時會按需要重新啟動。',
        unexpected: '容器內尚未完成的步驟可能已中斷。',
      },
      recommendation: {
        oom: '檢查容器的記憶體用量和並行查詢，再重新執行受影響的任務。',
        unexpected: '查看這個會話最近的 Agent 錯誤，確認退出原因後再決定是否重試。',
      },
    },
    sdkError: {
      title: '模型服務呼叫出錯：{{classification}}',
      diagnosis: '模型服務未有傳回可用回應。',
      impact: '這次模型請求遇到錯誤；請查看回合的後續記錄，確認是否有產生回覆或任務結果。',
      recommendation: {
        rateLimit: '等待速率限制窗口重設後再重試。',
        capacity: '上游模型容量已滿，請等待恢復或改用其他模型；排程任務會自動延長間隔後重試。',
        auth: '更新模型服務的登入狀態或憑證後再重試。',
        other: '按會話記錄修正請求或服務狀態後再重試。',
      },
    },
    deliveryRetry: {
      title: '訊息傳送失敗，正在重試',
      diagnosis: '這次傳送遇到暫時故障，系統會延長間隔後再次嘗試。',
      impact: '收件者尚未收到這則訊息，送達將會延遲。',
      recommendation: '先等待自動重試；若持續失敗，再檢查相關頻道的連線和憑證。',
    },
    snapshotParse: {
      title: {
        inbound: '快照解析失敗：無法開啟會話收件資料庫',
        other: '執行快照解析失敗',
      },
      diagnosis: '執行面板讀取已儲存的會話快照時，無法解析其中一項執行記錄。',
      impact: '這次快照中的部分會話資料無法使用，但原始事件不會被改寫。',
      recommendation: '查看原始錯誤，並檢查相關會話資料庫或快照檔案是否仍可讀取。',
    },
    deliveryCancelled: {
      title: {
        exhausted: '訊息已用盡重試次數，停止傳送',
        other: '訊息傳送已停止',
      },
      diagnosis: {
        exhausted: '這則訊息已用盡自動重試次數，傳送程序不會再嘗試。',
        other: '這次傳送故障被判定為無法自動恢復，繼續重試亦無法解決目前問題。',
      },
      impact: '收件者沒有收到這則訊息。',
      recommendation: '修正頻道設定或權限後，從任務或事件詳情手動重新傳送。',
    },
    routingDropped: {
      title: {
        filtered: '訊息被權限閘道攔截',
        other: '收到的訊息未有交給 Agent',
      },
      diagnosis: '訊息未能匹配可執行的路由。',
      impact: '這則訊息未有建立 Agent 處理回合，不會產生回覆。',
      recommendation: '檢查頻道綁定、擁有者權限和入口規則後，再重新傳送。',
    },
    silentStreak: {
      title: {
        named: '任務連續沒有產出：{{seriesId}}',
        unnamed: '任務連續沒有產出：未命名系列',
      },
      diagnosis: {
        count: '該系列最近 {{count}} 次執行均沒有產生可觀察的結果。',
        unknownCount: '該系列最近數次執行均沒有產生可觀察的結果。',
      },
      impact: '這個系列原定的工作可能已不再實際執行。',
      recommendation: '檢查該系列最近數次執行為何持續沒有產出。',
    },
    errorStreak: {
      title: {
        named: '任務連續出錯：{{seriesId}}',
        unnamed: '任務連續出錯：未命名系列',
      },
      diagnosis: {
        count: '該系列最近 {{count}} 次執行均以錯誤結束。',
        unknownCount: '該系列最近數次執行均以錯誤結束。',
      },
      impact: '這個系列原定的工作持續失敗。',
      recommendation: '查看該系列最近數次執行的錯誤，確認是否出於同一原因。',
    },
    reviewFork: {
      title: {
        auth: '復盤無法啟動',
        other: '復盤執行失敗',
      },
      diagnosis: {
        auth: '{{provider}} 憑證已過期或無法使用',
        authGeneric: '模型服務憑證已過期或無法使用',
        other: '{{provider}} 復盤執行失敗',
        otherGeneric: '模型服務的復盤執行失敗',
      },
      impact: '未有產生復盤結果',
      recommendation: {
        auth: '重新登入 {{provider}}',
        authGeneric: '重新登入模型服務',
        other: '查看會話記錄後再發起復盤',
      },
      disambiguated: {
        auth: '復盤無法啟動（驗證失敗）',
        authProvider: '復盤無法啟動（{{provider}}，驗證失敗）',
        timeout: '復盤執行失敗（逾時）',
        timeoutProvider: '復盤執行失敗（{{provider}}，逾時）',
        rateLimit: '復盤執行失敗（速率限制）',
        rateLimitProvider: '復盤執行失敗（{{provider}}，速率限制）',
        runtime: '復盤執行失敗（運行時錯誤）',
        runtimeProvider: '復盤執行失敗（{{provider}}，運行時錯誤）',
        provider: '復盤執行失敗（{{provider}}）',
      },
    },
    evidence: {
      execution: {
        delivery: '向 {{channel}} 用戶 {{id}} 傳送訊息',
        deliveryUnspecified: '向目標頻道的收件者 {{id}} 傳送訊息',
        deliveryTelegram: '向 Telegram 用戶 {{id}} 傳送訊息',
        deliveryWechat: '向微信用戶 {{id}} 傳送訊息',
        deliveryWhatsApp: '向 WhatsApp 用戶 {{id}} 傳送訊息',
        container: '執行容器 {{id}}',
        reviewFork: '復盤執行 {{id}}（{{provider}}）',
        reviewForkGeneric: '復盤執行 {{id}}',
        snapshotInbound: '讀取入站快照',
        snapshotRuntime: '讀取執行快照',
      },
    },
    toolCall: {
      title: {
        named: '{{tool}} 呼叫失敗',
        unnamed: 'Agent 工具呼叫失敗',
        input: 'Agent 提交被拒絕',
        service: '工具服務無法使用',
      },
      diagnosis: {
        input: '這次請求的參數或查詢不符合工具規格',
        service: '無法連線至工具所需的服務',
        operation: '工具這次未有傳回可用結果',
      },
      impact: '這次呼叫未完成；同一智能體之後成功使用這項工具，問題便會自動解除',
      recommendation: {
        input: '按原始錯誤修正參數；使用 query-sql 前先讀取資料結構，再重試',
        operation: '檢查工具所需服務的狀態和原始錯誤後再重試',
      },
    },
    scheduleFailed: {
      title: '排程任務用盡重試次數後仍失敗',
      namedTitle: '排程任務用盡重試次數後仍失敗：{{task}}',
      diagnosis: '任務已用盡自動重試次數',
      impact: '原定工作未能完成',
      recommendation: '查看最近的錯誤，再手動恢復任務',
    },
    receiptUndeliverable: {
      title: '任務失敗通知無法送達：{{task}}',
      diagnosis: '任務已用盡重試次數，但沒有可傳送的聊天目的地，因此未有發出失敗通知',
      impact: '除了執行面板，沒有人會收到這次失敗的通知',
      recommendation: '查看同一任務的失敗問題，確認原因後再決定是否重新加入隊列',
    },
    findingCaseStalled: {
      title: {
        reviewBacklog: '核查發現長時間等不到覆核',
        dailyLimit: '自動修正達到當日上限',
        failedRepeatedly: '系統核查屢次失敗',
      },
      diagnosis: {
        reviewBacklog: '{{count}} 條核查發現在等另一個模型覆核，最早的已等待 {{hours}} 小時',
        dailyLimit: '今天已達自動修正上限，還有 {{count}} 條兩個模型一致的發現等到明天',
        failedRepeatedly: '{{count}} 個核查目標連續失敗 3 次，已停止自動重試',
      },
      impact: '這些發現還沒有結果，已確認的錯誤也沒有改正',
      recommendation:
        '開啟核查發現頁查看發現停在哪一步；覆核積壓先檢查另一個模型的憑證，達到上限時檢查最近的自動修正是否批量誤判',
    },
    deliveryGeneric: {
      title: '訊息傳送需要處理',
      impact: '目標頻道可能未有收到訊息',
      recommendation: '檢查傳送錯誤和重試狀態',
    },
    sdkDiagnosis: {
      quota: '模型帳戶的用量配額不足',
      'rate-limit': '模型服務已觸發速率限制',
      capacity: '模型服務容量已滿',
      network: '模型服務的網絡連線失敗',
      auth: '模型服務身份驗證失敗',
      'context-overflow': '目前的上下文超出模型可處理的範圍',
      'client-error': '模型請求參數或用戶端狀態無效',
      unknown: '模型請求發生未分類的錯誤',
    },
    routingDiagnosis: {
      'no-binding': '目前頻道未有綁定可接收訊息的智能體',
      'denied-by-owner': '訊息傳送者未通過擁有者權限驗證',
      'gate-filtered': '訊息被頻道入口規則篩除',
      'not-engaged': '目前對話未有進入 Agent 處理狀態',
    },
  },
} as const;

export const problemCopyJa = {
  problemCopy: {
    recovery: {
      generic: 'イベントの詳しい状況を確認してから、次の対応を決めてください。',
      extensionHandlerFailed:
        'componentIdとhookで拡張機能を特定してください。ゲートで拒否された場合は、失敗の分類と元のエラーを確認し、復旧を確かめてから再試行してください。',
      extensionServiceStartFailed:
        'componentIdとserviceで起動エラーを確認してください。縮退中のサービスは、修正後にHostを再起動すると復旧します。',
      extensionServiceStopTimeout:
        'componentIdとserviceを確認し、停止処理がタイムアウトした原因を調べてください。次の停止までに、処理が制限時間内に完了することを確認してください。',
      extensionServiceSkipped:
        'unmetに示された依存サービスを特定し、先に修正してください。修正後にHostを再起動すると、このサービスが起動します。',
      extensionServiceStopFailed:
        'componentId、service、reasonで封鎖または停止が失敗した原因を確認してください。中断された処理は次回の起動時に再実行されます。',
      deliveryRetryScheduled:
        'メッセージの再送を続けています。長く解決しない場合は、送信先チャンネルの接続と認証情報を確認してください。',
      deliveryPermanentCancelled:
        'このメッセージの送信は取り消され、再試行されません。チャンネルの送信経路の設定を確認し、手動で再送するか判断してください。',
      deliveryAttachmentMissing:
        '本文は届きましたが、指定された添付ファイルがありません。Agentがセッションのoutboxにファイルを書き込んだか確認し、必要ならファイルの再送を依頼してください。',
      learningPreflightRejected:
        '学習の返信は送信前の検証に通らず、取り消されました。再試行は行われません。reasonを確認し、manifestのバージョン、episodeの段階、またはコースの有効化状態を調べてください。',
      reviewForkFailed:
        'プロバイダーの技術的な記録を確認してから、振り返りをやり直してください。認証情報の問題であれば、再度ログインしてください。',
      toolGuardStartFailed:
        'システムが自動で再試行します。繰り返し発生する場合は、試行ごとの失敗理由を確認してください。',
      sdkError:
        'モデルサービスの状態と認証情報を確認してください。レート制限や利用枠の問題であれば、制限期間がリセットされてから再試行してください。',
      mcpToolError:
        '元のエラーを確認してパラメーターを修正してください。同じエージェントが後でこのツールを正常に使うと、問題は自動的に解消扱いになります。',
      mcpToolNotSelected:
        'このグループにこのツールが必要か確認してください。必要ならグループ設定に追加すると、次に正常に呼び出したときに自動的に解消扱いになります。不要なら対応は不要です。',
      toolMentionGap:
        'このグループにこれらのツールが必要か確認してください。必要ならグループ設定に追加し、不要なら言及している説明を修正してください。次回の起動時に一致していれば自動的に解消扱いになります。',
      chronicleIngestFailed:
        'Chronicleの取り込みエラーを確認し、メッセージの形式やストレージの利用可否を調べてください。',
      turnHookFailed:
        'イベントのhookOwnerフィールドで担当モジュールを特定してください。hookの失敗だけでは、そのターンが失敗したとは判断できません。モジュールのエラーを調べて、修正が必要か判断してください。',
      unknownDestination:
        'ルーティング設定で送信先が削除または改名されていないか確認し、設定のずれか、モデルが存在しない送信先を作ったのかを調べてください。',
      noMessageBlocks:
        'セッションの送信先設定とプロンプトのテンプレートを確認し、このターンで送信可能なメッセージブロックが生成されなかった原因を調べてください。',
      outboundWriteDegraded:
        'セッションデータベースの元のエラーと読み取り検証の記録を確認してください。受信データベースを読めても、送信データベースのハンドルが復旧したとは限りません。',
      chatBlockedByTask:
        'バックグラウンドタスクの終了を待ち、待機中のチャットの送信が再開したか確認してください。まだ止まっている場合は、そのタスクの実行記録を調べてください。',
      containerKilled:
        'セッションのコンテナが停止された理由（idle-ceiling、claim-stuck、absolute-ceiling）を確認し、手動で再起動する必要があるか判断してください。',
      containerExited:
        '終了コードとメモリ不足の疑いを確認し、必要であれば、このセッションのコンテナを手動で再起動してください。',
      containerImageMissing:
        'イベントにあるイメージ名と修復コマンドでイメージを復元してから、Hostを起動してください。エージェント用イメージは、保存済みのパッケージ設定に従って再構築されます。',
      containerHeartbeatStale:
        'コンテナのハートビートが期限切れです。セッションのコンテナが応答しなくなっていないか確認し、必要なら手動で停止してから再起動してください。',
      containerSpawnFailed:
        'エラーの原文をもとに、このエージェントの実行設定とコンテナ環境を確認してください。修正後は次の起動で自動的に再開するので、メッセージを送り直す必要はありません。',
      routingDropped: 'このメッセージのルートの紐付け、権限、ゲートウェイのフィルター設定を確認してください。',
      routingAdapterFailed: 'このチャンネルのアダプターの接続状態と認証情報を確認してください。',
      routingAccessGateFailed:
        'detail.gate で失敗したアクセスゲートを特定し、失敗の種類と元のエラーを確認してください。拒否されたメッセージは再送されないため、原因を解消したら送信者がもう一度送る必要があります。',
      mountDenied: 'コンテナのマウント許可リストを確認し、このパスへの許可を追加する必要があるか判断してください。',
      unauthorizedClicker:
        'この承認操作が探り目的のアクセスだったか確認し、必要なら承認リンクの共有範囲を調べてください。',
      attachmentRejected:
        '添付ファイルのサイズ、パス、頻度の制限を見直す必要があるか確認するか、送信者に添付ファイルの調整を依頼してください。',
      taskFailedAfterMaxRetries:
        'タスクは自動再試行の上限に達しました。直近のエラーを調べ、手動で復旧するか、キューに入れ直してください。',
      taskParked:
        '安全側に停止する方針に従い、タスクを保留しています。クラッシュ前に副作用が発生していないか確認し、resume_taskで再開するか、この実行を断念するか決めてください。',
      recurrenceComputeFailed: 'タスクのrecurrence式が有効か確認してください。',
      installFailed:
        '依存パッケージのインストールエラーを確認し、パッケージ名、バージョン、ネットワークの利用可否を調べてください。',
      rebuildFailed:
        'イメージの再構築エラーを確認し、DockerfileとApple Containerのビルドコンテキストを調べてください。',
      chronicleApplyFailed: 'Chronicleの書き込みエラーと再試行の状態を確認してください。',
      chronicleDispatchMalformed:
        'dispatchのペイロード形式を確認し、上流のシリアライズ方法にずれがないか調べてください。',
      chronicleAccessDenied:
        '拒否された操作、呼び出し元、理由を確認してください。エージェントのプロンプトやコードが、許可されていないChronicle操作を呼び出していないか調べてください。',
      chronicleActorOverridden:
        '名乗られた署名とHostが実際に付けた署名を見比べてください。エージェントのプロンプトやコードが、なぜ別の書き込み元の名前でChronicleに書いているのか調べてください。',
      snapshotParseError:
        '該当するソース（inbound、outbound、heartbeat）のスナップショット形式にずれがないか確認してください。',
      eventWriteFailed:
        'イベントの書き込みが失敗した原因を確認してください。繰り返す場合は、ディスクと中央データベースの状態を調べてください。',
      acceptProbeFailed:
        'ホストの自己チェックが連続して失敗しています。ファイル記述子の枯渇などで接続の受け付けが止まっていないか確認し、必要ならホストプロセスを再起動してください。',
      upstreamDegraded:
        '接続元に到達できるか、認証情報と利用枠を確認してください。接続元が再び応答すると、問題は自動的に解除されます。',
      widgetStartFailed:
        'Widgetのリスナーが起動していません。イベントのhost、port、元のエラーを確認し、ポートの競合やリソースの初期化失敗を調べて対処してから、ホストを再起動してください。',
      duplicateKeys:
        'セッションのデータベースに同じタスク系列の待機中の行が複数あるため、一意インデックスを作成していません。keysの系列を確認して余分な行を取り消してください。次にセッションのデータベースを開いたときにインデックスが自動で作成されます。',
      toolOutcomeUnknown:
        'ツール呼び出しの途中でコンテナが終了したため、この呼び出しの結果は不明で、自動では再実行しません。toolNameとmessageIdで外部への副作用が起きたか確認し、手動でやり直すか決めてください。',
      deliveryOutcomeUnknown:
        '送信中にHostが終了したため、チャネルがこのメッセージを受け取ったか不明で、再送していません。チャネルで届いたか確認し、届いていなければ問題の詳細から配信を再試行し、届いていれば取り消してください。',
      dbVacuumSkipped:
        '中央データベースには回収可能な領域が多くありますが、起動時にVACUUMが実行されませんでした。イベントにあるディレクトリと必要な容量を確認してディスクの空きを確保するか、元のエラーを調べてください。次回のHost起動時に自動で再試行します。',
      nmemCliRepair:
        'nmemのコンテナが動いているか、ホスト上のnmemコマンドがあるディレクトリに書き込めるか確認してください。',
      weatherSource: '天気データの取得元のエラー、最後に取得できた時刻、代替の取得元の状態を確認してください。',
      wordDailyTarget:
        'targetChannelIdで毎日の語彙配信先の論理チャンネルを確認してください。チャンネルが存在し、主となる紐付けがあり、そのチャットが登録済みか調べてください。配信先はWORD_DAILY_DELIVER_VIAで指定し、未設定時はword-dailyです。',
      weatherRecovered: 'データの取得元は復旧しました。最新データの時刻を確認してください。',
      weatherDigestData:
        '朝の天気ダイジェストのこの部分は再試行後も取得できず、本文にその旨を記載しました。天気の取得元に接続できるか確認してください。次のダイジェストで取得できれば自動で解消します。',
      backupStale:
        'MacでNANOCLAW_BACKUP_DIRに指定したディレクトリ内のreceiptsにある最新の受領記録とログを確認してください。未設定の場合は既定のバックアップディレクトリを使用します。取得ジョブがlaunchdで有効なままかも確認してください。',
      backupRecovered: 'バックアップは復旧しました。直近の実行時刻を確認してください。',
      weatherBudget:
        'QWeatherのアカウント使用量とリクエスト頻度を確認してください。上限に達するとリクエストを停止し、翌日または翌月に利用枠が自動で回復します。',
      weatherWechatMirror:
        '早報または警報のWeChatへの写しを送れませんでした。オーナーのWeChat個人チャットがない、複数ある、または書き込みに失敗しています。イベントのreasonとerrorに従って対処してください。直ったあと、次の早報または警報で自動的に復旧し、Telegramの配信には影響しません。',
      taskOutcome:
        'このタスクの実行で、ファイルの変更、メッセージ、外部呼び出しなど、観測可能な結果が得られなかった原因を確認してください。',
      silentStreak: 'このシリーズの直近の実行で、結果が続けて得られない原因を確認してください。',
      errorStreak: 'このシリーズの直近のエラーを調べ、原因が共通しているか確認してください。',
      inboundJournalWriteFailed:
        '受信ジャーナルへの書き込みが失敗し、メッセージを失うおそれがあります。ディスクの状態と上流の読み取り位置を確認してください。',
      inboundReplayDeadLetter:
        'このメッセージはデッドレターに分類されました。再処理の対象期間と上流の読み取り位置を確認し、手動で再送する必要があるか判断してください。',
      inboundReplayDeferred:
        '起動時の再処理は延期され、ジャーナルに未処理の行が残っています。ロックの保持者やネットワークの状態を確認してから、ホストを再起動して再処理を開始してください。',
      inboundRouteFailed:
        'メッセージの振り分けに失敗し、間隔を空けて自動で再試行しています。失敗が続く場合はエラーを確認してください。8 回失敗すると再試行を止めます。',
      channelSessionExpired:
        'チャンネルのログインが失効しました。ポーリングは1時間ごとに再試行します。1時間たっても回復しない場合は、QRコードをもう一度読み取ってログインしてください。',
      feedScoreWriteFailed:
        'イベント発生時に、feed.dbのディスクやマウントで、ホストの高負荷による競合が起きていなかったか確認してください。単発ではなく繰り返す場合は、書き込み競合の原因を別途調査する必要があります。',
      emailDigestEvidenceDowngraded:
        'issuesにある検証に通らなかった引用を確認してください。リンクの注記や句読点などの形式差であれば正規化の追加が必要です。言い換えや捏造であれば、Agentが原文をそのまま引用していません。降格されたメールは未要約のままとなり、次の期間に読み直されます。',
      emailFetchStale:
        '設定ファイルがない場合は、email-accounts.yamlをインストール設定で指定した設定ルートに復元してください。このファイルはバージョン管理の対象外です。取得に成功していない場合は、Hostのログのメール取得エラーとアカウントの認証情報を確認してください。',
      emailFetchRecovered:
        'メールの取得は復旧しました。最後に取得できた時刻と、未要約のまま残っているメールを確認してください。',
      emailGateFailed:
        'errorを確認してください。利用上限やログインのエラーなら、まずHostのChatGPTログインを復旧します。回答の形式違反やタイムアウトは一時的なもので、メールは次の取得後に最大3回まで再判定されます。判定できなかったメールは、Soulには差出人と件名だけが見えます。',
      soulWakeFailed:
        'reasonを確認してください。task-failedまたはstalledならそのタスクのセッションログを、no-private-chatならSoulの会話に個別チャットが紐付いているか、soul_agentの送信先にそのチャットがあるかを確認して先に直してください。insert-failedならerrorを見てください。同じタスクで再試行されます。それ以外の理由では今回の内容はSoulに再び渡されず、次の確認は通常どおり行われます。',
      soulMailWakeFailed:
        'reasonを確認してください。task-failedまたはstalledならそのタスクのセッションログを、no-private-chatならSoulの会話に個別チャットが紐付いていないか、soul_agentの送信先にその個別チャットがないので、先に整えてください。insert-failedならerrorを確認します。この束は同じタスクとして再試行されます。それ以外の理由では、この束はSoulに再度渡されず、次の束は通常どおり渡されます。',
      wikiMemoryWritebackFailed:
        'reasonを確認してください。cli-failedまたはmissing-cliならerrorを見て、メモリサーバーのアドレス、キー、Hostのnmemコマンドラインを確認します。直れば自動で再試行されます。label-mismatchはこのページIDのメモリのラベルが変えられていることを示し、Hostは上書きも削除もしません。メモリストアでそのメモリを確認し、削除するか「百科页」とページのラベルを戻すと再試行されます。rejectedはメモリストアがこの版の内容を拒否したことを示します（errorに400、413または422）。この版は再試行せず、ページの次の版が自動で書き込まれます。同じページで繰り返す場合は課題として登録してください。書き戻しを止めるにはNANOCLAW_WIKI_MEMORY_WRITEBACKをoffにします。',
      capabilityUnavailableInvoked:
        'この環境ではその機能を提供していません（NANOCLAW_UNAVAILABLE_CAPABILITIES）。entryPointから呼び出し元のスキル、プロンプト、設定を探して呼び出しを取り除くか、その機能が使えるホストで実行してください。',
      xAuthSessionExpired:
        'Xのログインが失効しました。Macでpnpm exec tsx scripts/x-auth-sync.tsを実行し、EdgeのXのログイン状態をサーバーに同期し直してください。EdgeでXにログインしていない場合は、先にログインしてください。Hostの再起動は不要です。',
      runtimeRouteInvalid:
        'エージェントの実行ルート設定を開き、Agentのランタイム、ネイティブモデル、認証方式を設定してください。API Keyを使うルートでは、プロトコルに対応した送信経路も必要です。修正と再構築が済むまで、保留中のメッセージを再開しないでください。',
      failureReceiptUndeliverable:
        'タスクが失敗しましたが、通知できる送信先がありません。実行状況の画面で同じタスクの失敗の問題を開き、キューに入れ直すか判断してください。',
      findingCaseStalled:
        'システム検証ページで失敗した項目と実行時の問題に記録された理由を確認してください。多くはモデルの認証情報の失効か利用枠の上限です。',
    },
    taskEmpty: {
      title: {
        named: '実行結果のないタスク：{{seriesId}}',
        unnamed: '実行結果のないタスク：名前のないシリーズ',
      },
      diagnosis:
        '今回のタスク実行は終了しましたが、ファイルの変更、メッセージ、外部呼び出しといった観測可能な結果がありませんでした。',
      impact: 'このシリーズに予定されていた作業が、今回は実際には行われなかった可能性があります。',
      recommendation: 'このシリーズの直近の実行ログを調べ、タスクの処理が正しく開始されたか確認してください。',
    },
    noMessageTask: {
      title: 'バックグラウンドタスクの今回のターンには送信可能なメッセージがありません',
      diagnosis: 'このタスクのターンは終了し、送信可能なメッセージはありません。',
      impact: 'このターンのタスク出力を記録したものです。',
      recommendation:
        'タスクの結果と実行記録を調べ、期待した結果が得られたか確認してください。チャットが待機している場合は、チャットのブロックに関する問題を確認してください。',
    },
    noMessage: {
      title: {
        chat: 'ターンは終了しましたが、返信は送信されませんでした',
        other: 'Agentの出力からメッセージが生成されませんでした',
      },
      diagnosis:
        'Agentはテキストを生成しましたが、送信可能なメッセージブロックに一致せず、代替の送信チャンネルもありませんでした。',
      impact: 'このターンの返信内容は破棄され、相手には届きませんでした。',
      recommendation:
        'セッションの送信先設定とプロンプトのテンプレートを確認し、メッセージブロックが生成されなかった原因を調べてください。',
    },
    toolGuardStart: {
      title: 'ツールガードを起動できませんでした',
      diagnosis: '起動前にツール呼び出しのガードが有効だと確認できなかったため、エージェントを起動しませんでした。',
      impact: 'このメッセージへの返信は遅れます。再試行回数の上限まで、システムが自動で再試行します。',
      recommendation: '試行ごとの失敗理由を確認してください。モデルの認証情報を確認する必要はありません。',
    },
    toolMentionGap: {
      title: '説明が選択外のツールに言及しています：{{tools}}',
      diagnosis: 'グループ {{group}} の説明はこれらのツールに言及していますが、ツールの選択リストに含まれていません。',
      impact: 'エージェントが説明に従ってこれらのツールを呼び出すと、呼び出しは拒否されます。',
      recommendation:
        '必要ならグループ設定にツールを追加し、不要なら言及している説明を修正してください。次回の起動時に一致していれば自動的に解消扱いになります。',
    },
    toolNotSelected: {
      title: '選択外のツールを呼び出しました：{{tool}}',
      diagnosis: 'グループ {{group}} のエージェントがツールの選択リストにないツールを呼び出し、拒否されました。',
      impact: 'この呼び出しは実行されませんでした。',
      recommendation:
        '必要ならグループ設定にツールを追加してください。次に正常に呼び出したときに自動的に解消扱いになります。不要なら対応は不要です。',
    },
    outboundWrite: {
      title: {
        inbound: 'セッションの受信データベースを読み取れませんでした',
        outbound: 'セッションの送信データベースのハンドルが無効になりました',
      },
      diagnosis: {
        inbound: '読み取り専用クエリが失敗し、この書き込みでは代替の連番を使いました。',
        outbound: '元の送信データベースのハンドルを使えなくなったため、ランナーは開き直しを試みました。',
      },
      impact: {
        recovered: 'このメッセージは書き込まれましたが、データベースへのアクセスでエラーが発生しました。',
        unconfirmed: 'このメッセージが書き込まれたかは確認できていません。',
      },
      recommendation:
        '元のデータベースエラーと、その後の読み取り検証を確認してください。保護された書き込みに成功しても、データベースが復旧したとは判断できません。',
    },
    chatBlocked: {
      titleSeconds: 'タスクがチャットをブロック中：待機メッセージ{{waiting}}件、最長{{seconds}}秒待機',
      titleMinutes: 'タスクがチャットをブロック中：待機メッセージ{{waiting}}件、最長{{minutes}}分{{seconds}}秒待機',
      diagnosis: {
        taskEnded_other:
          'バックグラウンドタスクは終了しましたが、チャットのキューはまだ処理し終えていません。最も古いメッセージは{{seconds}}秒待っています。',
        taskActive_other:
          'バックグラウンドタスクがこのセッションを使用中です。最も古いメッセージは{{seconds}}秒待っています。',
      },
      impact: '待機中のチャットメッセージには、まだ返信されていません。',
      recommendation:
        'タスクの終了を待ち、送信が再開したか確認してください。ブロックが続く場合は、そのタスクの実行記録を調べてください。',
    },
    unknownDestination: {
      title: 'メッセージの送信先が未登録です：{{toName}}',
      titleUnknown: 'メッセージの送信先が未登録です：送信先不明',
      diagnosis: 'Agentが、ルーティング設定にない送信先名へメッセージを送ろうとしました。',
      impact: 'このメッセージ内容は破棄され、どのチャンネルにも届きませんでした。',
      recommendation: '送信先が削除または改名されたのか、モデルが存在しない送信先を作ったのか確認してください。',
    },
    acceptProbe: {
      title: 'ホストのポートの自己チェックに失敗：{{portName}}',
      titleUnknown: 'ホストのポートの自己チェックに失敗：ポート不明',
      diagnosis:
        'ホスト自身のHTTP待ち受けポートへのチェックが連続して失敗しています。接続の受け付け処理が止まっている可能性があります。',
      impact: 'このポートで新しい接続を受け付けられない可能性があります。影響はポートの用途によって異なります。',
      recommendation:
        '接続数やファイル記述子の上限に達していないか確認し、必要ならホストプロセスを再起動してください。',
    },
    containerKilled: {
      title: {
        unknown: 'コンテナを停止：理由不明',
        manual: 'コンテナを停止：操作者またはシステムによる手動停止',
        'idle-ceiling': 'コンテナを停止：長時間活動がないため',
        'claim-stuck': 'コンテナを停止：タスクの占有状態が長く進まないため',
        'absolute-ceiling': 'コンテナを停止：実行時間の絶対上限を超えたため',
      },
      diagnosis: 'Hostが、このセッションのコンテナを停止しました。',
      impact: 'コンテナ内で完了していなかった処理は中断されました。',
      recommendation: {
        manual: '続行する必要があれば、対象のタスクを再開してください。',
        automatic: 'タスクが止まっていないか確認してから、実行し直してください。',
      },
    },
    containerExited: {
      title: {
        oom: 'コンテナがメモリ不足で終了した疑いがあります',
        planned: 'コンテナは予定どおり停止しました',
        unexpected: 'コンテナが予期せず終了しました（終了コード{{code}}）',
        unexpectedUnknown: 'コンテナが予期せず終了しました（終了コード不明）',
      },
      diagnosis: {
        oom: 'ホストが送っていないシグナルでコンテナが終了し、終了コードはリソース不足を示しています。',
        planned: 'Hostが意図的にこのコンテナを終了しました。Agent自体のクラッシュを示すものではありません。',
        unexpected: 'ホストによる意図的な停止なしに、コンテナが終了しました。',
      },
      impact: {
        planned: 'コンテナ内の現在のプロセスは終了しました。後続のタスクで必要になれば、再度起動されます。',
        unexpected: 'コンテナ内で完了していなかった処理が、中断された可能性があります。',
      },
      recommendation: {
        oom: 'コンテナのメモリ使用量と同時実行中のクエリを確認してから、影響を受けたタスクを実行し直してください。',
        unexpected: 'このセッションの直近のAgentエラーを確認してから、再試行するか判断してください。',
      },
    },
    sdkError: {
      title: 'モデルサービスの呼び出しエラー：{{classification}}',
      diagnosis: 'モデルサービスから利用可能な応答が返りませんでした。',
      impact:
        '今回のモデルへのリクエストでエラーが発生しました。その後のターンの記録を確認し、返信やタスクの結果が得られたか調べてください。',
      recommendation: {
        rateLimit: 'レート制限の期間がリセットされてから、再試行してください。',
        capacity:
          '上流のモデルの処理容量が埋まっています。復旧を待つか、別のモデルに切り替えてください。スケジュールされたタスクは、間隔を延ばして自動で再試行します。',
        auth: 'モデルサービスへのログインや認証情報を更新してから、再試行してください。',
        other: '技術的な記録に基づいてリクエストやサービスの状態を修正してから、再試行してください。',
      },
    },
    deliveryRetry: {
      title: 'メッセージの送信に失敗し、再試行中です',
      diagnosis: '今回の送信で一時的な障害が発生しました。待機時間を延ばしながら再送します。',
      impact: '受信者にはまだこのメッセージが届いておらず、配信が遅れています。',
      recommendation:
        'まず自動再試行を待ってください。失敗が続く場合は、チャンネルの接続と認証情報を確認してください。',
    },
    snapshotParse: {
      title: {
        inbound: 'スナップショットの解析に失敗：セッションの受信データベースを開けません',
        other: '実行状態のスナップショットを解析できませんでした',
      },
      diagnosis: '実行状況の画面で、保存済みのセッションの実行記録を解析できませんでした。',
      impact: 'このスナップショットではセッション情報の一部を利用できません。元のイベントは書き換えられません。',
      recommendation:
        '元のエラーを確認し、セッションのデータベースやスナップショットをまだ読み取れるか調べてください。',
    },
    deliveryCancelled: {
      title: {
        exhausted: 'メッセージの再試行上限に達し、送信を打ち切りました',
        other: 'メッセージの送信を打ち切りました',
      },
      diagnosis: {
        exhausted: 'このメッセージは自動再試行の上限に達し、配信処理で再試行されることはありません。',
        other: 'この送信の障害は自動復旧できないと判断されました。再試行を続けても、現在の問題は解決しません。',
      },
      impact: '受信者には、このメッセージが届きませんでした。',
      recommendation: 'チャンネルの設定や権限を修正してから、タスクまたはイベントの詳細で手動で再送してください。',
    },
    routingDropped: {
      title: {
        filtered: 'アクセス制御ゲートがメッセージをブロックしました',
        other: '受信メッセージがAgentに渡されませんでした',
      },
      diagnosis: 'メッセージに一致する実行可能なルートがありませんでした。',
      impact: 'このメッセージではAgentのターンが開始されず、返信は生成されません。',
      recommendation: 'チャンネルの紐付け、所有者の権限、受け付けルールを確認してから、再送してください。',
    },
    silentStreak: {
      title: {
        named: 'タスクで結果が得られない状態が続いています：{{seriesId}}',
        unnamed: 'タスクで結果が得られない状態が続いています：名前のないシリーズ',
      },
      diagnosis: {
        count: 'このシリーズの直近{{count}}回の実行では、いずれも観測可能な結果がありませんでした。',
        unknownCount: 'このシリーズの直近の実行では、観測可能な結果が続けて得られていません。',
      },
      impact: 'このシリーズに予定されている作業が、実際には行われなくなっている可能性があります。',
      recommendation: 'このシリーズの直近の実行で、結果が続けて得られない原因を確認してください。',
    },
    errorStreak: {
      title: {
        named: 'タスクの失敗が続いています：{{seriesId}}',
        unnamed: 'タスクの失敗が続いています：名前のないシリーズ',
      },
      diagnosis: {
        count: 'このシリーズの直近{{count}}回の実行は、いずれもエラーで終了しました。',
        unknownCount: 'このシリーズの直近の実行は、続けてエラーで終了しています。',
      },
      impact: 'このシリーズに予定されている作業が、失敗し続けています。',
      recommendation: 'このシリーズの直近のエラーを調べ、原因が共通しているか確認してください。',
    },
    reviewFork: {
      title: {
        auth: '振り返りを開始できませんでした',
        other: '振り返りの実行に失敗しました',
      },
      diagnosis: {
        auth: '{{provider}}の認証情報が期限切れか、利用できません',
        authGeneric: 'モデルサービスの認証情報が期限切れか、利用できません',
        other: '{{provider}}の振り返りの実行に失敗しました',
        otherGeneric: 'モデルサービスの振り返りの実行に失敗しました',
      },
      impact: '振り返りの結果は得られませんでした',
      recommendation: {
        auth: '{{provider}}に再度ログインしてください',
        authGeneric: 'モデルサービスに再度ログインしてください',
        other: '技術的な記録を確認してから、振り返りをやり直してください',
      },
      disambiguated: {
        auth: '振り返りを開始できませんでした（認証失敗）',
        authProvider: '振り返りを開始できませんでした（{{provider}}、認証失敗）',
        timeout: '振り返りの実行に失敗しました（タイムアウト）',
        timeoutProvider: '振り返りの実行に失敗しました（{{provider}}、タイムアウト）',
        rateLimit: '振り返りの実行に失敗しました（レート制限）',
        rateLimitProvider: '振り返りの実行に失敗しました（{{provider}}、レート制限）',
        runtime: '振り返りの実行に失敗しました（実行時エラー）',
        runtimeProvider: '振り返りの実行に失敗しました（{{provider}}、実行時エラー）',
        provider: '振り返りの実行に失敗しました（{{provider}}）',
      },
    },
    evidence: {
      execution: {
        delivery: '{{channel}}の利用者 {{id}} へのメッセージ送信',
        deliveryUnspecified: '送信先チャンネルの受信者 {{id}} へのメッセージ送信',
        deliveryTelegram: 'Telegramの利用者 {{id}} へのメッセージ送信',
        deliveryWechat: 'WeChatの利用者 {{id}} へのメッセージ送信',
        deliveryWhatsApp: 'WhatsAppの利用者 {{id}} へのメッセージ送信',
        container: 'コンテナ {{id}} の実行',
        reviewFork: '振り返りの実行 {{id}}（{{provider}}）',
        reviewForkGeneric: '振り返りの実行 {{id}}',
        snapshotInbound: '受信スナップショットの読み取り',
        snapshotRuntime: '実行状態のスナップショットの読み取り',
      },
    },
    toolCall: {
      title: {
        named: '{{tool}}の呼び出しに失敗しました',
        unnamed: 'Agentのツール呼び出しに失敗しました',
        input: 'Agentの送信内容が拒否されました',
        service: 'ツールのサービスを利用できません',
      },
      diagnosis: {
        input: '今回のリクエストのパラメーターやクエリが、ツールの仕様を満たしていません',
        service: 'このツールに必要なサービスに接続できませんでした',
        operation: '今回の呼び出しでは、ツールから利用可能な結果が返りませんでした',
      },
      impact:
        '今回の呼び出しは完了しませんでした。同じエージェントが後でこのツールを正常に使うと、問題は自動的に解消扱いになります',
      recommendation: {
        input:
          '元のエラーに従ってパラメーターを修正してください。query-sqlでは、再試行の前にスキーマを確認してください',
        operation: 'ツールが依存するサービスの状態と元のエラーを確認してから、再試行してください',
      },
    },
    scheduleFailed: {
      title: 'スケジュールされたタスクが再試行上限に達して失敗しました',
      namedTitle: 'スケジュールされたタスクが再試行上限に達して失敗しました：{{task}}',
      diagnosis: 'タスクは自動再試行の上限に達しました',
      impact: '予定されていた作業は完了しませんでした',
      recommendation: '直近のエラーを調べ、タスクを手動で復旧してください',
    },
    receiptUndeliverable: {
      title: 'タスクの失敗通知を届けられませんでした：{{task}}',
      diagnosis: 'タスクは再試行上限に達しましたが、チャットの送信先がないため、失敗通知は送信されませんでした',
      impact: '実行状況の画面以外では、この失敗は通知されません',
      recommendation: '同じタスクの失敗の問題を開き、原因を確認してから、キューに入れ直すか判断してください',
    },
    findingCaseStalled: {
      title: {
        reviewBacklog: '検証結果が長くレビュー待ちになっています',
        dailyLimit: '自動修正が1日の上限に達しました',
        failedRepeatedly: 'システム検証が繰り返し失敗しています',
      },
      diagnosis: {
        reviewBacklog:
          '{{count}}件の検証結果がもう一方のモデルのレビューを待っており、最も古いものは{{hours}}時間待っています',
        dailyLimit: '自動修正が1日の上限に達しました。両モデルの判断が一致した{{count}}件は明日まで待ちます',
        failedRepeatedly: '{{count}}件の検証対象が3回続けて失敗し、自動再試行を止めました',
      },
      impact: 'これらの検証結果にはまだ結果がなく、確認済みの誤りも修正されていません',
      recommendation:
        '検証結果の画面で止まっている段階を確認してください。レビューの滞留はまずもう一方のモデルの認証を、上限到達時は最近の自動修正が誤っていないかを確認してください',
    },
    deliveryGeneric: {
      title: 'メッセージの送信に対応が必要です',
      impact: '送信先チャンネルにメッセージが届いていない可能性があります',
      recommendation: '送信エラーと再試行の状態を確認してください',
    },
    sdkDiagnosis: {
      quota: 'モデルのアカウントの利用枠が不足しています',
      'rate-limit': 'モデルサービスのレート制限に達しました',
      capacity: 'モデルサービスの処理容量が埋まっています',
      network: 'モデルサービスへのネットワーク接続に失敗しました',
      auth: 'モデルサービスの認証に失敗しました',
      'context-overflow': 'コンテキストがモデルの上限を超えています',
      'client-error': 'モデルへのリクエストのパラメーター、またはクライアントの状態が無効です',
      unknown: 'モデルへのリクエストで、未分類のエラーが発生しました',
    },
    routingDiagnosis: {
      'no-binding': 'このチャンネルには、メッセージを受け取るエージェントが紐付けられていません',
      'denied-by-owner': '送信者が所有者の権限チェックに通りませんでした',
      'gate-filtered': 'チャンネルの受け付けルールでメッセージが除外されました',
      'not-engaged': 'この会話ではAgentの処理が開始されませんでした',
    },
  },
} as const;

export const problemCopyResources = {
  'zh-CN': { translation: problemCopyZhCN },
  en: { translation: problemCopyEn },
  'zh-HK': { translation: problemCopyZhHK },
  ja: { translation: problemCopyJa },
} as const;
