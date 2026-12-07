import type { RawOption } from '../../shared/channels/ask-question.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { setIssueAck } from '../../shared/db/issue-acks.js';
import { log } from '../../shared/log.js';
import type { ApprovalActionContribution, ApprovalHandler } from '../../shared/contracts/approval-handler.js';

export const OPS_ALERT_SILENCE_ACTION = 'ops_alert_silence';

export interface OpsAlertSilencePayload {
  issueKey?: string;
  kind: string;
  agentGroupId: string | null;
  issueKeys?: string[];
  [key: string]: unknown;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const SILENCE_OPTION_DEFS = [
  {
    value: 'silence_6h',
    label: '静音 6 小时',
    selectedLabel: '✅ 已静音 6 小时',
    durationMs: 6 * HOUR_MS,
    reason: '操作员静音 6 小时',
  },
  {
    value: 'silence_24h',
    label: '静默 24 小时',
    selectedLabel: '✅ 已静默 24 小时',
    durationMs: DAY_MS,
    reason: '操作员静默 24 小时',
  },
  {
    value: 'silence_7d',
    label: '静默 7 天',
    selectedLabel: '✅ 已静默 7 天',
    durationMs: 7 * DAY_MS,
    reason: '操作员静默 7 天',
  },
  {
    value: 'mark_resolved',
    label: '标记已处理',
    selectedLabel: '✅ 已标记处理',
    durationMs: 7 * DAY_MS,
    reason: '操作员标记为已处理（非终态判定：若问题在此窗口内复发，会照常重新告警）',
  },
] as const;

export const OPS_ALERT_SILENCE_OPTIONS: RawOption[] = SILENCE_OPTION_DEFS.filter(
  (def) => def.value !== 'silence_6h',
).map(({ value, label, selectedLabel }) => ({ value, label, selectedLabel }));

export const handleOpsAlertSilence: ApprovalHandler = async (ctx) => {
  const payload = ctx.payload as Partial<OpsAlertSilencePayload>;
  const issueKeys = silencedKeys(payload);
  if (issueKeys.length === 0) {
    return {
      wake: false,
      auditStatus: 'failed',
      auditSummary: 'ops_alert_silence approval payload is missing issueKey.',
    };
  }

  const optionDef = SILENCE_OPTION_DEFS.find((def) => def.value === ctx.selectedOption);
  if (!optionDef) {
    return {
      wake: false,
      auditStatus: 'failed',
      auditSummary: `ops_alert_silence received an unsupported decision: ${String(ctx.selectedOption)}.`,
    };
  }

  const outcome = silenceIssues(issueKeys, optionDef.value, ctx.userId, payload);
  if (!outcome.ok) return { wake: false, auditStatus: 'failed', auditSummary: outcome.error };
  return {
    wake: false,
    auditStatus: 'succeeded',
    auditSummary: `Silenced ${issueKeys.length} issue(s) until ${outcome.until} (${optionDef.reason}).`,
  };
};

function silencedKeys(payload: Partial<OpsAlertSilencePayload>): string[] {
  const keys = Array.isArray(payload.issueKeys) ? payload.issueKeys : [];
  const all = [...keys, payload.issueKey].filter((key): key is string => typeof key === 'string' && key !== '');
  return [...new Set(all)];
}

export function silenceIssues(
  issueKeys: readonly string[],
  option: (typeof SILENCE_OPTION_DEFS)[number]['value'],
  userId: string | undefined,
  payload: Partial<OpsAlertSilencePayload> = {},
): { ok: true; until: string } | { ok: false; error: string } {
  const optionDef = SILENCE_OPTION_DEFS.find((def) => def.value === option)!;
  const now = new Date();
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + optionDef.durationMs).toISOString();

  for (const issueKeyValue of issueKeys) {
    try {
      setIssueAck(issueKeyValue, until, optionDef.reason, nowIso);
    } catch (err) {
      return {
        ok: false,
        error: `ops_alert_silence could not persist the ack for ${issueKeyValue}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    try {
      recordAuditEvent({
        actorKind: 'user',
        actorId: userId || 'unknown-approver',
        action: 'runtime_board.issue.ack_set',
        status: 'succeeded',
        targetKind: 'issue',
        targetId: issueKeyValue,
        summary: `Set operator ack for issue ${issueKeyValue} until ${until} (${optionDef.reason}).`,
        metadata: {
          kind: payload.kind ?? null,
          agentGroupId: payload.agentGroupId ?? null,
          decision: optionDef.value,
          source: 'telegram',
        },
        redactionLevel: 'standard',
      });
    } catch (err) {
      log.error('ops_alert_silence persisted the ack but could not record its audit row', {
        issueKey: issueKeyValue,
        err,
      });
    }
  }
  return { ok: true, until };
}

export const opsAlertsApprovalContribution: ApprovalActionContribution = Object.freeze({
  componentId: 'module:ops-alerts',
  actions: Object.freeze([
    {
      action: OPS_ALERT_SILENCE_ACTION,
      handle: handleOpsAlertSilence,
      handledValues: SILENCE_OPTION_DEFS.map((def) => def.value),
    },
  ]),
});
