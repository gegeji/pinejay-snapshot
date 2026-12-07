import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';

let installedCapabilities: HostExtensionCapabilities = createHostCapabilities();

export function installHostCapabilities(capabilities: HostExtensionCapabilities): void {
  installedCapabilities = capabilities;
}

export const delegatedCapabilities: HostExtensionCapabilities = Object.freeze({
  board: Object.freeze({
    markDirty: (...args: Parameters<HostExtensionCapabilities['board']['markDirty']>) =>
      installedCapabilities.board.markDirty(...args),
  }),
  containers: Object.freeze({
    buildGroupImage: (...args: Parameters<HostExtensionCapabilities['containers']['buildGroupImage']>) =>
      installedCapabilities.containers.buildGroupImage(...args),
    restartGroup: (...args: Parameters<HostExtensionCapabilities['containers']['restartGroup']>) =>
      installedCapabilities.containers.restartGroup(...args),
    restartSession: (...args: Parameters<HostExtensionCapabilities['containers']['restartSession']>) =>
      installedCapabilities.containers.restartSession(...args),
  }),
  render: Object.freeze({
    rasterize: (...args: Parameters<HostExtensionCapabilities['render']['rasterize']>) =>
      installedCapabilities.render.rasterize(...args),
  }),
  models: Object.freeze({
    structuredTurn: (...args: Parameters<HostExtensionCapabilities['models']['structuredTurn']>) =>
      installedCapabilities.models.structuredTurn(...args),
  }),
  agent: Object.freeze({
    runTask: (...args: Parameters<HostExtensionCapabilities['agent']['runTask']>) =>
      installedCapabilities.agent.runTask(...args),
    stopTask: (...args: Parameters<HostExtensionCapabilities['agent']['stopTask']>) =>
      installedCapabilities.agent.stopTask(...args),
    cancelTask: (...args: Parameters<HostExtensionCapabilities['agent']['cancelTask']>) =>
      installedCapabilities.agent.cancelTask(...args),
    pauseTask: (...args: Parameters<HostExtensionCapabilities['agent']['pauseTask']>) =>
      installedCapabilities.agent.pauseTask(...args),
    resumeTask: (...args: Parameters<HostExtensionCapabilities['agent']['resumeTask']>) =>
      installedCapabilities.agent.resumeTask(...args),
    updateTask: (...args: Parameters<HostExtensionCapabilities['agent']['updateTask']>) =>
      installedCapabilities.agent.updateTask(...args),
    retireTaskSeries: (...args: Parameters<HostExtensionCapabilities['agent']['retireTaskSeries']>) =>
      installedCapabilities.agent.retireTaskSeries(...args),
    retireSeriesOutsideBackend: (
      ...args: Parameters<HostExtensionCapabilities['agent']['retireSeriesOutsideBackend']>
    ) => installedCapabilities.agent.retireSeriesOutsideBackend(...args),
    reviseTask: (...args: Parameters<HostExtensionCapabilities['agent']['reviseTask']>) =>
      installedCapabilities.agent.reviseTask(...args),
    initGroupFolder: (...args: Parameters<HostExtensionCapabilities['agent']['initGroupFolder']>) =>
      installedCapabilities.agent.initGroupFolder(...args),
    notify: (...args: Parameters<HostExtensionCapabilities['agent']['notify']>) =>
      installedCapabilities.agent.notify(...args),
    wake: (...args: Parameters<HostExtensionCapabilities['agent']['wake']>) =>
      installedCapabilities.agent.wake(...args),
    settlePendingMessages: (...args: Parameters<HostExtensionCapabilities['agent']['settlePendingMessages']>) =>
      installedCapabilities.agent.settlePendingMessages(...args),
  }),
  messages: Object.freeze({
    send: (...args: Parameters<HostExtensionCapabilities['messages']['send']>) =>
      installedCapabilities.messages.send(...args),
    receipt: (...args: Parameters<HostExtensionCapabilities['messages']['receipt']>) =>
      installedCapabilities.messages.receipt(...args),
    cancel: (...args: Parameters<HostExtensionCapabilities['messages']['cancel']>) =>
      installedCapabilities.messages.cancel(...args),
    queued: (...args: Parameters<HostExtensionCapabilities['messages']['queued']>) =>
      installedCapabilities.messages.queued(...args),
    userDmRoute: (...args: Parameters<HostExtensionCapabilities['messages']['userDmRoute']>) =>
      installedCapabilities.messages.userDmRoute(...args),
    editReplyMarkup: (...args: Parameters<HostExtensionCapabilities['messages']['editReplyMarkup']>) =>
      installedCapabilities.messages.editReplyMarkup(...args),
  }),
  logicalChannels: Object.freeze({
    injectInbound: (...args: Parameters<HostExtensionCapabilities['logicalChannels']['injectInbound']>) =>
      installedCapabilities.logicalChannels.injectInbound(...args),
  }),
  sessions: Object.freeze({
    resolve: (...args: Parameters<HostExtensionCapabilities['sessions']['resolve']>) =>
      installedCapabilities.sessions.resolve(...args),
    refreshRouting: (...args: Parameters<HostExtensionCapabilities['sessions']['refreshRouting']>) =>
      installedCapabilities.sessions.refreshRouting(...args),
    replaceDestinations: (...args: Parameters<HostExtensionCapabilities['sessions']['replaceDestinations']>) =>
      installedCapabilities.sessions.replaceDestinations(...args),
    proposeSuggestedJob: (...args: Parameters<HostExtensionCapabilities['sessions']['proposeSuggestedJob']>) =>
      installedCapabilities.sessions.proposeSuggestedJob(...args),
    acceptSuggestedJob: (...args: Parameters<HostExtensionCapabilities['sessions']['acceptSuggestedJob']>) =>
      installedCapabilities.sessions.acceptSuggestedJob(...args),
    dismissSuggestedJob: (...args: Parameters<HostExtensionCapabilities['sessions']['dismissSuggestedJob']>) =>
      installedCapabilities.sessions.dismissSuggestedJob(...args),
    query: Object.freeze({
      listTasks: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['listTasks']>) =>
        installedCapabilities.sessions.query.listTasks(...args),
      firstLiveTaskInRuns: (
        ...args: Parameters<HostExtensionCapabilities['sessions']['query']['firstLiveTaskInRuns']>
      ) => installedCapabilities.sessions.query.firstLiveTaskInRuns(...args),
      latestSenderUserId: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['latestSenderUserId']>) =>
        installedCapabilities.sessions.query.latestSenderUserId(...args),
      replyRoute: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['replyRoute']>) =>
        installedCapabilities.sessions.query.replyRoute(...args),
      inboundStatus: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['inboundStatus']>) =>
        installedCapabilities.sessions.query.inboundStatus(...args),
      peerOriginSession: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['peerOriginSession']>) =>
        installedCapabilities.sessions.query.peerOriginSession(...args),
      recentChatContents: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['recentChatContents']>) =>
        installedCapabilities.sessions.query.recentChatContents(...args),
      suggestedJob: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['suggestedJob']>) =>
        installedCapabilities.sessions.query.suggestedJob(...args),
      chatTurns: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['chatTurns']>) =>
        installedCapabilities.sessions.query.chatTurns(...args),
      processingTasks: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['processingTasks']>) =>
        installedCapabilities.sessions.query.processingTasks(...args),
      processingClaimIds: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['processingClaimIds']>) =>
        installedCapabilities.sessions.query.processingClaimIds(...args),
      replyCount: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['replyCount']>) =>
        installedCapabilities.sessions.query.replyCount(...args),
      replies: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['replies']>) =>
        installedCapabilities.sessions.query.replies(...args),
      proactiveSendsSince: (
        ...args: Parameters<HostExtensionCapabilities['sessions']['query']['proactiveSendsSince']>
      ) => installedCapabilities.sessions.query.proactiveSendsSince(...args),
      inboundTurn: (...args: Parameters<HostExtensionCapabilities['sessions']['query']['inboundTurn']>) =>
        installedCapabilities.sessions.query.inboundTurn(...args),
    }),
  }),
  state: Object.freeze({
    dir: (...args: Parameters<HostExtensionCapabilities['state']['dir']>) => installedCapabilities.state.dir(...args),
  }),
});
