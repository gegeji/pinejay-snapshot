/**
 * The Host's extensions, in order. This list is the only place that names
 * them and the only order there is: setups run in this order, and every hook
 * sees registrations in this order (inside one extension, in setup order).
 */
import type { HostExtension } from '../shared/contracts/host-extension.js';
import { browserGatewayHostExtension } from './browser-gateway/extension.js';
import { cliHostExtension } from './cli/extension.js';
import { developmentApprovalExtension } from './development/extension.js';
import { emailHostExtension } from './email/extension.js';
import { agentlyMailHostExtension } from './agently-mail/extension.js';
import { eudicHostExtension } from './eudic/extension.js';
import { feedHostExtension } from './feeds/extension.js';
import { backupFreshnessHostExtension } from './backup-freshness/backup-freshness-extension.js';
import { hostSelfProbeHostExtension } from './host-self-probe/host-self-probe-extension.js';
import { imageGenerationHostExtension } from './image-generation/extension.js';
import { agentToAgentHostExtension } from './agent-to-agent/extension.js';
import { auditHostExtension } from './audit/extension.js';
import { chronicleHostExtension } from './chronicle/extension.js';
import { claudeCodeRecordsHostExtension } from './claude-code-records/extension.js';
import { feedbackHostExtension } from './feedback/extension.js';
import { hermesHostExtension } from './hermes/extension.js';
import { learningHostExtension } from './learning/extension.js';
import { logicalChannelSwitchHostExtension } from './logical-channel-switch/extension.js';
import { nmemAuditHostExtension } from './nmem-audit/extension.js';
import { nmemGovernanceHostExtension } from './nmem-governance/extension.js';
import { opsAlertsHostExtension } from './ops-alerts/extension.js';
import { panelToolsHostExtension } from './panel-tools/extension.js';
import { schedulingHostExtension } from './scheduling/extension.js';
import { selfModHostExtension } from './self-mod/extension.js';
import { weatherHostExtension } from './weather-alerts/extension.js';
import { nmemHostExtension } from './nmem/extension.js';
import { nmemWebHostExtension } from './nmem-web/extension.js';
import { inspectionHostExtension } from './problem-inspection/inspection-extension.js';
import { qaTemplateHostExtension } from './qa-template/extension.js';
import { retrospectiveHostExtension } from './retrospective/extension.js';
import { serverLoginExtension } from './server-login/extension.js';
import { soulHostExtension } from './soul/extension.js';
import { ttsHostExtension } from './tts/extension.js';
import { videoTranscriptionHostExtension } from './video-transcription/extension.js';
import { widgetHostExtension } from './widget-renderer/extension.js';
import { wikiHostExtension } from './wiki/extension.js';
import { wordDailyHostExtension } from './word-daily/extension.js';
import { xBrowserHostExtension } from './x-browser/extension.js';

export const builtInHostExtensions: readonly HostExtension[] = Object.freeze([
  opsAlertsHostExtension,
  eudicHostExtension,
  qaTemplateHostExtension,
  serverLoginExtension,
  developmentApprovalExtension,
  feedHostExtension,
  emailHostExtension,
  agentlyMailHostExtension,
  chronicleHostExtension,
  inspectionHostExtension,
  widgetHostExtension,
  weatherHostExtension,
  wikiHostExtension,
  wordDailyHostExtension,
  nmemHostExtension,
  nmemWebHostExtension,
  learningHostExtension,
  hermesHostExtension,
  schedulingHostExtension,
  retrospectiveHostExtension,
  selfModHostExtension,
  nmemGovernanceHostExtension,
  panelToolsHostExtension,
  browserGatewayHostExtension,
  cliHostExtension,
  auditHostExtension,
  agentToAgentHostExtension,
  nmemAuditHostExtension,
  feedbackHostExtension,
  ttsHostExtension,
  videoTranscriptionHostExtension,
  xBrowserHostExtension,
  imageGenerationHostExtension,
  backupFreshnessHostExtension,
  hostSelfProbeHostExtension,
  logicalChannelSwitchHostExtension,
  claudeCodeRecordsHostExtension,
  soulHostExtension,
]);
