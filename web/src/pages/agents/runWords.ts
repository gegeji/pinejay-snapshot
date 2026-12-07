import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type { useMessage } from '../../i18n';
import type {
  AgentRunRow,
  AgentRunSourceKind,
  AgentRunStatus,
  SoulReadKind,
  SoulWakeSource,
  SoulWakeSourceEntry,
  SoulJudgementReason,
} from '../../../../src/shared/contracts/shared/agent-runs-wire';
import type { HeaderTone } from './AgentPageHeader';

type MessageRenderer = ReturnType<typeof useMessage>;

const KIND_WORDS: Record<Exclude<AgentRunSourceKind, 'from-conversation'>, MessageRef> = {
  scheduled: message('agents.runs.kind.scheduled', {}),
  'one-off': message('agents.runs.kind.oneOff', {}),
  background: message('agents.runs.kind.background', {}),
  'soul-wake': message('agents.runs.kind.soulWake', {}),
};

export function runKindText(row: AgentRunRow, m: MessageRenderer): string {
  if (row.source.kind === 'from-conversation') {
    return row.source.fromSessionName
      ? m({ key: 'agents.runs.kind.fromConversation', params: { name: row.source.fromSessionName } })
      : m({ key: 'agents.runs.kind.fromSomeConversation', params: {} });
  }
  return m(KIND_WORDS[row.source.kind]);
}

export function runTitle(row: AgentRunRow, m: MessageRenderer): string {
  return row.source.title || m({ key: 'agents.runs.untitled', params: {} });
}

const STATUS: Record<AgentRunStatus, { tone: HeaderTone; word: MessageRef }> = {
  running: { tone: 'info', word: message('agents.runs.status.running', {}) },
  succeeded: { tone: 'positive', word: message('agents.runs.status.succeeded', {}) },
  failed: { tone: 'danger', word: message('agents.runs.status.failed', {}) },
  cancelled: { tone: 'idle', word: message('agents.runs.status.cancelled', {}) },
  unknown: { tone: 'idle', word: message('agents.runs.status.unknown', {}) },
};

export function runStatus(
  row: AgentRunRow,
  m: MessageRenderer,
): { tone: HeaderTone; word: string; detail: string | null } {
  const status = STATUS[row.status] ?? STATUS.unknown;
  const detail =
    row.status === 'failed'
      ? row.failureReason
      : row.status === 'running' && row.currentStep
        ? m({ key: 'agents.runs.step', params: { tool: row.currentStep } })
        : null;
  return { tone: status.tone, word: m(status.word), detail };
}

export const WAKE_SOURCE_WORDS: Record<SoulWakeSource, MessageRef> = {
  mail: message('agents.soul.source.mail', {}),
  'nmem-threads': message('agents.soul.source.nmemThreads', {}),
  'chronicle-fragments': message('agents.soul.source.chronicleFragments', {}),
  'lasting-issue': message('agents.soul.source.lastingIssue', {}),
  'waiting-for-user': message('agents.soul.source.waitingForUser', {}),
  'hermes-review': message('agents.soul.source.hermesReview', {}),
};

export function wakeSourceText(source: string, m: MessageRenderer): string {
  return Object.hasOwn(WAKE_SOURCE_WORDS, source) ? m(WAKE_SOURCE_WORDS[source as SoulWakeSource]) : source;
}

const ORIGIN_NAMES: Record<string, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  claude: 'Claude Code',
  pinejay: 'Pinejay',
};

function unitText(source: SoulWakeSource, n: number, m: MessageRenderer): string {
  switch (source) {
    case 'mail':
      return m({ key: 'agents.soul.unit.mail', params: { n } });
    case 'nmem-threads':
    case 'chronicle-fragments':
      return m({ key: 'agents.soul.unit.pieces', params: { n } });
    case 'lasting-issue':
      return m({ key: 'agents.soul.unit.issues', params: { n } });
    default:
      return m({ key: 'agents.soul.unit.items', params: { n } });
  }
}

export function wakeDetailText(entry: SoulWakeSourceEntry, m: MessageRenderer): string {
  const origins = Object.entries(entry.origins ?? {}).filter(([, n]) => n > 0);
  if (origins.length === 0) return unitText(entry.source, entry.count, m);
  const separator = m({ key: 'agents.listSeparator', params: {} });
  return origins
    .map(([origin, n]) => {
      if (entry.source === 'waiting-for-user' && origin === 'approvals')
        return m({ key: 'agents.soul.waiting.approvals', params: { n } });
      if (entry.source === 'waiting-for-user' && origin === 'checks')
        return m({ key: 'agents.soul.waiting.checks', params: { n } });
      return m({
        key: 'agents.soul.origin',
        params: { origin: ORIGIN_NAMES[origin] ?? origin, count: unitText(entry.source, n, m) },
      });
    })
    .join(separator);
}

const READ_KEYS: Record<SoulReadKind, MessageRef['key']> = {
  'nmem-thread': 'agents.soul.read.nmemThread',
  'nmem-memory': 'agents.soul.read.nmemMemory',
  email: 'agents.soul.read.email',
  'chronicle-fragment': 'agents.soul.read.chronicleFragment',
  issue: 'agents.soul.read.issue',
  approval: 'agents.soul.read.approval',
  'check-request': 'agents.soul.read.checkRequest',
  'hermes-review': 'agents.soul.read.hermesReview',
};

export function readText(read: Partial<Record<SoulReadKind, number>> | undefined, m: MessageRenderer): string | null {
  const parts = Object.entries(read ?? {}).flatMap(([kind, n]) =>
    typeof n === 'number' && n > 0 && Object.hasOwn(READ_KEYS, kind)
      ? [m({ key: READ_KEYS[kind as SoulReadKind], params: { n } } as MessageRef)]
      : [],
  );
  return parts.length > 0 ? parts.join(m({ key: 'agents.soul.readSeparator', params: {} })) : null;
}

const REASON_KEYS: Record<SoulJudgementReason, MessageRef> = {
  sent: message('agents.soul.reason.sent', {}),
  'not-urgent': message('agents.soul.reason.notUrgent', {}),
  'already-known': message('agents.soul.reason.alreadyKnown', {}),
  unrelated: message('agents.soul.reason.unrelated', {}),
  notification: message('agents.soul.reason.notification', {}),
  'quiet-hours': message('agents.soul.reason.quietHours', {}),
  'daily-limit': message('agents.soul.reason.dailyLimit', {}),
  'rate-limited': message('agents.soul.reason.rateLimited', {}),
};

export function judgementText(
  row: AgentRunRow,
  m: MessageRenderer,
): { tone: HeaderTone; word: string; reason: string | null } {
  const soul = row.soul;
  if (row.status === 'running' && !soul?.decision)
    return { tone: 'info', word: m({ key: 'agents.runs.status.running', params: {} }), reason: row.currentStep };
  if (soul?.decision === 'failed' || row.status === 'failed')
    return {
      tone: 'danger',
      word: m({ key: 'agents.soul.decision.failed', params: {} }),
      reason: soul?.failureReason ?? row.failureReason,
    };
  if (!soul) {
    if (row.status === 'succeeded')
      return { tone: 'positive', word: m({ key: 'agents.runs.status.succeeded', params: {} }), reason: null };
    if (row.status === 'cancelled')
      return { tone: 'idle', word: m({ key: 'agents.runs.status.cancelled', params: {} }), reason: null };
  }
  const judgement = soul?.judgement ?? null;
  const reason = judgement
    ? judgement.note ||
      (Object.hasOwn(REASON_KEYS, judgement.reason) ? m(REASON_KEYS[judgement.reason]) : judgement.reason)
    : null;
  if (soul?.decision === 'sent')
    return { tone: 'positive', word: m({ key: 'agents.soul.decision.sent', params: {} }), reason };
  if (soul?.decision === 'not-sent')
    return { tone: 'idle', word: m({ key: 'agents.soul.decision.notSent', params: {} }), reason };
  return { tone: 'idle', word: m({ key: 'agents.runs.status.unknown', params: {} }), reason };
}
