export const problemOperationDefinitions = {
  'operation.confirm.deliveryCancel': {
    session: 'string',
    message: 'string',
  },
  'operation.confirm.stopContainer': {
    session: 'string',
  },
  'operation.confirm.cancelCurrentTask': {},
  'operation.confirm.groupRebuild': {
    group: 'string',
  },
  'operation.result.deliveryCancel': {
    session: 'string',
    message: 'string',
  },
  'operation.result.deliveryRetry': {
    session: 'string',
    message: 'string',
  },
  'operation.result.deliveryRetryUnchanged': {
    session: 'string',
    message: 'string',
  },
  'operation.result.stopContainer': {
    session: 'string',
  },
  'operation.result.stopContainerIdle': {
    session: 'string',
  },
  'operation.result.cancelCurrentTask': {},
  'operation.result.cancelCurrentTaskIdle': {},
  'operation.result.groupRebuild': {
    group: 'string',
    count: 'number',
  },
  'operation.result.groupRebuildIdle': {
    group: 'string',
  },
  'operation.result.issueAckSet': {
    issue: 'string',
    until: 'string',
  },
  'operation.result.issueAckSetReason': {
    issue: 'string',
    until: 'string',
    reason: 'string',
  },
  'operation.result.issueAckCleared': {
    issue: 'string',
  },
  'operation.result.issueAckClearedReason': {
    issue: 'string',
    reason: 'string',
  },
} as const;
export const problemOperationsZhCN = {
  operation: {
    confirm: {
      deliveryCancel: '永久取消会话 {{session}} 中的投递 {{message}}。此操作不可撤销。',
      stopContainer: '停止会话 {{session}} 的运行中容器。这会中断正在执行的回合。',
      cancelCurrentTask: '取消这次后台运行，不取消整个系列。已经提交的写入不会回滚；排队的聊天将继续处理。',
      groupRebuild: '重启智能体 {{group}} 的运行中容器；容器将在后续活动时按已保存配置启动。这会中断正在执行的回合。',
    },
    result: {
      deliveryCancel: '会话 {{session}} 中投递 {{message}} 的取消请求已处理。',
      deliveryRetry: '会话 {{session}} 中投递 {{message}} 的重试时间已重置。',
      deliveryRetryUnchanged:
        '会话 {{session}} 中投递 {{message}} 的重试记录未改变；该记录可能已到重试时间，或没有匹配的记录。',
      stopContainer: '已停止会话 {{session}} 的运行中容器。',
      stopContainerIdle: '会话 {{session}} 没有需要停止的运行中容器。',
      cancelCurrentTask: '这次后台运行已取消；系列保留，已完成写入未回滚。',
      cancelCurrentTaskIdle: '目标任务已不在执行，没有取消其他回合。',
      groupRebuild: '智能体 {{group}} 已停止 {{count}} 个运行中容器；后续活动时将按已保存配置启动。',
      groupRebuildIdle: '智能体 {{group}} 没有需要停止的运行中容器；已保存配置将在下一次启动时生效。',
      issueAckSet: '已设置问题 {{issue}} 的静默，截止 {{until}}。',
      issueAckSetReason: '已设置问题 {{issue}} 的静默，截止 {{until}}。备注：{{reason}}',
      issueAckCleared: '已解除问题 {{issue}} 的静默。',
      issueAckClearedReason: '已解除问题 {{issue}} 的静默。备注：{{reason}}',
    },
  },
} as const;
export const problemOperationsEn = {
  operation: {
    confirm: {
      deliveryCancel: 'Permanently cancel delivery {{message}} in session {{session}}. This cannot be undone.',
      stopContainer: 'Stop the live container for session {{session}}. This interrupts any in-flight turn.',
      cancelCurrentTask:
        'Cancel this background run, not its series. Completed writes will not be rolled back; queued chats will continue.',
      groupRebuild:
        'Restart running containers for agent {{group}}; they respawn with the saved configuration on subsequent activity. This interrupts in-flight turns.',
    },
    result: {
      deliveryCancel: 'Processed the cancellation request for delivery {{message}} in session {{session}}.',
      deliveryRetry: 'Reset the retry time for delivery {{message}} in session {{session}}.',
      deliveryRetryUnchanged:
        'No retry record changed for delivery {{message}} in session {{session}}; it may already be due or no matching record exists.',
      stopContainer: 'Stopped the live container for session {{session}}.',
      stopContainerIdle: 'Session {{session}} had no live container to stop.',
      cancelCurrentTask:
        'The current background run was cancelled. Its series is retained and completed writes were not rolled back.',
      cancelCurrentTaskIdle: 'The target task was no longer running; no other turn was cancelled.',
      groupRebuild:
        'For agent {{group}}, running containers stopped: {{count}}. They will respawn with the saved configuration on subsequent activity.',
      groupRebuildIdle:
        'Agent {{group}} had no live container to stop; the saved configuration will take effect at the next spawn.',
      issueAckSet: 'Set silence for problem {{issue}} until {{until}}.',
      issueAckSetReason: 'Set silence for problem {{issue}} until {{until}}. Note: {{reason}}',
      issueAckCleared: 'Cleared silence for problem {{issue}}.',
      issueAckClearedReason: 'Cleared silence for problem {{issue}}. Note: {{reason}}',
    },
  },
} as const;

export const problemOperationsZhHK = {
  operation: {
    confirm: {
      deliveryCancel: '永久取消會話 {{session}} 中的投遞 {{message}}。此操作無法復原。',
      stopContainer: '停止會話 {{session}} 的執行中容器。這會中斷正在執行的回合。',
      cancelCurrentTask: '取消這次後台執行，不取消整個系列。已完成的寫入不會還原；排隊中的聊天會繼續處理。',
      groupRebuild:
        '重新啟動智能體 {{group}} 的執行中容器；容器會在後續活動時按已儲存設定啟動。這會中斷正在執行的回合。',
    },
    result: {
      deliveryCancel: '已處理會話 {{session}} 中投遞 {{message}} 的取消請求。',
      deliveryRetry: '已重設會話 {{session}} 中投遞 {{message}} 的重試時間。',
      deliveryRetryUnchanged:
        '會話 {{session}} 中投遞 {{message}} 的重試記錄未變更；該記錄可能已到重試時間，或沒有符合的記錄。',
      stopContainer: '已停止會話 {{session}} 的執行中容器。',
      stopContainerIdle: '會話 {{session}} 沒有需要停止的執行中容器。',
      cancelCurrentTask: '這次後台執行已取消；系列保留，已完成的寫入未還原。',
      cancelCurrentTaskIdle: '目標任務已不在執行，沒有取消其他回合。',
      groupRebuild: '智能體 {{group}} 已停止 {{count}} 個執行中容器；後續活動時會按已儲存設定啟動。',
      groupRebuildIdle: '智能體 {{group}} 沒有需要停止的執行中容器；已儲存設定會在下次啟動時生效。',
      issueAckSet: '已設定問題 {{issue}} 的靜默，截止 {{until}}。',
      issueAckSetReason: '已設定問題 {{issue}} 的靜默，截止 {{until}}。備註：{{reason}}',
      issueAckCleared: '已解除問題 {{issue}} 的靜默。',
      issueAckClearedReason: '已解除問題 {{issue}} 的靜默。備註：{{reason}}',
    },
  },
} as const;
export const problemOperationsJa = {
  operation: {
    confirm: {
      deliveryCancel: 'セッション{{session}}の配信{{message}}を永久にキャンセルします。この操作は取り消せません。',
      stopContainer: 'セッション{{session}}の実行中のコンテナを停止します。実行中のターンは中断されます。',
      cancelCurrentTask:
        '今回のバックグラウンド実行をキャンセルします。シリーズ全体は継続し、完了済みの書き込みは元に戻りません。待機中のチャットは引き続き処理されます。',
      groupRebuild:
        'エージェント{{group}}の実行中のコンテナを再起動します。次のアクティビティで保存済み設定を使って起動します。実行中のターンは中断されます。',
    },
    result: {
      deliveryCancel: 'セッション{{session}}の配信{{message}}のキャンセル要求を処理しました。',
      deliveryRetry: 'セッション{{session}}の配信{{message}}の再試行時刻をリセットしました。',
      deliveryRetryUnchanged:
        'セッション{{session}}の配信{{message}}の再試行記録は変更されませんでした。すでに再試行時刻を過ぎているか、該当する記録がありません。',
      stopContainer: 'セッション{{session}}の実行中のコンテナを停止しました。',
      stopContainerIdle: 'セッション{{session}}に停止対象のコンテナはありませんでした。',
      cancelCurrentTask:
        '今回のバックグラウンド実行をキャンセルしました。シリーズは維持され、完了済みの書き込みは元に戻していません。',
      cancelCurrentTaskIdle: '対象のタスクはすでに実行を終えていました。他のターンはキャンセルしていません。',
      groupRebuild:
        'エージェント{{group}}の実行中のコンテナを{{count}}個停止しました。次のアクティビティで保存済み設定を使って起動します。',
      groupRebuildIdle:
        'エージェント{{group}}に停止対象のコンテナはありませんでした。保存済み設定は次の起動時に適用されます。',
      issueAckSet: '問題{{issue}}の通知を{{until}}まで抑制しました。',
      issueAckSetReason: '問題{{issue}}の通知を{{until}}まで抑制しました。メモ：{{reason}}',
      issueAckCleared: '問題{{issue}}の通知抑制を解除しました。',
      issueAckClearedReason: '問題{{issue}}の通知抑制を解除しました。メモ：{{reason}}',
    },
  },
} as const;
export const problemOperationsResources = {
  'zh-CN': { translation: problemOperationsZhCN },
  en: { translation: problemOperationsEn },
  'zh-HK': { translation: problemOperationsZhHK },
  ja: { translation: problemOperationsJa },
} as const;
