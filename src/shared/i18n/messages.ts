import { inspectionDefinitions } from './inspection-copy.js';
import { weatherMapDefinitions } from './weather-map-copy.js';

import { handbookDefinitions } from './handbook-copy.js';

import { toolsCopyDefinitions } from './tools-copy.js';
import { sessionsDefinitions } from './sessions-copy.js';
import { overviewUsageDefinitions } from './overview-usage-copy.js';
import { shellDefinitions } from './shell-copy.js';
import { productErrorDefinitions } from './product-error-copy.js';
import { runtimeCopyDefinitions, runtimeKindDefinitions } from './runtime-copy.js';
import { serverLoginDefinitions } from './server-login-copy.js';
import { problemCopyDefinitions } from './problem-copy.js';
import { problemOperationDefinitions } from './problem-operations.js';
import { sessionReadingDefinitions } from './session-reading.js';
import { sessionTurnsDefinitions } from './session-turns-copy.js';
import { semanticCopyDefinitions } from './semantic-copy.js';
import { eventDetailDefinitions } from './event-detail-copy.js';
import { groupCopyDefinitions } from './group-copy.js';
import { chronicleFragmentsCopyDefinitions } from './chronicle-fragments-copy.js';
import { chronicleTimelineCopyDefinitions } from './chronicle-timeline-copy.js';
import { memoryAuditsCopyDefinitions } from './memory-audits-copy.js';
import { memoryCopyDefinitions } from './memory-settings-copy.js';
import { wordCopyDefinitions } from './word-copy.js';
import { wikiCopyDefinitions } from './wiki-copy.js';
import { reviewRunsCopyDefinitions } from './review-runs-copy.js';
import { agentsCopyDefinitions } from './agents-copy.js';
import { chronicleAuditorCopyDefinitions } from './chronicle-auditor-copy.js';
import { chronicleChecksHomeCopyDefinitions } from './chronicle-checks-home-copy.js';
import { chronicleChecksCopyDefinitions } from './chronicle-checks-copy.js';
import { chroniclePagesCopyDefinitions } from './chronicle-pages-copy.js';
import { chronicleDraftsCopyDefinitions } from './chronicle-drafts-copy.js';
import { chronicleStatementsCopyDefinitions } from './chronicle-statements-copy.js';
import { developmentCopyDefinitions } from './development-copy.js';
import { developmentReportDefinitions } from './development-report-copy.js';
import { passkeysCopyDefinitions } from './passkeys-copy.js';
import { accessRequestsDefinitions } from './access-requests-copy.js';
import { coursesCopyDefinitions } from './courses-copy.js';
import { widgetDetailCopyDefinitions } from './widget-detail-copy.js';
import { weatherPanelCopyDefinitions } from './weather-panel-copy.js';
import { weatherPushCopyDefinitions } from './weather-push-copy.js';
import { voiceReplyCopyDefinitions } from './voice-reply-copy.js';

const operationsDefinitions = {
  ...sessionsDefinitions,
  ...overviewUsageDefinitions,
} as const;

export const commonControlsDefinitions = {
  'operationDetails.resourceMemory': {},
  'operationDetails.resourceCpu': {},
  'operationDetails.resourceDatabase': {},
  'operationDetails.resourceData': {},
  'operationDetails.taskScope': {},
  'operationDetails.clearSession': { name: 'string' },
  'operationDetails.session': { name: 'string' },
  'operationDetails.clearGroup': { name: 'string' },
  'operationDetails.group': { name: 'string' },
  'operationDetails.history': {},
  'operationDetails.paused': {},
  'operationDetails.collapsed': {},
  'currentTool.lessThanSecond': {},
  'currentTool.seconds': { n: 'number' },
  'currentTool.minutes': { minutes: 'number', seconds: 'number' },
  'currentTool.minutesWhole': { minutes: 'number' },
  'currentTool.hours': { hours: 'number', minutes: 'number' },
  'currentTool.hoursWhole': { hours: 'number' },
  'backToSource.prefix': {},
  'backToSource.fallback': { id: 'string' },
  'reviewOutcome.failed': {},
  'reviewOutcome.partialApplied': {},
  'reviewOutcome.applied': {},
  'reviewOutcome.partialPendingApproval': {},
  'reviewOutcome.pendingApproval': {},
  'reviewOutcome.noChange': {},
  'reviewOutcome.invalid': {},
  'tasks.time.secondsAgo': { n: 'number' },
  'tasks.time.minutesAgo': { n: 'number' },
  'tasks.time.hoursAgo': { n: 'number' },
  'tasks.time.daysAgo': { n: 'number' },
  'problems.title': {},
  'problems.recentWindow': {},
  'problems.settledWhen': { when: 'string' },
  'problems.lastWhen': { when: 'string' },
  'problems.showRest': { n: 'number' },
  'problems.filterAll': {},
  'problems.empty': {},
  'problems.groupSummary': { group: 'string', n: 'number' },
  'problems.filterTask': { name: 'string' },
  'problems.filterSession': { name: 'string' },
  'problems.filterGroup': { name: 'string' },
  'common.cancel': {},
  'common.close': {},
  'common.costAbout': { amount: 'string' },
  'common.processing': {},
  'common.pageIntro': {},
  'channel.wechat': {},
  'problems.banner.window': { n: 'number' },
  'kind.container-exited': { code: 'number' },
  'kind.delivery-retry': {},
  'kind.tool-call-failed': { tool: 'string' },
  'time.minutesAgo': { n: 'number' },
  'time.justNow': {},
  'time.hoursAgo': { n: 'number' },
  'time.daysAgo': { n: 'number' },
  'problems.section.ongoing': {},
  'problems.section.stopped': {},
  'problems.section.archive': {},
  'problems.loading': {},
  'problems.loadingArchive': {},
  'problems.error': { error: 'string' },
  'col.state': {},
  'col.problem': {},
  'col.groups': {},
  'col.groupsPast': {},
  'col.count': {},
  'col.first': {},
  'col.last': {},
  'col.settledAt': {},
  'severity.error': {},
  'severity.warning': {},
  'state.ongoing': {},
  'state.stopped': {},
  'state.resolved': {},
  'state.silenced': {},
  'state.archived': {},
  'detail.back': {},
  'detail.sessionColumn': {},
  'detail.recordColumn': {},
  'detail.copy': {},
  'detail.copied': {},
  'detail.techModule': {},
  'detail.techAction': {},
  'detail.techFirst': {},
  'detail.techLast': {},
  'detail.techEventId': {},
  'detail.techTaskId': {},
  'detail.techSessionId': {},
  'detail.techPerGroup': {},
  'detail.techCauseChain': {},
  'detail.techRawError': {},
  'detail.checkTime': {},
  'detail.checkVersion': {},
  'detail.checkCommit': {},
  'detail.showRestGroups': { n: 'number' },
  'detail.actions': {},
  'detail.loading': {},
  'detail.notFound': {},
  'facts.first': {},
  'facts.last': {},
  'facts.global': {},
  'facts.globalMulti': { n: 'number', m: 'number' },
  'facts.currentAffected': {},
  'facts.next': {},
  'detail.lastOccurrence': {},
  'detail.history': {},
  'detail.stateLog': {},
  'detail.allGroupsCounts': {},
  'detail.waitingMessages': {},
  'detail.waitingThreshold': {},
  'detail.waitingArrival': {},
  'detail.waitingSource': {},
  'detail.waitingElapsed': {},
  'detail.waitingDuration': { seconds: 'number' },
  'detail.waitingRepliedAt': {},
  'detail.waitingUnrecorded': {},
  'detail.waitingNote': {},
  'detail.time': {},
  'detail.session': { session: 'string' },
  'detail.sameSession': {},
  'detail.sameDelivery': {},
  'detail.silenceExpires': {},
  'detail.firstRecorded': {},
  'detail.host': {},
  'detail.selectDuration': {},
  'detail.viewRawEvidence': {},
  'detail.count': { n: 'number' },
  'detail.groupLocal': { group: 'string' },
  'detail.historyCollapsed': { n: 'number', from: 'string', to: 'string' },
  'detail.deliveryTarget': { channel: 'string', id: 'string' },
  'history.retryN': { n: 'number', t: 'string' },
  'evidence.raw': {},
  'evidence.doing': {},
  'action.stopContainer': {},
  'action.rebuildContainers': {},
  'action.silence': {},
  'action.silenceDuration': {},
  'action.silenceDays': { d: 'number' },
  'action.retryNow': {},
  'action.cancelDelivery': {},
  'action.execute': {},
  'action.confirm': { action: 'string' },
  'action.running': {},
  'action.cancelCurrentTask': {},
  'action.receipt': { action: 'string' },
  'action.silencedReceipt': { d: 'number' },
} as const;

export const supportedLocales = ['zh-CN', 'en', 'zh-HK', 'ja'] as const;
export type SupportedLocale = (typeof supportedLocales)[number];
export const defaultLocale: SupportedLocale = 'zh-CN';

export function isSupportedLocale(value: string | null | undefined): value is SupportedLocale {
  return (supportedLocales as readonly (string | null | undefined)[]).includes(value);
}

export const messageDefinitions = {
  ...weatherMapDefinitions,
  ...commonControlsDefinitions,
  ...productErrorDefinitions,
  ...serverLoginDefinitions,
  ...handbookDefinitions,
  ...chronicleTimelineCopyDefinitions,
  ...memoryAuditsCopyDefinitions,
  ...memoryCopyDefinitions,
  ...wordCopyDefinitions,
  ...wikiCopyDefinitions,
  ...reviewRunsCopyDefinitions,
  ...agentsCopyDefinitions,
  ...toolsCopyDefinitions,
  ...chronicleAuditorCopyDefinitions,
  ...chronicleChecksHomeCopyDefinitions,
  ...chronicleChecksCopyDefinitions,
  ...chronicleFragmentsCopyDefinitions,
  ...chroniclePagesCopyDefinitions,
  ...chronicleStatementsCopyDefinitions,
  ...chronicleDraftsCopyDefinitions,
  ...eventDetailDefinitions,
  ...semanticCopyDefinitions,
  ...sessionReadingDefinitions,
  ...sessionTurnsDefinitions,
  ...shellDefinitions,
  ...operationsDefinitions,
  ...runtimeCopyDefinitions,
  ...runtimeKindDefinitions,
  ...problemCopyDefinitions,
  ...inspectionDefinitions,
  ...problemOperationDefinitions,
  ...groupCopyDefinitions,
  ...developmentCopyDefinitions,
  ...developmentReportDefinitions,
  ...passkeysCopyDefinitions,
  ...accessRequestsDefinitions,
  ...coursesCopyDefinitions,
  ...widgetDetailCopyDefinitions,
  ...weatherPanelCopyDefinitions,
  ...weatherPushCopyDefinitions,
  ...voiceReplyCopyDefinitions,
} as const;

export type MessageKey = keyof typeof messageDefinitions;
type ParameterValue<Type> = Type extends 'number' ? number : Type extends 'string' ? string : never;
type ParametersFor<Key extends MessageKey> = keyof (typeof messageDefinitions)[Key] extends never
  ? Record<string, never>
  : { [Name in keyof (typeof messageDefinitions)[Key]]: ParameterValue<(typeof messageDefinitions)[Key][Name]> };
export type MessageParameters = { [Key in MessageKey]: ParametersFor<Key> };
export const messageKeys = Object.keys(messageDefinitions) as MessageKey[];

export function isParameterlessMessageKey(key: string): key is MessageKey {
  return Object.hasOwn(messageDefinitions, key) && Object.keys(messageDefinitions[key as MessageKey]).length === 0;
}

export type MessageRef<Key extends MessageKey = MessageKey> = Key extends MessageKey
  ? { readonly key: Key; readonly params: Readonly<MessageParameters[Key]> }
  : never;

export function message<Key extends MessageKey>(key: Key, params: MessageParameters[Key]): MessageRef<Key> {
  return { key, params } as MessageRef<Key>;
}

export interface LegacyMessage {
  readonly key: string;
  readonly fallback: string;
  readonly params: Readonly<Record<string, string | number>>;
}

export type DisplayMessage = MessageRef | { readonly raw: string };

export function rawMessage(raw: string): DisplayMessage {
  return { raw };
}

export function legacyMessage(
  key: string,
  fallback: string,
  params: Record<string, string | number> = {},
): LegacyMessage {
  return { key, fallback, params };
}

export function parseMessageRef(value: unknown): MessageRef | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const ref = value as Record<string, unknown>;
  if (Object.keys(ref).length !== 2 || typeof ref.key !== 'string' || !Object.hasOwn(messageDefinitions, ref.key))
    return null;
  if (!ref.params || typeof ref.params !== 'object' || Array.isArray(ref.params)) return null;
  const params = ref.params as Record<string, unknown>;
  const definition = messageDefinitions[ref.key as MessageKey];
  if (Object.keys(params).length !== Object.keys(definition).length) return null;
  for (const [name, kind] of Object.entries(definition)) {
    if (typeof params[name] !== kind || (kind === 'number' && !Number.isFinite(params[name]))) return null;
  }
  return { key: ref.key, params: { ...params } } as MessageRef;
}
