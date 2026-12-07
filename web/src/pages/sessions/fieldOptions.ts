import type { useMessage } from '../../i18n';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { semanticFieldLabel } from '../../lib/semantic-projection';
import { durationText } from './ToolCallBody';
import type { FlattenOptions } from './valueRows';

type MessageRenderer = ReturnType<typeof useMessage>;

const ENUM_MESSAGES: Record<string, MessageRef> = {
  default: message('sessions.enum.default', {}),
  plan: message('sessions.enum.plan', {}),
  'read-only': message('sessions.enum.read-only', {}),
  'workspace-write': message('sessions.enum.workspace-write', {}),
  'danger-full-access': message('sessions.enum.danger-full-access', {}),
  never: message('sessions.enum.never', {}),
  'on-request': message('sessions.enum.on-request', {}),
  'on-failure': message('sessions.enum.on-failure', {}),
  untrusted: message('sessions.enum.untrusted', {}),
  completed: message('sessionReading.stepEnumCompleted', {}),
  ok: message('sessionReading.stepEnumSuccess', {}),
  failed: message('sessionReading.stepEnumFailed', {}),
  flagged: message('sessionReading.stepEnumFlagged', {}),
  reflect: message('sessionReading.stepEnumReflect', {}),
  orient: message('sessionReading.stepEnumOrient', {}),
  diagnose: message('sessionReading.stepEnumDiagnose', {}),
  explain: message('sessionReading.stepEnumExplain', {}),
  diagram: message('sessionReading.stepEnumDiagram', {}),
  light: message('sessionReading.stepEnumLight', {}),
  dark: message('sessionReading.stepEnumDark', {}),
  discussion: message('sessionReading.stepEnumDiscussion', {}),
  self: message('sessionReading.stepEnumSelf', {}),
};

const FIELD_MESSAGES: Record<string, MessageRef> = {
  op: message('sessionReading.stepFieldOp', {}),
  actor: message('sessionReading.stepFieldActor', {}),
  artifactKind: message('sessionReading.stepFieldArtifactKind', {}),
  description: message('sessionReading.stepFieldDescription', {}),
  theme: message('sessionReading.stepFieldTheme', {}),
  isStreaming: message('sessionReading.stepFieldStreaming', {}),
  html: message('sessionReading.stepFieldHtml', {}),
  related_concepts: message('sessionReading.stepFieldRelated', {}),
  reason: message('sessionReading.stepFieldReason', {}),
  outcome: message('sessionReading.stepFieldOutcome', {}),
  reasoning: message('sessionReading.stepFieldExplanation', {}),
  fragments_processed: message('sessionReading.stepFieldFragments', {}),
  run_id: message('sessionReading.stepFieldCheckRun', {}),
};

export function flattenOptionsFor(m: MessageRenderer): FlattenOptions {
  return {
    label: (key) => (Object.hasOwn(FIELD_MESSAGES, key) ? m(FIELD_MESSAGES[key]) : semanticFieldLabel(key, m)),
    enumText: (value) => (Object.hasOwn(ENUM_MESSAGES, value) ? m(ENUM_MESSAGES[value]) : null),
    boolText: (value) => m({ key: value ? 'sessionTurns.process.yes' : 'sessionTurns.process.no', params: {} }),
    time: localTime,
    duration: (ms) => durationText(ms, m),
    chars: (n) => m({ key: 'sessionReading.stepChars', params: { n: n.toLocaleString('en-US') } }),
    fieldCount: (n) => m({ key: 'sessionReading.stepFieldCount', params: { n } }),
    param: (n) => m({ key: 'sessionReading.stepParam', params: { n } }),
    itemCount: (n) => m({ key: 'sessionReading.stepUnitItems', params: { n } }),
    ref: (kind, id) =>
      kind === 'message'
        ? m({ key: 'sessionReading.stepMessageRef', params: { id } })
        : kind === 'fragment'
          ? m({ key: 'sessionReading.stepRefFragment', params: { id } })
          : kind === 'statement'
            ? m({ key: 'sessionReading.stepRefStatement', params: { id } })
            : kind === 'entity'
              ? m({ key: 'sessionReading.stepRefEntity', params: { id } })
              : m({ key: 'sessionReading.stepRefEvent', params: { id } }),
    durationLabel: m({ key: 'sessionReading.stepFieldDuration', params: {} }),
  };
}

const pad = (value: number) => String(value).padStart(2, '0');

export function localTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
