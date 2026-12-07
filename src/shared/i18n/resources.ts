import { inspectionResources, inspectionZhCN, inspectionEn } from './inspection-copy.js';
import { weatherMapResources } from './weather-map-copy.js';
import { coursesResources } from './courses-copy.js';
import { handbookResources } from './handbook-copy.js';
import { productErrorResources } from './product-error-copy.js';
import { shellResources } from './shell-copy.js';
import { passkeysResources } from './passkeys-copy.js';
import {
  accessRequestsEn,
  accessRequestsPluralParameters,
  accessRequestsResources,
  accessRequestsZhCN,
} from './access-requests-copy.js';
import { serverLoginResources } from './server-login-copy.js';
import { runtimeResources } from './runtime-copy.js';
import { groupCopyResources } from './group-copy.js';
import { semanticCopyResources } from './semantic-copy.js';
import { eventDetailResources } from './event-detail-copy.js';
import { problemCopyResources } from './problem-copy.js';
import { chronicleChecksCopyResources } from './chronicle-checks-copy.js';
import { chronicleAuditorCopyResources } from './chronicle-auditor-copy.js';
import {
  chronicleChecksHomeCopyEn,
  chronicleChecksHomeCopyResources,
  chronicleChecksHomeCopyZhCN,
} from './chronicle-checks-home-copy.js';
import { memoryAuditsCopyResources } from './memory-audits-copy.js';
import { memoryCopyResources } from './memory-settings-copy.js';
import { problemOperationsResources } from './problem-operations.js';
import { developmentReportResources } from './development-report-copy.js';
import { developmentCopyResources } from './development-copy.js';
import { sessionsResources, sessionsPluralParameters } from './sessions-copy.js';
import { sessionReadingResources } from './session-reading.js';
import { sessionTurnsResources } from './session-turns-copy.js';
import { overviewUsageResources } from './overview-usage-copy.js';
import {
  chronicleDraftsCopyEn,
  chronicleDraftsCopyResources,
  chronicleDraftsCopyZhCN,
} from './chronicle-drafts-copy.js';
import { chronicleStatementsCopyResources } from './chronicle-statements-copy.js';
import { chroniclePagesCopyResources } from './chronicle-pages-copy.js';
import { chronicleTimelineCopyResources } from './chronicle-timeline-copy.js';
import { chronicleFragmentsCopyResources } from './chronicle-fragments-copy.js';
import { toolsCopyResources } from './tools-copy.js';
import { wordCopyResources } from './word-copy.js';
import { wikiCopyResources } from './wiki-copy.js';
import { reviewRunsCopyResources } from './review-runs-copy.js';
import { agentsCopyResources } from './agents-copy.js';
import { widgetDetailCopyResources } from './widget-detail-copy.js';
import { weatherPanelCopyResources, weatherPanelCopyZhCN, weatherPanelCopyEn } from './weather-panel-copy.js';
import { weatherPushCopyResources, weatherPushCopyZhCN, weatherPushCopyEn } from './weather-push-copy.js';
import { voiceReplyCopyResources, voiceReplyCopyZhCN, voiceReplyCopyEn } from './voice-reply-copy.js';

import { coursesPluralParameters } from './courses-copy.js';
import { handbookPluralParameters } from './handbook-copy.js';
import { handbookZhCN, handbookEn } from './handbook-copy.js';

import { toolsCopyZhCN, toolsCopyEn, toolsCopyPluralParameters } from './tools-copy.js';
import { sessionsZhCN, sessionsEn } from './sessions-copy.js';
import { overviewUsageZhCN, overviewUsageEn, overviewUsagePluralParameters } from './overview-usage-copy.js';
import { chronicleFragmentsCopyPluralParameters } from './chronicle-fragments-copy.js';
import { chronicleTimelineCopyPluralParameters } from './chronicle-timeline-copy.js';
import { chroniclePagesCopyPluralParameters } from './chronicle-pages-copy.js';
import { chronicleStatementsCopyPluralParameters } from './chronicle-statements-copy.js';
import { shellZhCN, shellEn, shellPluralParameters } from './shell-copy.js';
import { productErrorZhCN, productErrorEn } from './product-error-copy.js';
import {
  runtimeCopyZhCN,
  runtimeCopyEn,
  runtimeCopyPluralParameters,
  runtimeKindZhCN,
  runtimeKindEn,
} from './runtime-copy.js';
import type { MessageKey, MessageParameters, SupportedLocale } from './messages.js';
import { problemCopyEn, problemCopyZhCN, problemCopyPluralParameters } from './problem-copy.js';
import { problemOperationsEn, problemOperationsZhCN } from './problem-operations.js';
import { sessionReadingEn, sessionReadingZhCN, sessionReadingPluralParameters } from './session-reading.js';
import { sessionTurnsEn, sessionTurnsZhCN, sessionTurnsPluralParameters } from './session-turns-copy.js';
import { semanticCopyEn, semanticCopyZhCN, semanticCopyPluralParameters } from './semantic-copy.js';
import { eventDetailEn, eventDetailZhCN, eventDetailPluralParameters } from './event-detail-copy.js';
import { groupCopyEn, groupCopyZhCN, groupCopyPluralParameters } from './group-copy.js';
import { chronicleFragmentsCopyEn, chronicleFragmentsCopyZhCN } from './chronicle-fragments-copy.js';
import { chronicleTimelineCopyEn, chronicleTimelineCopyZhCN } from './chronicle-timeline-copy.js';
import { memoryAuditsCopyEn, memoryAuditsCopyZhCN, memoryAuditsCopyPluralParameters } from './memory-audits-copy.js';
import {
  memorySettingsCopyEn,
  memorySettingsCopyZhCN,
  memorySettingsCopyPluralParameters,
} from './memory-settings-copy.js';
import { wordCopyEn, wordCopyZhCN, wordCopyPluralParameters } from './word-copy.js';
import { wikiCopyEn, wikiCopyZhCN, wikiCopyPluralParameters } from './wiki-copy.js';
import { reviewRunsCopyEn, reviewRunsCopyPluralParameters, reviewRunsCopyZhCN } from './review-runs-copy.js';
import { agentsCopyEn, agentsCopyPluralParameters, agentsCopyZhCN } from './agents-copy.js';
import {
  chronicleAuditorCopyEn,
  chronicleAuditorCopyZhCN,
  chronicleAuditorPluralParameters,
} from './chronicle-auditor-copy.js';
import { chronicleChecksCopyEn, chronicleChecksCopyZhCN } from './chronicle-checks-copy.js';
import { chroniclePagesCopyEn, chroniclePagesCopyZhCN } from './chronicle-pages-copy.js';
import { chronicleStatementsCopyEn, chronicleStatementsCopyZhCN } from './chronicle-statements-copy.js';
import { developmentCopyEn, developmentCopyZhCN, developmentCopyPluralParameters } from './development-copy.js';
import { developmentReportEn, developmentReportZhCN } from './development-report-copy.js';
import { passkeysCopyEn, passkeysCopyZhCN } from './passkeys-copy.js';
import { coursesCopyEn, coursesCopyZhCN } from './courses-copy.js';
import { widgetDetailCopyEn, widgetDetailCopyZhCN } from './widget-detail-copy.js';
import { serverLoginEn, serverLoginZhCN } from './server-login-copy.js';

export { chronicleFragmentsCopyResources } from './chronicle-fragments-copy.js';
export { chronicleTimelineCopyResources } from './chronicle-timeline-copy.js';
export { chroniclePagesCopyResources } from './chronicle-pages-copy.js';
export { chronicleStatementsCopyResources } from './chronicle-statements-copy.js';
export { coursesResources } from './courses-copy.js';
export { handbookResources } from './handbook-copy.js';
export { runtimeResources } from './runtime-copy.js';
export { chronicleChecksCopyResources } from './chronicle-checks-copy.js';
export { chronicleAuditorCopyResources } from './chronicle-auditor-copy.js';
export { chronicleChecksHomeCopyResources } from './chronicle-checks-home-copy.js';

export const problemsZhCN = {
  problems: {
    title: '问题',
    recentWindow: '最近 30 天',
    settledWhen: '{{when}}平息',
    lastWhen: '最近 {{when}}',
    showRest_other: '显示其余 {{n, number}} 条',
    filterAll: '全部',
    empty: '这段时间没有问题记录。',
    groupSummary: '{{group}} 等 {{n, number}} 个智能体',
    filterTask: '任务 {{name}}',
    filterSession: '会话 {{name}}',
    filterGroup: '智能体 {{name}}',
    banner: {
      window: '仅统计最近 {{n, number}} 条事件，更早未计入。',
    },
    section: { ongoing: '正在发生', stopped: '最近停止（24 小时内）', archive: '历史档案' },
    loading: '正在读取问题…',
    loadingArchive: '正在读取历史档案…',
    error: '问题读取失败：{{error}}',
  },
  col: {
    state: '状态',
    problem: '问题',
    groups: '影响智能体',
    groupsPast: '曾影响',
    count: '次数',
    first: '首次',
    last: '最近',
    settledAt: '平息于',
  },
  common: { cancel: '取消', close: '关闭', processing: '处理中…', pageIntro: '页面说明', costAbout: '约 {{amount}}' },
  channel: { wechat: '微信' },
  severity: { error: '错误', warning: '注意' },
  state: { ongoing: '正在发生', stopped: '已停止', resolved: '已解决', silenced: '已静默', archived: '已归档' },
  detail: {
    back: '问题',
    sessionColumn: '会话',
    recordColumn: '记录',
    copy: '复制',
    copied: '已复制',
    techModule: '所属模块',
    techAction: '执行动作',
    techFirst: '首次出现',
    techLast: '最近出现',
    techEventId: '事件编号',
    techTaskId: '任务编号',
    techSessionId: '会话编号',
    techPerGroup: '各智能体次数',
    techCauseChain: '原因链',
    techRawError: '原始错误',
    checkTime: '核查时间',
    checkVersion: '核查版本',
    checkCommit: '代码提交',
    showRestGroups_other: '显示其余 {{n, number}} 个智能体',
    actions: '问题操作',
    loading: '正在读取问题详情…',
    notFound: '找不到该问题或读取失败。',
    lastOccurrence: '最近一次记录',
    history: '发生历史',
    stateLog: '状态记录',
    allGroupsCounts: '全部影响智能体及次数',
    waitingMessages: '等待中的消息',
    waitingThreshold: '超过 2 分钟算等待，10 分钟后升级',
    waitingArrival: '到达',
    waitingSource: '来源',
    waitingElapsed: '已等',
    waitingDuration_other: '{{seconds, number}} 秒',
    waitingRepliedAt: '回复于',
    waitingUnrecorded: '未记录',
    waitingNote: '只列到达时间与来源；消息原文请在会话页查看。',
    time: '时间',
    session: '会话 {{session}}',
    sameSession: '同上会话',
    sameDelivery: '同上投递',
    silenceExpires: '静默到期',
    firstRecorded: '首次记录',
    host: '主机',
    selectDuration: '选择时长',
    viewRawEvidence: '查看原始证据',
    count_other: '{{n, number}} 次',
    groupLocal: '本智能体 {{group}}',
    historyCollapsed_other: '共 {{n, number}} 次，{{from}}–{{to}}',
    deliveryTarget: '{{channel}} {{id}}',
  },
  facts: {
    first: '首次',
    last: '最近',
    global: '全局',
    globalMulti: '{{n, number}} 次，跨 {{m, number}} 个智能体',
    currentAffected: '当前受影响智能体',
    next: '下一步',
  },
  evidence: { raw: '报错原文', doing: '当时在做' },
  action: {
    stopContainer: '停止容器',
    rebuildContainers: '重建智能体容器',
    silence: '静默',
    silenceDuration: '静默时长',
    silenceDays_other: '{{d, number}} 天',
    retryNow: '立即重试',
    cancelDelivery: '取消投递',
    execute: '执行',
    confirm: '确认{{action}}',
    running: '执行中…',
    cancelCurrentTask: '取消这次后台运行',
    receipt: '{{action}}已完成，操作回执已记录。',
    silencedReceipt_other: '已静默 {{d, number}} 天，操作回执已记录。',
  },
} as const;

export const problemHistoryZhCN = { history: { retryN: '第 {{n}} 次重试；下次 {{t}}' } } as const;

export const runtimeZhCN = {
  kind: {
    'container-exited': '容器异常退出（退出码 {{code}}）',
    'delivery-retry': '消息投递失败，正在重试',
    'tool-call-failed': '{{tool}} 调用失败',
  },
  time: {
    justNow: '刚刚',
    minutesAgo_other: '{{n, number}} 分钟前',
    hoursAgo_other: '{{n, number}} 小时前',
    daysAgo_other: '{{n, number}} 天前',
  },
} as const;

export const problemsEn = {
  problems: {
    title: 'Problems',
    recentWindow: 'Last 30 days',
    settledWhen: 'calmed {{when}}',
    lastWhen: 'last {{when}}',
    showRest_one: 'Show {{n, number}} more',
    showRest_other: 'Show {{n, number}} more',
    filterAll: 'All',
    empty: 'No problems recorded in this period.',
    groupSummary: '{{group}} and others ({{n, number}} agents)',
    filterTask: 'Task {{name}}',
    filterSession: 'Session {{name}}',
    filterGroup: 'Agent {{name}}',
    banner: {
      window: 'Only the most recent {{n, number}} events are included.',
    },
    section: { ongoing: 'Ongoing', stopped: 'Recently stopped (within 24 hours)', archive: 'Archive' },
    loading: 'Loading problems…',
    loadingArchive: 'Loading archive…',
    error: 'Could not load problems: {{error}}',
  },
  col: {
    state: 'State',
    problem: 'Problem',
    groups: 'Affected agents',
    groupsPast: 'Previously affected',
    count: 'Count',
    first: 'First',
    last: 'Latest',
    settledAt: 'Settled',
  },
  common: {
    cancel: 'Cancel',
    close: 'Close',
    processing: 'Processing…',
    pageIntro: 'Page description',
    costAbout: 'about {{amount}}',
  },
  channel: { wechat: 'WeChat' },
  severity: { error: 'Error', warning: 'Warning' },
  state: { ongoing: 'Ongoing', stopped: 'Stopped', resolved: 'Resolved', silenced: 'Silenced', archived: 'Archived' },
  detail: {
    back: 'Problems',
    sessionColumn: 'Session',
    recordColumn: 'Record',
    copy: 'Copy',
    copied: 'Copied',
    techModule: 'Module',
    techAction: 'Action',
    techFirst: 'First seen',
    techLast: 'Last seen',
    techEventId: 'Event ID',
    techTaskId: 'Task ID',
    techSessionId: 'Session ID',
    techPerGroup: 'Count per agent',
    techCauseChain: 'Cause chain',
    techRawError: 'Raw error',
    checkTime: 'Inspected at',
    checkVersion: 'Inspected version',
    checkCommit: 'commit',
    showRestGroups_one: 'Show {{n, number}} more agents',
    showRestGroups_other: 'Show {{n, number}} more agents',
    actions: 'Problem actions',
    loading: 'Loading problem details…',
    notFound: 'Problem not found or could not be loaded.',
    lastOccurrence: 'Latest occurrence',
    history: 'Occurrence history',
    stateLog: 'State history',
    allGroupsCounts: 'All affected agents and counts',
    waitingMessages: 'Waiting messages',
    waitingThreshold: 'Waiting after 2 minutes, escalates after 10 minutes',
    waitingArrival: 'Arrived',
    waitingSource: 'Source',
    waitingElapsed: 'Waited',
    waitingDuration_one: '{{seconds, number}} second',
    waitingDuration_other: '{{seconds, number}} seconds',
    waitingRepliedAt: 'Replied at',
    waitingUnrecorded: 'Not recorded',
    waitingNote: 'Only arrival time and source are shown. See the session page for message content.',
    time: 'Time',
    session: 'Session {{session}}',
    sameSession: 'Same session as above',
    sameDelivery: 'Same delivery as above',
    silenceExpires: 'Silence expires',
    firstRecorded: 'First recorded',
    host: 'Host',
    selectDuration: 'Select duration',
    viewRawEvidence: 'View raw evidence',
    count_one: '{{n, number}} occurrence',
    count_other: '{{n, number}} occurrences',
    groupLocal: 'This agent: {{group}}',
    historyCollapsed_one: '{{n, number}} occurrence, {{from}}–{{to}}',
    historyCollapsed_other: '{{n, number}} occurrences, {{from}}–{{to}}',
    deliveryTarget: '{{channel}} {{id}}',
  },
  facts: {
    first: 'First',
    last: 'Latest',
    global: 'Global',
    globalMulti: 'Occurrences: {{n, number}}; affected agents: {{m, number}}',
    currentAffected: 'Currently affected',
    next: 'Next step',
  },
  evidence: { raw: 'Raw error', doing: 'What was running' },
  action: {
    stopContainer: 'Stop container',
    rebuildContainers: 'Rebuild agent containers',
    silence: 'Silence',
    silenceDuration: 'Silence duration',
    silenceDays_one: '{{d, number}} day',
    silenceDays_other: '{{d, number}} days',
    retryNow: 'Retry now',
    cancelDelivery: 'Cancel delivery',
    execute: 'Run',
    confirm: 'Confirm {{action}}',
    running: 'Running…',
    cancelCurrentTask: 'Cancel this background run',
    receipt: '{{action}} completed; operation receipt recorded.',
    silencedReceipt_one: 'Silenced for {{d, number}} day; operation receipt recorded.',
    silencedReceipt_other: 'Silenced for {{d, number}} days; operation receipt recorded.',
  },
} as const;

export const problemHistoryEn = { history: { retryN: 'Retry {{n}}; next {{t}}' } } as const;

export const runtimeEn = {
  kind: {
    'container-exited': 'Container exited unexpectedly (exit code {{code}})',
    'delivery-retry': 'Message delivery failed; retrying',
    'tool-call-failed': '{{tool}} call failed',
  },
  time: {
    justNow: 'Just now',
    minutesAgo_one: '{{n, number}} minute ago',
    minutesAgo_other: '{{n, number}} minutes ago',
    hoursAgo_one: '{{n, number}} hour ago',
    hoursAgo_other: '{{n, number}} hours ago',
    daysAgo_one: '{{n, number}} day ago',
    daysAgo_other: '{{n, number}} days ago',
  },
} as const;

const operationsZhCN = {
  sessions: sessionsZhCN.sessions,
  operationDetails: {
    resourceMemory: '主进程内存',
    resourceCpu: 'CPU 负载（1 分钟）',
    resourceDatabase: '中央库',
    resourceData: '数据目录',
    taskScope: '任务范围筛选',
    clearSession: '清除会话筛选：{{name}}',
    session: '会话：{{name}}',
    clearGroup: '清除智能体筛选：{{name}}',
    group: '智能体：{{name}}',
    history: '历史与已完成',
    paused: '（暂停）',
    collapsed: '（折叠，不抢占当前视图）',
  },
  currentTool: {
    lessThanSecond: '<1 秒',
    seconds_other: '{{n, number}} 秒',
    minutes: '{{minutes, number}} 分 {{seconds, number}} 秒',
    minutesWhole: '{{minutes, number}} 分',
    hours: '{{hours, number}} 小时 {{minutes, number}} 分',
    hoursWhole: '{{hours, number}} 小时',
  },
  backToSource: { prefix: '返回', fallback: '问题 {{id}}' },
  reviewOutcome: {
    failed: '失败',
    partialApplied: '部分落地',
    applied: '已生效',
    partialPendingApproval: '部分待审批',
    pendingApproval: '待审批',
    noChange: '无变更',
    invalid: '结果无效',
  },
  tasks: {
    time: {
      secondsAgo_other: '{{n, number}} 秒前',
      minutesAgo_other: '{{n, number}} 分钟前',
      hoursAgo_other: '{{n, number}} 小时前',
      daysAgo_other: '{{n, number}} 天前',
    },
  },
} as const;
const operationsEn = {
  sessions: sessionsEn.sessions,
  operationDetails: {
    resourceMemory: 'Host memory',
    resourceCpu: 'CPU load (1m)',
    resourceDatabase: 'Central database',
    resourceData: 'Data directory',
    taskScope: 'Task scope filters',
    clearSession: 'Clear session filter: {{name}}',
    session: 'Session: {{name}}',
    clearGroup: 'Clear agent filter: {{name}}',
    group: 'Agent: {{name}}',
    history: 'History and completed',
    paused: ' (paused)',
    collapsed: ' (collapsed to keep the current view clear)',
  },
  currentTool: {
    lessThanSecond: '<1 second',
    seconds_one: '{{n, number}} second',
    seconds_other: '{{n, number}} seconds',
    minutes: '{{minutes, number}}m {{seconds, number}}s',
    minutesWhole: '{{minutes, number}}m',
    hours: '{{hours, number}}h {{minutes, number}}m',
    hoursWhole: '{{hours, number}}h',
  },
  backToSource: { prefix: 'Back to', fallback: 'incident {{id}}' },
  reviewOutcome: {
    failed: 'Failed',
    partialApplied: 'Partially applied',
    applied: 'In effect',
    partialPendingApproval: 'Partially pending approval',
    pendingApproval: 'Pending approval',
    noChange: 'No change',
    invalid: 'Invalid outcome',
  },
  tasks: {
    time: {
      secondsAgo_one: '{{n, number}} second ago',
      secondsAgo_other: '{{n, number}} seconds ago',
      minutesAgo_one: '{{n, number}} minute ago',
      minutesAgo_other: '{{n, number}} minutes ago',
      hoursAgo_one: '{{n, number}} hour ago',
      hoursAgo_other: '{{n, number}} hours ago',
      daysAgo_one: '{{n, number}} day ago',
      daysAgo_other: '{{n, number}} days ago',
    },
  },
} as const;

export const problemsZhHK = {
  problems: {
    title: '問題',
    recentWindow: '最近 30 天',
    settledWhen: '{{when}}平息',
    lastWhen: '最近 {{when}}',
    showRest_other: '顯示其餘 {{n, number}} 條',
    filterAll: '全部',
    empty: '這段時間沒有問題記錄。',
    groupSummary: '{{group}} 等 {{n, number}} 個智能體',
    filterTask: '任務 {{name}}',
    filterSession: '會話 {{name}}',
    filterGroup: '智能體 {{name}}',
    banner: { window: '只統計最近 {{n, number}} 條事件，更早的未計入。' },
    section: { ongoing: '正在發生', stopped: '最近停止（24 小時內）', archive: '歷史檔案' },
    loading: '正在讀取問題…',
    loadingArchive: '正在讀取歷史檔案…',
    error: '問題讀取失敗：{{error}}',
  },
  col: {
    state: '狀態',
    problem: '問題',
    groups: '受影響智能體',
    groupsPast: '曾受影響',
    count: '次數',
    first: '首次',
    last: '最近',
    settledAt: '平息於',
  },
  common: { cancel: '取消', close: '關閉', processing: '處理中…', pageIntro: '頁面說明', costAbout: '約 {{amount}}' },
  channel: { wechat: '微信' },
  severity: { error: '錯誤', warning: '注意' },
  state: { ongoing: '正在發生', stopped: '已停止', resolved: '已解決', silenced: '已靜默', archived: '已封存' },
  detail: {
    back: '問題',
    sessionColumn: '工作階段',
    recordColumn: '記錄',
    copy: '複製',
    copied: '已複製',
    techModule: '所屬模組',
    techAction: '執行動作',
    techFirst: '首次出現',
    techLast: '最近出現',
    techEventId: '事件編號',
    techTaskId: '任務編號',
    techSessionId: '工作階段編號',
    techPerGroup: '各智能體次數',
    techCauseChain: '原因鏈',
    techRawError: '原始錯誤',
    checkTime: '核查時間',
    checkVersion: '核查版本',
    checkCommit: '程式碼提交',
    showRestGroups_other: '顯示其餘 {{n, number}} 個智能體',
    actions: '問題操作',
    loading: '正在讀取問題詳情…',
    notFound: '找不到此問題或讀取失敗。',
    lastOccurrence: '最近一次記錄',
    history: '發生歷史',
    stateLog: '狀態記錄',
    allGroupsCounts: '所有受影響智能體及次數',
    waitingMessages: '等候中的訊息',
    waitingThreshold: '超過 2 分鐘算等候，10 分鐘後升級',
    waitingArrival: '到達',
    waitingSource: '來源',
    waitingElapsed: '已等候',
    waitingDuration_other: '{{seconds, number}} 秒',
    waitingRepliedAt: '回覆於',
    waitingUnrecorded: '未記錄',
    waitingNote: '只列出到達時間與來源；訊息原文請在會話頁查看。',
    time: '時間',
    session: '會話 {{session}}',
    sameSession: '同上會話',
    sameDelivery: '同上投遞',
    silenceExpires: '靜默到期',
    firstRecorded: '首次記錄',
    host: '主機',
    selectDuration: '選擇時長',
    viewRawEvidence: '查看原始證據',
    count_other: '{{n, number}} 次',
    groupLocal: '本智能體 {{group}}',
    historyCollapsed_other: '共 {{n, number}} 次，{{from}}–{{to}}',
    deliveryTarget: '{{channel}} {{id}}',
  },
  facts: {
    first: '首次',
    last: '最近',
    global: '全域',
    globalMulti: '{{n, number}} 次，涉及 {{m, number}} 個智能體',
    currentAffected: '目前受影響智能體',
    next: '下一步',
  },
  evidence: { raw: '錯誤原文', doing: '當時正在執行' },
  action: {
    stopContainer: '停止容器',
    rebuildContainers: '重建智能體容器',
    silence: '靜默',
    silenceDuration: '靜默時長',
    silenceDays_other: '{{d, number}} 天',
    retryNow: '立即重試',
    cancelDelivery: '取消投遞',
    execute: '執行',
    confirm: '確認{{action}}',
    running: '執行中…',
    cancelCurrentTask: '取消這次後台執行',
    receipt: '{{action}}已完成，操作回執已記錄。',
    silencedReceipt_other: '已靜默 {{d, number}} 天，操作回執已記錄。',
  },
} as const;
export const problemsJa = {
  problems: {
    title: '問題',
    recentWindow: '過去30日間',
    settledWhen: '{{when}}に収束',
    lastWhen: '最終 {{when}}',
    showRest_other: '残り{{n, number}}件を表示',
    filterAll: 'すべて',
    empty: 'この期間の問題はありません。',
    groupSummary: '{{group}}ほか計{{n, number}}エージェント',
    filterTask: 'タスク{{name}}',
    filterSession: 'セッション{{name}}',
    filterGroup: 'エージェント{{name}}',
    banner: { window: '直近{{n, number}}件のイベントのみ集計しています。それ以前は含まれません。' },
    section: { ongoing: '発生中', stopped: '最近停止（24時間以内）', archive: 'アーカイブ' },
    loading: '問題を読み込み中…',
    loadingArchive: 'アーカイブを読み込み中…',
    error: '問題を読み込めませんでした：{{error}}',
  },
  col: {
    state: '状態',
    problem: '問題',
    groups: '影響を受けるエージェント',
    groupsPast: '以前影響を受けたエージェント',
    count: '回数',
    first: '初回',
    last: '直近',
    settledAt: '収束日時',
  },
  common: {
    cancel: 'キャンセル',
    close: '閉じる',
    processing: '処理中…',
    pageIntro: 'ページの説明',
    costAbout: '約{{amount}}',
  },
  channel: { wechat: 'WeChat' },
  severity: { error: 'エラー', warning: '注意' },
  state: {
    ongoing: '発生中',
    stopped: '停止済み',
    resolved: '解決済み',
    silenced: '通知抑制中',
    archived: 'アーカイブ済み',
  },
  detail: {
    back: '問題',
    sessionColumn: 'セッション',
    recordColumn: '記録',
    copy: 'コピー',
    copied: 'コピーしました',
    techModule: '担当モジュール',
    techAction: '実行した動作',
    techFirst: '初回',
    techLast: '最終',
    techEventId: 'イベントID',
    techTaskId: 'タスクID',
    techSessionId: 'セッションID',
    techPerGroup: 'エージェント別の回数',
    techCauseChain: '原因の連鎖',
    techRawError: '元のエラー',
    checkTime: '確認日時',
    checkVersion: '確認したバージョン',
    checkCommit: 'コミット',
    showRestGroups_other: '残り{{n, number}}エージェントを表示',
    actions: '問題への操作',
    loading: '問題の詳細を読み込み中…',
    notFound: '問題が見つからないか、読み込めませんでした。',
    lastOccurrence: '直近の記録',
    history: '発生履歴',
    stateLog: '状態履歴',
    allGroupsCounts: '影響を受ける全エージェントと回数',
    waitingMessages: '待機中のメッセージ',
    waitingThreshold: '2分を超えると待機中、10分で警告レベルを引き上げ',
    waitingArrival: '到着日時',
    waitingSource: '送信元',
    waitingElapsed: '待機時間',
    waitingDuration_other: '{{seconds, number}}秒',
    waitingRepliedAt: '返信日時',
    waitingUnrecorded: '未記録',
    waitingNote: '到着日時と送信元のみ表示します。メッセージ本文はセッションページで確認してください。',
    time: '日時',
    session: 'セッション{{session}}',
    sameSession: '上と同じセッション',
    sameDelivery: '上と同じ配信',
    silenceExpires: '通知抑制の期限',
    firstRecorded: '初回記録',
    host: 'ホスト',
    selectDuration: '期間を選択',
    viewRawEvidence: '元の証拠を表示',
    count_other: '{{n, number}}回',
    groupLocal: 'このエージェント：{{group}}',
    historyCollapsed_other: '計{{n, number}}回、{{from}}–{{to}}',
    deliveryTarget: '{{channel}} {{id}}',
  },
  facts: {
    first: '初回',
    last: '直近',
    global: '全体',
    globalMulti: '{{n, number}}回、{{m, number}}エージェント',
    currentAffected: '現在影響を受けるエージェント',
    next: '次の対応',
  },
  evidence: { raw: 'エラー原文', doing: '実行していた処理' },
  action: {
    stopContainer: 'コンテナを停止',
    rebuildContainers: 'エージェントのコンテナを再作成',
    silence: '通知を抑制',
    silenceDuration: '通知抑制の期間',
    silenceDays_other: '{{d, number}}日間',
    retryNow: '今すぐ再試行',
    cancelDelivery: '配信をキャンセル',
    execute: '実行',
    confirm: '「{{action}}」の確認',
    running: '実行中…',
    cancelCurrentTask: '今回のバックグラウンド実行をキャンセル',
    receipt: '「{{action}}」が完了し、操作記録を保存しました。',
    silencedReceipt_other: '{{d, number}}日間の通知抑制を設定し、操作記録を保存しました。',
  },
} as const;
export const problemHistoryZhHK = { history: { retryN: '第 {{n}} 次重試；下次 {{t}}' } } as const;
export const problemHistoryJa = { history: { retryN: '{{n}}回目の再試行、次回{{t}}' } } as const;
export const runtimeZhHK = {
  kind: {
    'container-exited': '容器異常退出（退出碼 {{code}}）',
    'delivery-retry': '訊息投遞失敗，正在重試',
    'tool-call-failed': '{{tool}} 呼叫失敗',
  },
  time: {
    justNow: '剛剛',
    minutesAgo_other: '{{n, number}} 分鐘前',
    hoursAgo_other: '{{n, number}} 小時前',
    daysAgo_other: '{{n, number}} 天前',
  },
} as const;
export const runtimeJa = {
  kind: {
    'container-exited': 'コンテナが異常終了（終了コード{{code}}）',
    'delivery-retry': 'メッセージの配信に失敗、再試行中',
    'tool-call-failed': '{{tool}}の呼び出しに失敗',
  },
  time: {
    justNow: 'たった今',
    minutesAgo_other: '{{n, number}}分前',
    hoursAgo_other: '{{n, number}}時間前',
    daysAgo_other: '{{n, number}}日前',
  },
} as const;
export const commonControlsZhHK = {
  operationDetails: {
    resourceMemory: '主程序記憶體',
    resourceCpu: 'CPU 負載（1 分鐘）',
    resourceDatabase: '中央資料庫',
    resourceData: '資料目錄',
    taskScope: '任務範圍篩選',
    clearSession: '清除會話篩選：{{name}}',
    session: '會話：{{name}}',
    clearGroup: '清除智能體篩選：{{name}}',
    group: '智能體：{{name}}',
    history: '歷史與已完成',
    paused: '（已暫停）',
    collapsed: '（已摺疊，保留目前檢視）',
  },
  currentTool: {
    lessThanSecond: '<1 秒',
    seconds_other: '{{n, number}} 秒',
    minutes: '{{minutes, number}} 分 {{seconds, number}} 秒',
    minutesWhole: '{{minutes, number}} 分',
    hours: '{{hours, number}} 小時 {{minutes, number}} 分',
    hoursWhole: '{{hours, number}} 小時',
  },
  backToSource: { prefix: '返回', fallback: '問題 {{id}}' },
  reviewOutcome: {
    failed: '失敗',
    partialApplied: '部分已套用',
    applied: '已生效',
    partialPendingApproval: '部分待批核',
    pendingApproval: '待批核',
    noChange: '無變更',
    invalid: '結果無效',
  },
  tasks: {
    time: {
      secondsAgo_other: '{{n, number}} 秒前',
      minutesAgo_other: '{{n, number}} 分鐘前',
      hoursAgo_other: '{{n, number}} 小時前',
      daysAgo_other: '{{n, number}} 天前',
    },
  },
} as const;
export const commonControlsJa = {
  operationDetails: {
    resourceMemory: 'ホストプロセスのメモリ',
    resourceCpu: 'CPU負荷（1分）',
    resourceDatabase: '中央データベース',
    resourceData: 'データディレクトリ',
    taskScope: 'タスクの絞り込み',
    clearSession: 'セッションの絞り込みを解除：{{name}}',
    session: 'セッション：{{name}}',
    clearGroup: 'エージェントの絞り込みを解除：{{name}}',
    group: 'エージェント：{{name}}',
    history: '履歴と完了済み',
    paused: '（一時停止中）',
    collapsed: '（折りたたんで現在の表示を維持）',
  },
  currentTool: {
    lessThanSecond: '1秒未満',
    seconds_other: '{{n, number}}秒',
    minutes: '{{minutes, number}}分{{seconds, number}}秒',
    minutesWhole: '{{minutes, number}}分',
    hours: '{{hours, number}}時間{{minutes, number}}分',
    hoursWhole: '{{hours, number}}時間',
  },
  backToSource: { prefix: '戻る', fallback: '問題{{id}}' },
  reviewOutcome: {
    failed: '失敗',
    partialApplied: '一部適用済み',
    applied: '適用済み',
    partialPendingApproval: '一部承認待ち',
    pendingApproval: '承認待ち',
    noChange: '変更なし',
    invalid: '無効な結果',
  },
  tasks: {
    time: {
      secondsAgo_other: '{{n, number}}秒前',
      minutesAgo_other: '{{n, number}}分前',
      hoursAgo_other: '{{n, number}}時間前',
      daysAgo_other: '{{n, number}}日前',
    },
  },
} as const;

export const commonControlsResources = {
  'zh-CN': {
    translation: {
      ...problemsZhCN,
      ...problemHistoryZhCN,
      ...runtimeZhCN,
      operationDetails: operationsZhCN.operationDetails,
      currentTool: operationsZhCN.currentTool,
      backToSource: operationsZhCN.backToSource,
      reviewOutcome: operationsZhCN.reviewOutcome,
      tasks: operationsZhCN.tasks,
    },
  },
  en: {
    translation: {
      ...problemsEn,
      ...problemHistoryEn,
      ...runtimeEn,
      operationDetails: operationsEn.operationDetails,
      currentTool: operationsEn.currentTool,
      backToSource: operationsEn.backToSource,
      reviewOutcome: operationsEn.reviewOutcome,
      tasks: operationsEn.tasks,
    },
  },
  'zh-HK': { translation: { ...problemsZhHK, ...problemHistoryZhHK, ...runtimeZhHK, ...commonControlsZhHK } },
  ja: { translation: { ...problemsJa, ...problemHistoryJa, ...runtimeJa, ...commonControlsJa } },
} as const;

export const zhCN = {
  ...serverLoginZhCN,
  ...handbookZhCN,
  ...chronicleTimelineCopyZhCN,
  ...memoryAuditsCopyZhCN,
  ...memorySettingsCopyZhCN,
  ...wordCopyZhCN,
  ...wikiCopyZhCN,
  ...reviewRunsCopyZhCN,
  ...agentsCopyZhCN,
  ...toolsCopyZhCN,
  ...chronicleAuditorCopyZhCN,
  ...chronicleChecksHomeCopyZhCN,
  ...chronicleChecksCopyZhCN,
  ...chronicleFragmentsCopyZhCN,
  ...chroniclePagesCopyZhCN,
  ...chronicleStatementsCopyZhCN,
  ...chronicleDraftsCopyZhCN,
  ...groupCopyZhCN,
  ...developmentCopyZhCN,
  ...developmentReportZhCN,
  ...passkeysCopyZhCN,
  ...accessRequestsZhCN,
  ...coursesCopyZhCN,
  ...widgetDetailCopyZhCN,
  ...weatherPanelCopyZhCN,
  ...weatherPushCopyZhCN,
  ...voiceReplyCopyZhCN,
  ...productErrorZhCN,
  ...eventDetailZhCN,
  ...semanticCopyZhCN,
  ...sessionReadingZhCN,
  ...sessionTurnsZhCN,
  ...shellZhCN,
  ...problemsZhCN,
  ...problemHistoryZhCN,
  ...runtimeZhCN,
  ...problemCopyZhCN,
  ...inspectionZhCN,
  ...problemOperationsZhCN,
  ...operationsZhCN,
  ...overviewUsageZhCN,
  ...runtimeCopyZhCN,
  ...runtimeKindZhCN,
} as const;
export const en = {
  ...serverLoginEn,
  ...handbookEn,
  ...chronicleTimelineCopyEn,
  ...memoryAuditsCopyEn,
  ...memorySettingsCopyEn,
  ...wordCopyEn,
  ...wikiCopyEn,
  ...reviewRunsCopyEn,
  ...agentsCopyEn,
  ...toolsCopyEn,
  ...chronicleAuditorCopyEn,
  ...chronicleChecksHomeCopyEn,
  ...chronicleChecksCopyEn,
  ...chronicleFragmentsCopyEn,
  ...chroniclePagesCopyEn,
  ...chronicleStatementsCopyEn,
  ...chronicleDraftsCopyEn,
  ...groupCopyEn,
  ...developmentCopyEn,
  ...developmentReportEn,
  ...passkeysCopyEn,
  ...accessRequestsEn,
  ...coursesCopyEn,
  ...widgetDetailCopyEn,
  ...weatherPanelCopyEn,
  ...weatherPushCopyEn,
  ...voiceReplyCopyEn,
  ...productErrorEn,
  ...eventDetailEn,
  ...semanticCopyEn,
  ...sessionReadingEn,
  ...sessionTurnsEn,
  ...shellEn,
  ...problemsEn,
  ...problemHistoryEn,
  ...runtimeEn,
  ...problemCopyEn,
  ...inspectionEn,
  ...problemOperationsEn,
  ...operationsEn,
  ...overviewUsageEn,
  ...runtimeCopyEn,
  ...runtimeKindEn,
} as const;

type TranslationTree = { readonly [segment: string]: string | TranslationTree };
type FourLocaleFragment = Record<'zh-HK' | 'ja', { translation: object }>;

const fourLocaleFragments: readonly FourLocaleFragment[] = [
  coursesResources,
  handbookResources,
  productErrorResources,
  weatherMapResources,
  shellResources,
  passkeysResources,
  accessRequestsResources,
  serverLoginResources,
  runtimeResources,
  groupCopyResources,
  semanticCopyResources,
  eventDetailResources,
  problemCopyResources,
  inspectionResources,
  chronicleChecksCopyResources,
  chronicleAuditorCopyResources,
  chronicleChecksHomeCopyResources,
  memoryAuditsCopyResources,
  memoryCopyResources,
  commonControlsResources,
  problemOperationsResources,
  developmentReportResources,
  developmentCopyResources,
  sessionsResources,
  sessionReadingResources,
  sessionTurnsResources,
  overviewUsageResources,
  chronicleStatementsCopyResources,
  chronicleDraftsCopyResources,
  chroniclePagesCopyResources,
  chronicleTimelineCopyResources,
  chronicleFragmentsCopyResources,
  toolsCopyResources,
  wordCopyResources,
  wikiCopyResources,
  reviewRunsCopyResources,
  agentsCopyResources,
  widgetDetailCopyResources,
  weatherPanelCopyResources,
  weatherPushCopyResources,
  voiceReplyCopyResources,
];

function mergeTranslationTrees(trees: readonly object[]): TranslationTree {
  const merged: Record<string, string | TranslationTree> = {};
  for (const tree of trees) {
    for (const [segment, value] of Object.entries(tree)) {
      const current = merged[segment];
      merged[segment] =
        value && typeof value === 'object' && current && typeof current === 'object'
          ? mergeTranslationTrees([current, value])
          : value && typeof value === 'object'
            ? mergeTranslationTrees([value])
            : (value as string);
    }
  }
  return merged;
}

function assembledTranslation(locale: 'zh-HK' | 'ja'): TranslationTree {
  return mergeTranslationTrees(fourLocaleFragments.map((fragment) => fragment[locale].translation));
}

export const translationResources = {
  'zh-CN': { translation: { ...zhCN, ...weatherMapResources['zh-CN'].translation } },
  en: { translation: { ...en, ...weatherMapResources.en.translation } },
  'zh-HK': { translation: assembledTranslation('zh-HK') },
  ja: { translation: assembledTranslation('ja') },
} as const satisfies Record<SupportedLocale, { translation: object }>;

type NumericParameter<Key extends MessageKey> = {
  [Name in keyof MessageParameters[Key]]: MessageParameters[Key][Name] extends number ? Name : never;
}[keyof MessageParameters[Key]];

export const pluralMessageParameters = {
  ...coursesPluralParameters,
  ...handbookPluralParameters,
  ...accessRequestsPluralParameters,

  ...developmentCopyPluralParameters,
  ...overviewUsagePluralParameters,
  ...chronicleFragmentsCopyPluralParameters,
  ...chronicleStatementsCopyPluralParameters,
  ...chroniclePagesCopyPluralParameters,
  ...chronicleTimelineCopyPluralParameters,
  ...memoryAuditsCopyPluralParameters,
  ...memorySettingsCopyPluralParameters,
  ...wordCopyPluralParameters,
  ...wikiCopyPluralParameters,
  ...reviewRunsCopyPluralParameters,
  ...agentsCopyPluralParameters,
  ...toolsCopyPluralParameters,
  ...eventDetailPluralParameters,
  ...semanticCopyPluralParameters,
  ...sessionReadingPluralParameters,
  ...sessionTurnsPluralParameters,
  ...runtimeCopyPluralParameters,
  ...chronicleAuditorPluralParameters,
  'memoryLibrary.more': 'n',
  'currentTool.seconds': 'n',

  ...sessionsPluralParameters,

  ...shellPluralParameters,
  'time.minutesAgo': 'n',
  'time.hoursAgo': 'n',
  'time.daysAgo': 'n',
  'detail.count': 'n',
  'problems.showRest': 'n',
  'detail.showRestGroups': 'n',
  'detail.historyCollapsed': 'n',
  'detail.waitingDuration': 'seconds',
  'action.silenceDays': 'd',
  'action.silencedReceipt': 'd',
  'tasks.time.secondsAgo': 'n',
  'tasks.time.minutesAgo': 'n',
  'tasks.time.hoursAgo': 'n',
  'tasks.time.daysAgo': 'n',
  ...groupCopyPluralParameters,
  ...problemCopyPluralParameters,
} as const satisfies { [Key in MessageKey]?: NumericParameter<Key> };
export const pluralMessageKeys = Object.keys(pluralMessageParameters);

export function pluralParameter(key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(pluralMessageParameters, key)
    ? pluralMessageParameters[key as keyof typeof pluralMessageParameters]
    : undefined;
}

export const commonControlsPluralParameters = {
  'currentTool.seconds': 'n',
  'time.minutesAgo': 'n',
  'time.hoursAgo': 'n',
  'time.daysAgo': 'n',
  'detail.count': 'n',
  'problems.showRest': 'n',
  'detail.showRestGroups': 'n',
  'detail.historyCollapsed': 'n',
  'detail.waitingDuration': 'seconds',
  'action.silenceDays': 'd',
  'action.silencedReceipt': 'd',
  'tasks.time.secondsAgo': 'n',
  'tasks.time.minutesAgo': 'n',
  'tasks.time.hoursAgo': 'n',
  'tasks.time.daysAgo': 'n',
} as const;
