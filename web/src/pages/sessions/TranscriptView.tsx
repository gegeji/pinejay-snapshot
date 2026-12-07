import { Notice } from '../../components/ui/Notice';
import { sessionFailure } from '../../lib/apiError';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { useState, type ReactNode } from 'react';
import { transcriptCallIdentity } from '../../hooks/useSessionDetail';

import { renderDefaultMessage, useLegacyMessage, useMessage } from '../../i18n';

import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
type MessageRenderer = ReturnType<typeof useMessage>;
import { useSemanticProjection } from '../../hooks/useSemanticProjection';
import { parseRuntimeTimestamp } from '../../lib/format';
import { clockText } from './clock';
import { retryText } from './retryText';
import type {
  DrawerOutboundMsg,
  SessionTranscriptData,
  TranscriptItemView,
  TranscriptPromptSectionView,
} from '../../hooks/useSessionDetail';
import { SemanticValueView } from '../../components/runtime-board/SemanticValueView';
import {
  DetailsChevron,
  Disclosure,
  StateChevron,
  TRACE_ACTION,
  TRACE_BODY_INSET,
  TRACE_ICON,
  TRACE_TIME,
  DRAWER_BODY_INSET,
  DRAWER_ROW,
  DrawerRowCells,
} from './traceGrid';
import {
  Brain,
  FileText,
  Flag,
  MessageSquare,
  PenLine,
  Receipt,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Shield,
  Shrink,
  type LucideIcon,
} from 'lucide-react';
import { prettyValue, scriptFailureCount, stdinWaitDuration, toolView } from './toolCallView';
import {
  StatusIcon,
  TOOL_ICONS,
  ToolCallBody,
  ToolObject,
  durationText,
  toolActionLabel,
  toolResultText,
} from './ToolCallBody';
import { StatusDot } from '../../components/ui/StatusDot';

function knownSessionEnum(
  value: string | null,
  kind: 'mode' | 'sandbox' | 'approval',
  m: MessageRenderer,
): string | null {
  const allowed =
    kind === 'mode'
      ? ['default', 'plan']
      : kind === 'sandbox'
        ? ['read-only', 'workspace-write', 'danger-full-access']
        : ['never', 'on-request', 'on-failure', 'untrusted'];
  const keys = {
    default: 'sessions.enum.default',
    plan: 'sessions.enum.plan',
    'read-only': 'sessions.enum.read-only',
    'workspace-write': 'sessions.enum.workspace-write',
    'danger-full-access': 'sessions.enum.danger-full-access',
    never: 'sessions.enum.never',
    'on-request': 'sessions.enum.on-request',
    'on-failure': 'sessions.enum.on-failure',
    untrusted: 'sessions.enum.untrusted',
  } as const;
  return value && allowed.includes(value) && Object.hasOwn(keys, value)
    ? m({ key: keys[value as keyof typeof keys], params: {} })
    : value;
}

function knownSandboxPolicy(value: Record<string, unknown> | null, m: MessageRenderer): Record<string, unknown> | null {
  if (!value || typeof value.type !== 'string') return value;
  return { ...value, type: knownSessionEnum(value.type, 'sandbox', m) };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function MessageEvidence({ item }: { item: TranscriptItemView }) {
  const projection = useSemanticProjection();
  const m = useMessage();
  const formatTime = useRuntimeFormat();
  const envelope = item.semantic?.type === 'message_envelope' ? item.semantic : null;
  return (
    <Disclosure
      className="rounded-md bg-hover px-3 py-2"
      summaryClassName="min-h-8 flex-wrap gap-x-[8px] text-[13px] text-text-muted hover:text-text"
      summary={
        <>
          <span>
            {item.kind === 'user_message'
              ? (envelope?.sender ?? m({ key: 'sessionReading.userMessage', params: {} }))
              : m({ key: 'sessionReading.agentMessage', params: {} })}
          </span>
          {envelope?.source ? (
            <span>{m({ key: 'sessionReading.source', params: { source: envelope.source } })}</span>
          ) : null}
          <span>{formatTime.absolute(envelope?.messageTime ?? item.timestamp)}</span>
        </>
      }
    >
      <div className="mt-2 max-w-full overflow-x-auto rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-3">
        <SemanticValueView
          value={projection.project({
            envelope,
            message_fields: item.messageData,
          })}
        />
      </div>
    </Disclosure>
  );
}

interface NestedFailure {
  label: string;
  message: string;
}

function firstErrorText(value: unknown): string | null {
  if (
    typeof value === 'string' &&
    /(?:^|\n)\s*(?:tool call error|error\s*:|failed(?:\b|\s*:)|exception(?:\b|\s*:))|\b(?:request|query|call|command|process)\s+failed\b|无法|失败/i.test(
      value,
    )
  )
    return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstErrorText(item);
      if (found) return found;
    }
  }
  const valueRecord = record(value);
  if (valueRecord) {
    for (const child of Object.values(valueRecord)) {
      const found = firstErrorText(child);
      if (found) return found;
    }
  }
  return null;
}

function collectNestedFailures(
  value: unknown,
  path: string[] = [],
  m: MessageRenderer = renderDefaultMessage,
): NestedFailure[] {
  const valueRecord = record(value);
  if (!valueRecord) {
    if (Array.isArray(value))
      return value.flatMap((item, index) => collectNestedFailures(item, [...path, String(index)], m));
    return [];
  }
  const failures: NestedFailure[] = [];
  if (valueRecord.isError === true) {
    failures.push({
      label: path[path.length - 1] ?? m({ key: 'sessionReading.subcall', params: {} }),
      message: firstErrorText(valueRecord) ?? m({ key: 'sessionReading.callFailed', params: {} }),
    });
  }
  for (const [key, child] of Object.entries(valueRecord)) {
    if (key !== 'isError') failures.push(...collectNestedFailures(child, [...path, key], m));
  }
  return failures;
}

function queriesFromArguments(argumentsText: string): string[] {
  return [...argumentsText.matchAll(/query\s*:\s*["']([^"']+)["']/g)].map((match) => match[1]);
}

function commonFailureText(failures: NestedFailure[], m: MessageRenderer): string | null {
  const all = failures.map((failure) => failure.message).join('\n');
  if (/Buffer manager exception|buffer pool is full|Unable to allocate memory/i.test(all)) {
    return m({ key: 'sessionReading.kuzuMemory', params: {} });
  }
  const first = failures[0]?.message;
  return first ? first.replace(/^tool call error:\s*/i, '') : null;
}

type ExecutionStatus = 'success' | 'failure' | 'unknown';

function outerExecutionStatus(output: string | null, outputValue: unknown): ExecutionStatus {
  const outputRecord = record(outputValue);
  const exitCode = outputRecord?.exit_code ?? outputRecord?.exitCode ?? record(outputRecord?.metadata)?.exit_code;
  if (typeof exitCode === 'number') return exitCode === 0 ? 'success' : 'failure';
  const firstOutputItem = Array.isArray(outputValue) ? record(outputValue[0]) : null;
  const structuredEnvelope =
    firstOutputItem?.type === 'input_text' && typeof firstOutputItem.text === 'string' ? firstOutputItem.text : null;
  const envelope = (structuredEnvelope ?? (typeof outputValue === 'string' ? outputValue : null) ?? output ?? '')
    .trimStart()
    .replace(/^(?:(?:Chunk ID|Wall time):[^\n]*\r?\n)+/i, '');
  if (/^(?:Script completed|Process exited with code 0)(?:\r?\n|$)/i.test(envelope)) return 'success';
  if (/^(?:Script failed|Process exited with code [1-9]\d*)(?:\r?\n|$)/i.test(envelope)) return 'failure';
  return 'unknown';
}

export function toolCallStatus(tool: NonNullable<TranscriptItemView['tool']>): ExecutionStatus {
  if (tool.output === null) return tool.status ?? 'unknown';
  if (collectNestedFailures(tool.outputValue).length > 0) return 'failure';
  if (scriptSubcallFailures(tool) > 0) return 'failure';
  return tool.status ?? outerExecutionStatus(tool.output, tool.outputValue);
}

function scriptSubcallFailures(tool: NonNullable<TranscriptItemView['tool']>): number {
  return scriptFailureCount({
    name: tool.name,
    arguments: tool.argumentsValue ?? tool.arguments,
    result: tool.outputValue ?? tool.output,
    status: 'unknown',
    durationMs: null,
  });
}

function ToolCallCard({ item }: { item: TranscriptItemView }) {
  const m = useMessage();
  const formatTime = useRuntimeFormat();
  const tool = item.tool!;
  const failures = collectNestedFailures(tool.outputValue, [], m);
  const queries = queriesFromArguments(tool.arguments);
  const outerStatus = tool.status ?? outerExecutionStatus(tool.output, tool.outputValue);
  const unstructuredError = failures.length === 0 ? firstErrorText(tool.outputValue ?? tool.output) : null;
  const commonFailure = commonFailureText(failures, m);

  return (
    <article className="rounded-md bg-hover p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="font-mono text-[13px] font-semibold text-text">{tool.name}</h3>
        <span className="text-caption text-text-muted">{formatTime.absolute(item.timestamp)}</span>
        {tool.output === null ? (
          <span className="text-caption text-text-secondary">
            {m({ key: 'sessionReading.resultUnrecorded', params: {} })}
          </span>
        ) : failures.length ? (
          <span className="text-caption font-semibold text-danger-text">
            {m({ key: 'sessionReading.nestedFailures', params: { n: failures.length } })}
          </span>
        ) : unstructuredError ? (
          <StatusDot tone="warning">{m({ key: 'sessions.reader.trace.needsReview', params: {} })}</StatusDot>
        ) : (
          <span className="text-caption text-text-muted">
            {m({ key: 'sessions.reader.trace.returned', params: {} })}
          </span>
        )}
      </div>

      {outerStatus !== 'unknown' || failures.length || unstructuredError ? (
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <div className="rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-3 py-2">
            <div className="text-caption text-text-muted">
              {m({ key: 'sessions.reader.trace.executor', params: {} })}
            </div>
            <p className="mt-1 text-body text-text">
              {outerStatus === 'success'
                ? m({ key: 'sessionReading.outerSuccess', params: {} })
                : outerStatus === 'failure'
                  ? m({ key: 'sessionReading.outerFailure', params: {} })
                  : m({ key: 'sessionReading.outerUnknown', params: {} })}
            </p>
          </div>
          <div className="rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-3 py-2">
            <div className="text-caption text-text-muted">
              {m({ key: 'sessions.reader.trace.businessResult', params: {} })}
            </div>
            <p
              className={`mt-1 text-body ${failures.length ? 'text-danger-text' : unstructuredError ? 'text-text' : 'text-text'}`}
            >
              {failures.length
                ? m({ key: 'sessionReading.noQueryResults', params: { n: failures.length } })
                : unstructuredError
                  ? m({ key: 'sessionReading.unstructuredFailure', params: {} })
                  : m({ key: 'sessionReading.unverifiedResult', params: {} })}
            </p>
          </div>
        </div>
      ) : null}

      {commonFailure ? (
        <div className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-4 py-3">
          <div className="text-caption font-semibold text-danger-text">
            {m({ key: 'sessionReading.commonCause', params: {} })}
          </div>
          <p className="mt-1 text-body leading-relaxed text-text">{commonFailure}</p>
        </div>
      ) : null}

      {failures.length ? (
        <ul className="mt-3 flex flex-col gap-2">
          {failures.map((failure, index) => (
            <li
              key={index}
              className="grid gap-1 rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-4 py-3 md:grid-cols-[140px_minmax(0,1fr)]"
            >
              <span className="text-caption font-semibold text-text-muted">{failure.label}</span>
              <div>
                {queries.length === failures.length && queries[index] ? (
                  <p className="text-body text-text">
                    {m({ key: 'sessionReading.query', params: { query: queries[index] } })}
                  </p>
                ) : null}
                <p className="mt-0.5 text-caption text-text-muted">
                  {/kuzu error/i.test(failure.message)
                    ? m({ key: 'sessionReading.kuzuSearchFailure', params: {} })
                    : failure.message}
                </p>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function promptSummary(section: TranscriptPromptSectionView, m: MessageRenderer): string {
  if (section.kind === 'permissions') {
    const sandbox =
      /sandbox_mode` is `([^`]+)/.exec(section.text)?.[1] ?? m({ key: 'sessionReading.unspecified', params: {} });
    const approval =
      /Approval policy is currently ([^.\n]+)/.exec(section.text)?.[1] ??
      m({ key: 'sessionReading.unspecified', params: {} });
    const network = /Network access is enabled/i.test(section.text)
      ? m({ key: 'sessionReading.networkAvailable', params: {} })
      : m({ key: 'sessionReading.networkUnspecified', params: {} });
    return m({
      key: 'sessionReading.permissionSummary',
      params: {
        sandbox: knownSessionEnum(sandbox, 'sandbox', m) ?? sandbox,
        approval: knownSessionEnum(approval, 'approval', m) ?? approval,
        network,
      },
    });
  }
  if (section.kind === 'skills') {
    const count = (section.text.match(/^- [^\n]+/gm) ?? []).length;
    return count
      ? m({ key: 'sessionReading.skillCount', params: { n: count } })
      : m({ key: 'sessionReading.someSkills', params: {} });
  }
  if (section.kind === 'apps') return m({ key: 'sessionReading.appsRules', params: {} });
  if (section.kind === 'plugins') return m({ key: 'sessionReading.pluginsRules', params: {} });
  if (section.kind === 'agent_instructions') {
    const name = /Your name is \*\*([^*]+)\*\*/.exec(section.text)?.[1];
    return name
      ? m({ key: 'sessionReading.agentIdentity', params: { name } })
      : m({ key: 'sessionReading.agentRules', params: {} });
  }
  return (
    section.text
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? m({ key: 'sessionReading.developerInstructions', params: {} })
  );
}

function remainingFields(data: Record<string, unknown>, consumed: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !consumed.includes(key)));
}

function RemainderFields({ data, consumed }: { data: Record<string, unknown>; consumed: string[] }) {
  const projection = useSemanticProjection();
  const m = useMessage();
  const remainder = remainingFields(data, consumed);
  if (Object.keys(remainder).length === 0) return null;
  return (
    <div className="mt-3 rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-3">
      <div className="text-caption font-semibold text-text-muted">
        {m({ key: 'sessionReading.unmappedFields', params: {} })}
      </div>
      <div className="mt-1">
        <SemanticValueView value={projection.project(remainder)} compact />
      </div>
    </div>
  );
}

function statusLabel(status: ExecutionStatus, m: MessageRenderer): { text: string; className: string } {
  if (status === 'success')
    return { text: m({ key: 'sessionReading.success', params: {} }), className: 'text-text-secondary' };
  if (status === 'failure')
    return { text: m({ key: 'sessionReading.failure', params: {} }), className: 'font-semibold text-danger-text' };
  return { text: m({ key: 'sessionReading.statusUnknown', params: {} }), className: 'text-text-secondary' };
}

function EventHeader({
  title,
  timestamp,
  status,
}: {
  title: string;
  timestamp: string | null;
  status?: ExecutionStatus;
}) {
  const m = useMessage();
  const formatTime = useRuntimeFormat();
  const statusView = status ? statusLabel(status, m) : null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h3 className="font-semibold text-text">{title}</h3>
      <span className="text-caption text-text-muted">{formatTime.absolute(timestamp)}</span>
      {statusView ? <span className={`text-caption ${statusView.className}`}>{statusView.text}</span> : null}
    </div>
  );
}

function FactGrid({ facts }: { facts: Record<string, unknown> }) {
  const projection = useSemanticProjection();
  return (
    <div className="mt-2 tabular-nums">
      <SemanticValueView value={projection.project(facts)} compact />
    </div>
  );
}

function DetailValue({ label, value }: { label: string; value: unknown }) {
  const projection = useSemanticProjection();
  if (value === undefined || value === null) return null;
  return (
    <Disclosure className="mt-2" summaryClassName="w-fit text-caption text-text-muted hover:text-text" summary={label}>
      <div className="mt-2 max-h-96 overflow-auto rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-3">
        <SemanticValueView value={projection.project(value)} />
      </div>
    </Disclosure>
  );
}

function numberValue(recordValue: Record<string, unknown> | null, key: string): number | null {
  const value = recordValue?.[key];
  return typeof value === 'number' ? value : null;
}

function SemanticRecordCard({ item }: { item: TranscriptItemView }) {
  const projection = useSemanticProjection();
  const m = useMessage();
  const formatTime = useRuntimeFormat();
  const legacy = useLegacyMessage();
  const semantic = item.semantic;
  if (semantic?.type === 'reasoning_summary') {
    return <p className="whitespace-pre-wrap break-words p-3 text-[13px] text-text-secondary">{semantic.text}</p>;
  }
  if (!semantic) {
    return (
      <article className="rounded-md bg-hover p-3">
        <h3 className="text-meta font-semibold text-text-muted">
          {m({ key: 'sessionReading.unmappedRecord', params: {} })}
        </h3>
        <div className="mt-2">
          <SemanticValueView
            value={projection.project(
              item.raw ?? item.messageData ?? m({ key: 'sessionReading.noReadableContent', params: {} }),
            )}
          />
        </div>
      </article>
    );
  }

  if (semantic.type === 'turn_started') {
    return (
      <article className="rounded-md bg-hover p-3">
        <h3 className="font-semibold text-text">{m({ key: 'sessionReading.turnStarted', params: {} })}</h3>
        <dl className="mt-2 grid gap-x-6 gap-y-2 text-caption sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt className="text-text-muted">{m({ key: 'sessionReading.time', params: {} })}</dt>
            <dd className="text-text">{formatTime.absolute(item.timestamp)}</dd>
          </div>
          <div>
            <dt className="text-text-muted">{m({ key: 'sessionReading.reportedStart', params: {} })}</dt>
            <dd>
              <SemanticValueView value={projection.project(semantic.startedAt, { path: ['started_at'] })} />
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{m({ key: 'sessionReading.contextWindow', params: {} })}</dt>
            <dd>
              <SemanticValueView
                value={projection.project(semantic.modelContextWindow, { path: ['model_context_window'] })}
              />
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{m({ key: 'sessionReading.collaborationMode', params: {} })}</dt>
            <dd className="text-text">
              {knownSessionEnum(semantic.collaborationMode, 'mode', m) ??
                m({ key: 'sessionReading.notRecorded', params: {} })}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{m({ key: 'sessionReading.turn', params: {} })}</dt>
            <dd className="font-mono text-[13px] text-text">
              {semantic.turnId ?? m({ key: 'sessionReading.notRecorded', params: {} })}
            </dd>
          </div>
        </dl>
        <RemainderFields
          data={semantic.data}
          consumed={['type', 'turn_id', 'started_at', 'model_context_window', 'collaboration_mode_kind']}
        />
      </article>
    );
  }

  if (semantic.type === 'mcp_tool_completed') {
    const invocation = record(semantic.data.invocation);
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader
          title={m({
            key: 'sessionReading.mcpToolTitle',
            params: {
              server: semantic.server ?? m({ key: 'sessionReading.unknownMcp', params: {} }),
              tool: semantic.tool ?? m({ key: 'sessionReading.unknownTool', params: {} }),
            },
          })}
          timestamp={item.timestamp}
          status={semantic.status}
        />
        <FactGrid facts={{ duration_ms: semantic.durationMs, call_id: semantic.callId }} />
        <DetailValue label={m({ key: 'sessionReading.mcpArguments', params: {} })} value={semantic.arguments} />
        <DetailValue label={m({ key: 'sessionReading.fullResult', params: {} })} value={semantic.result} />
        {invocation ? <RemainderFields data={invocation} consumed={['server', 'tool', 'arguments']} /> : null}
        <RemainderFields data={semantic.data} consumed={['type', 'call_id', 'invocation', 'duration', 'result']} />
      </article>
    );
  }

  if (semantic.type === 'token_usage') {
    const input = numberValue(semantic.lastUsage, 'input_tokens');
    const cached = numberValue(semantic.lastUsage, 'cached_input_tokens');
    const output = numberValue(semantic.lastUsage, 'output_tokens');
    const total = numberValue(semantic.lastUsage, 'total_tokens');
    const contextPercent =
      input !== null && semantic.modelContextWindow && semantic.modelContextWindow > 0
        ? `${((input / semantic.modelContextWindow) * 100).toFixed(1)}%`
        : null;
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader title={m({ key: 'sessionReading.tokenUpdate', params: {} })} timestamp={item.timestamp} />
        <FactGrid
          facts={{
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            total_tokens: total,
            context_usage: contextPercent,
          }}
        />
        <DetailValue
          label={m({ key: 'sessionReading.cumulativeUsage', params: {} })}
          value={{
            total_token_usage: semantic.totalUsage,
            model_context_window: semantic.modelContextWindow,
            rate_limits: semantic.rateLimits,
          }}
        />
        <DetailValue label={m({ key: 'sessionReading.fullUsage', params: {} })} value={semantic.data.info} />
        <RemainderFields data={semantic.data} consumed={['type', 'info', 'rate_limits']} />
      </article>
    );
  }

  if (semantic.type === 'turn_completed') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader
          title={m({ key: 'sessionReading.turnCompleted', params: {} })}
          timestamp={item.timestamp}
          status="success"
        />
        <FactGrid
          facts={{
            duration_ms: semantic.durationMs,
            time_to_first_token_ms: semantic.timeToFirstTokenMs,
            completed_at: semantic.completedAt,
            turn_id: semantic.turnId,
          }}
        />
        {semantic.lastAgentMessage ? (
          <Disclosure
            className="mt-2"
            summaryClassName="w-fit text-caption text-text-muted hover:text-text"
            summary={m({ key: 'sessionReading.finalReply', params: {} })}
          >
            <p className="mt-2 whitespace-pre-wrap rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-3 text-body text-text">
              {semantic.lastAgentMessage}
            </p>
          </Disclosure>
        ) : null}
        <RemainderFields
          data={semantic.data}
          consumed={['type', 'turn_id', 'last_agent_message', 'completed_at', 'duration_ms', 'time_to_first_token_ms']}
        />
      </article>
    );
  }

  if (semantic.type === 'thread_settings') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader title={m({ key: 'sessionReading.threadSettings', params: {} })} timestamp={item.timestamp} />
        <FactGrid
          facts={{
            model: semantic.model,
            model_provider: semantic.modelProvider,
            reasoning_effort: semantic.reasoningEffort,
            collaboration_mode: knownSessionEnum(semantic.collaborationMode, 'mode', m),
            approval_policy: knownSessionEnum(semantic.approvalPolicy, 'approval', m),
            approvals_reviewer: semantic.approvalsReviewer,
            permission_profile: semantic.permissionProfile,
            cwd: semantic.cwd,
            personality: semantic.personality,
          }}
        />
        <DetailValue
          label={m({ key: 'sessionReading.fullThreadSettings', params: {} })}
          value={semantic.data.thread_settings}
        />
        <RemainderFields data={semantic.data} consumed={['type', 'thread_settings']} />
      </article>
    );
  }

  if (semantic.type === 'context_compacted') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader title={m({ key: 'sessionReading.contextCompacted', params: {} })} timestamp={item.timestamp} />
        <p className="mt-1 text-caption text-text-muted">
          {m({ key: 'sessionReading.contextCompactedHint', params: {} })}
        </p>
        <RemainderFields data={semantic.data} consumed={['type']} />
      </article>
    );
  }

  if (semantic.type === 'patch_applied') {
    const status: ExecutionStatus =
      semantic.success === true ? 'success' : semantic.success === false ? 'failure' : 'unknown';
    const changedFiles = semantic.changes ? Object.keys(semantic.changes) : [];
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader
          title={m({ key: 'sessionReading.patchApplied', params: {} })}
          timestamp={item.timestamp}
          status={status}
        />
        <FactGrid
          facts={{
            status: semantic.status,
            changed_files: changedFiles.length,
            call_id: semantic.callId,
            turn_id: semantic.turnId,
          }}
        />
        <DetailValue
          label={m({ key: 'sessionReading.changedFiles', params: { n: changedFiles.length } })}
          value={semantic.changes}
        />
        <DetailValue label={m({ key: 'sessionReading.stdout', params: {} })} value={semantic.stdout} />
        <DetailValue label={m({ key: 'sessionReading.stderr', params: {} })} value={semantic.stderr} />
        <RemainderFields
          data={semantic.data}
          consumed={['type', 'call_id', 'turn_id', 'stdout', 'stderr', 'success', 'status', 'changes']}
        />
      </article>
    );
  }

  if (semantic.type === 'web_search_completed') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader title={m({ key: 'sessionReading.searchCompleted', params: {} })} timestamp={item.timestamp} />
        <FactGrid facts={{ query: semantic.query, call_id: semantic.callId }} />
        <DetailValue label={m({ key: 'sessionReading.searchAction', params: {} })} value={semantic.action} />
        <RemainderFields data={semantic.data} consumed={['type', 'call_id', 'query', 'action']} />
      </article>
    );
  }

  if (semantic.type === 'session_metadata') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader title={m({ key: 'sessionReading.sessionMetadata', params: {} })} timestamp={item.timestamp} />
        <FactGrid
          facts={{
            session_id: semantic.sessionId,
            originator: semantic.originator,
            source: semantic.source,
            cli_version: semantic.cliVersion,
            model_provider: semantic.modelProvider,
            history_mode: semantic.historyMode,
            cwd: semantic.cwd,
          }}
        />
        <DetailValue label={m({ key: 'sessionReading.contextWindow', params: {} })} value={semantic.contextWindow} />
        <DetailValue
          label={m({ key: 'sessionReading.baseInstructions', params: {} })}
          value={semantic.baseInstructions}
        />
        <RemainderFields
          data={semantic.data}
          consumed={[
            'session_id',
            'id',
            'timestamp',
            'cwd',
            'originator',
            'cli_version',
            'source',
            'model_provider',
            'base_instructions',
            'history_mode',
            'context_window',
          ]}
        />
      </article>
    );
  }

  if (semantic.type === 'world_state') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader
          title={
            semantic.full
              ? m({ key: 'sessionReading.environmentFull', params: {} })
              : m({ key: 'sessionReading.environmentDelta', params: {} })
          }
          timestamp={item.timestamp}
        />
        <DetailValue label={m({ key: 'sessionReading.environmentState', params: {} })} value={semantic.state} />
        <RemainderFields data={semantic.data} consumed={['full', 'state']} />
      </article>
    );
  }

  if (semantic.type === 'compaction_snapshot') {
    return (
      <article className="rounded-md bg-hover p-3">
        <EventHeader title={m({ key: 'sessionReading.compactionSnapshot', params: {} })} timestamp={item.timestamp} />
        <FactGrid
          facts={{
            window_id: semantic.windowId,
            history_items: semantic.replacementHistory.length,
            encrypted_content: semantic.hasEncryptedContent,
          }}
        />
        {semantic.message ? <p className="mt-2 whitespace-pre-wrap text-body text-text">{semantic.message}</p> : null}
        <DetailValue
          label={m({ key: 'sessionReading.replacementHistory', params: { n: semantic.replacementHistory.length } })}
          value={semantic.replacementHistory}
        />
        <RemainderFields
          data={semantic.data}
          consumed={['message', 'replacement_history', 'window_id', 'encrypted_content']}
        />
      </article>
    );
  }

  if (semantic.type === 'prompt_context') {
    return (
      <article className="rounded-md bg-hover p-3">
        <h3 className="font-semibold text-text">{m({ key: 'sessionReading.configSummary', params: {} })}</h3>
        <p className="mt-1 text-caption text-text-muted">
          {m({ key: 'sessionReading.role', params: { role: semantic.role } })}
        </p>
        <div className="mt-2 flex flex-col gap-2">
          {semantic.sections.map((section, index) => (
            <Disclosure
              key={`${section.kind}-${index}`}
              className="rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-3 py-2"
              summaryClassName="flex-wrap gap-x-[8px] text-body text-text"
              summary={
                <>
                  <span className="font-semibold">{legacy(section.titleMessage, section.title)}</span>
                  <span className="text-caption text-text-muted">{promptSummary(section, m)}</span>
                </>
              }
            >
              <div className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-sm bg-surface p-3 text-caption leading-relaxed text-text-muted">
                {section.text}
              </div>
            </Disclosure>
          ))}
          {semantic.sections.length === 0 ? (
            <div className="py-2">
              <div className="text-caption font-semibold text-text-muted">
                {m({ key: 'sessionReading.unmappedMessage', params: {} })}
              </div>
              <div className="mt-1">
                <SemanticValueView
                  value={projection.project(item.raw ?? m({ key: 'sessionReading.noReadableContent', params: {} }))}
                />
              </div>
            </div>
          ) : null}
        </div>
      </article>
    );
  }

  if (semantic.type === 'environment_context') {
    const facts = {
      role: semantic.role,
      cwd: semantic.cwd,
      shell: semantic.shell,
      current_date: semantic.currentDate,
      timezone: semantic.timezone,
      workspace_roots: semantic.workspaceRoots,
      permission_profile: semantic.permissionProfile,
      file_system: semantic.fileSystem,
    };
    return (
      <article className="rounded-md bg-hover p-3">
        <h3 className="font-semibold text-text">{m({ key: 'sessionReading.environment', params: {} })}</h3>
        <div className="mt-2">
          <SemanticValueView value={projection.project(facts)} compact />
        </div>
      </article>
    );
  }

  if (semantic.type === 'turn_context') {
    const facts = {
      turn_id: semantic.turnId,
      model: semantic.model,
      reasoning_effort: semantic.reasoningEffort,
      collaboration_mode: knownSessionEnum(semantic.collaborationMode, 'mode', m),
      collaboration_config: semantic.data.collaboration_mode,
      cwd: semantic.cwd,
      workspace_roots: semantic.workspaceRoots,
      current_date: semantic.currentDate,
      timezone: semantic.timezone,
      approval_policy: knownSessionEnum(semantic.approvalPolicy, 'approval', m),
      sandbox_policy: knownSandboxPolicy(semantic.sandboxPolicy, m),
      permission_profile: semantic.permissionProfile,
      realtime_active: semantic.realtimeActive,
      summary_mode: semantic.summaryMode,
    };
    return (
      <article className="rounded-md bg-hover p-3">
        <h3 className="font-semibold text-text">{m({ key: 'sessionReading.turnContext', params: {} })}</h3>
        <div className="mt-2">
          <SemanticValueView value={projection.project(facts)} compact />
        </div>
        <RemainderFields
          data={semantic.data}
          consumed={[
            'turn_id',
            'model',
            'collaboration_mode',
            'cwd',
            'workspace_roots',
            'current_date',
            'timezone',
            'approval_policy',
            'sandbox_policy',
            'permission_profile',
            'realtime_active',
            'summary',
          ]}
        />
      </article>
    );
  }

  return (
    <article className="rounded-md bg-hover p-3">
      <h3 className="font-semibold text-text">
        {semantic.type === 'unknown'
          ? m({ key: 'sessionReading.unmappedRecordType', params: { type: semantic.recordType } })
          : m({ key: 'sessionReading.messageContext', params: {} })}
      </h3>
      <div className="mt-2">
        <SemanticValueView value={projection.project(semantic.type === 'unknown' ? semantic.data : semantic)} />
      </div>
    </article>
  );
}

type FailureSource = 'outer' | 'nested' | 'reported';

export interface TechnicalCall {
  key: string;
  name: string;
  timestamp: string | null;
  arguments: unknown;
  result: unknown;
  status: ExecutionStatus;
  failureSource: FailureSource | null;
  needsReview: boolean;
  durationMs: number | null;
  sourceItem: TranscriptItemView | null;
  providerDetails: Record<string, unknown> | null;
  mcp: { server: string | null; tool: string | null } | null;
}

function parseToolArguments(item: TranscriptItemView): unknown {
  if (item.tool?.argumentsValue !== undefined) return item.tool.argumentsValue;
  const text = item.tool?.arguments ?? '';
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function technicalCalls(items: TranscriptItemView[], m: MessageRenderer): TechnicalCall[] {
  const calls = new Map<string, TechnicalCall>();
  for (const [index, item] of items.entries()) {
    if (item.kind === 'tool_call' && item.tool) {
      const status = toolCallStatus(item.tool);
      const failureSource: FailureSource | null =
        status !== 'failure'
          ? null
          : outerExecutionStatus(item.tool.output, item.tool.outputValue) === 'failure'
            ? 'outer'
            : 'nested';
      const key = transcriptCallIdentity(item, `tool-${index}`);
      const result = item.tool.outputValue ?? item.tool.output;
      calls.set(key, {
        key,
        name: item.tool.name,
        timestamp: item.timestamp,
        arguments: parseToolArguments(item),
        result,
        status,
        failureSource,
        needsReview:
          status === 'unknown' && item.tool.output !== null
            ? Boolean(firstErrorText(item.tool.outputValue ?? item.tool.output))
            : false,
        durationMs: item.tool.durationMs ?? stdinWaitDuration(item.tool.name, result),
        sourceItem: item,
        providerDetails: null,
        mcp: null,
      });
      continue;
    }
    if (item.semantic?.type === 'mcp_tool_completed') {
      const key = transcriptCallIdentity(item, `mcp-${index}`);
      const existing = calls.get(key);
      const invocation = record(item.semantic.data.invocation);
      const providerDetails = {
        invocation: invocation ? remainingFields(invocation, ['server', 'tool', 'arguments']) : null,
        record: remainingFields(item.semantic.data, ['type', 'call_id', 'invocation', 'duration', 'result']),
      };
      if (existing) {
        const status =
          item.semantic.status === 'failure' || existing.status === 'unknown' ? item.semantic.status : existing.status;
        calls.set(key, {
          ...existing,
          durationMs: item.semantic.durationMs ?? existing.durationMs,
          status,
          failureSource: status === 'failure' ? (existing.failureSource ?? 'reported') : null,
          needsReview: status === 'unknown' && existing.needsReview,
          result: existing.result ?? item.semantic.result,
          providerDetails,
          mcp: { server: item.semantic.server, tool: item.semantic.tool },
        });
      } else {
        calls.set(key, {
          key,
          name: item.semantic.tool ?? m({ key: 'sessionReading.unknownTool', params: {} }),
          mcp: { server: item.semantic.server, tool: item.semantic.tool },
          timestamp: item.timestamp,
          arguments: item.semantic.arguments,
          result: item.semantic.result,
          status: item.semantic.status,
          failureSource: item.semantic.status === 'failure' ? 'reported' : null,
          needsReview: false,
          durationMs: item.semantic.durationMs,
          sourceItem: null,
          providerDetails,
        });
      }
    }
  }
  return [...calls.values()];
}

export function traceClock(timestamp: string | null): string {
  if (!timestamp) return '';
  const date = parseRuntimeTimestamp(timestamp);
  return date ? clockText(date, true) : timestamp;
}

function callStatusLabel(call: TechnicalCall, m: MessageRenderer): { text: string; className: string } {
  if (call.status === 'success')
    return { text: m({ key: 'sessions.reader.trace.returned', params: {} }), className: 'text-text-muted' };
  if (call.status === 'failure')
    return { text: m({ key: 'sessionReading.failure', params: {} }), className: 'text-danger-text' };
  return call.result === null
    ? { text: m({ key: 'sessionReading.resultUnrecorded', params: {} }), className: 'text-text-muted' }
    : { text: m({ key: 'sessionReading.statusUnknown', params: {} }), className: 'text-text-muted' };
}

function callFailureText(call: TechnicalCall, m: MessageRenderer): string | null {
  if (call.status !== 'failure' && !call.needsReview) return null;
  const nested = collectNestedFailures(call.result, [], m);
  return nested[0]?.message ?? firstErrorText(call.result) ?? (typeof call.result === 'string' ? call.result : null);
}

function callVerdict(call: TechnicalCall, m: MessageRenderer, drawer = false): string | null {
  if (call.failureSource === 'outer') return m({ key: 'sessionReading.outerFailure', params: {} });
  if (call.failureSource === 'nested') {
    const n =
      collectNestedFailures(call.result, [], m).length ||
      (call.sourceItem?.tool ? scriptSubcallFailures(call.sourceItem.tool) : 0);
    return n > 0
      ? m({ key: 'sessionReading.nestedFailures', params: { n } })
      : m({ key: 'sessionReading.callFailedReturned', params: {} });
  }
  if (call.failureSource === 'reported')
    return m({ key: drawer ? 'sessionReading.callFailedReturned' : 'sessionReading.callFailed', params: {} });
  if (call.needsReview) return m({ key: 'sessionReading.unstructuredFailure', params: {} });
  return null;
}

const CALL_BODY = `flex min-w-0 flex-col gap-[10px] px-[12px] ${TRACE_BODY_INSET}`;
const DRAWER_BODY = `flex min-w-0 flex-col gap-[10px] px-[12px] ${DRAWER_BODY_INSET}`;

export function CallFailure({ call, drawer = false }: { call: TechnicalCall; drawer?: boolean }) {
  const m = useMessage();
  const verdict = callVerdict(call, m, drawer);
  const failure = callFailureText(call, m);
  if (!verdict && !failure) return null;
  return (
    <div className={drawer ? 'flex min-w-0 flex-col gap-[10px]' : `${CALL_BODY} pb-[9px]`} data-call-failure>
      {verdict ? (
        <p
          className={`text-[12px] leading-[16px] ${call.status === 'failure' ? 'text-danger-text' : 'text-text-secondary'}`}
        >
          {verdict}
        </p>
      ) : null}
      {failure ? (
        <pre
          className={`max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm px-[12px] py-[10px] font-mono text-[12px] leading-[20px] ${
            call.status === 'failure'
              ? 'bg-danger-soft text-danger-text'
              : 'bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] text-text-secondary'
          }`}
        >
          {failure}
        </pre>
      ) : null}
    </div>
  );
}

export function RawPayload({ label, value }: { label: string; value: unknown }) {
  return (
    <section className="flex min-w-0 flex-col gap-[6px]">
      <h4 className="text-[12px] font-semibold leading-[16px] text-text-secondary">{label}</h4>
      <pre className="max-h-96 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-border bg-canvas px-[12px] py-[10px] font-mono text-[13px] leading-[18px] text-text-muted dark:bg-inset">
        {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
      </pre>
    </section>
  );
}

function TechnicalCallRow({ call, drawer = false }: { call: TechnicalCall; drawer?: boolean }) {
  const m = useMessage();
  const [format, setFormat] = useState<'structured' | 'raw'>('structured');
  const view = toolView({
    name: call.name,
    arguments: call.arguments,
    result: call.result,
    status: call.status,
    durationMs: call.durationMs,
    mcp: call.mcp,
  });
  const Icon = TOOL_ICONS[view.kind];
  const action = toolActionLabel(view, m);
  const statusView = callStatusLabel(call, m);
  const result = call.result === null ? null : toolResultText(view, call.status, m);
  const duration = durationText(call.durationMs ?? (view.kind === 'command' ? view.durationMs : null), m);
  const subcallFailuresOnly =
    view.kind === 'script' && view.failures > 0 && collectNestedFailures(call.result, [], m).length === 0;
  const showDiagnosis =
    call.sourceItem &&
    !subcallFailuresOnly &&
    (call.status === 'failure' || call.needsReview || Boolean(firstErrorText(call.result)));
  const failed = call.status === 'failure';
  const drawerResult =
    failed && !result?.danger
      ? { text: statusView.text, danger: true }
      : result
        ? result
        : {
            text: call.status === 'success' ? m({ key: 'sessionReading.callCompleted', params: {} }) : statusView.text,
            danger: false,
          };
  const payload = (
    <>
      {format === 'structured' ? (
        <ToolCallBody view={view} status={call.status} />
      ) : (
        <>
          <RawPayload label={m({ key: 'sessions.reader.trace.callArguments', params: {} })} value={call.arguments} />
          {call.result === null ? (
            <p className="text-[13px] text-text-secondary">
              {m({ key: 'sessionReading.resultUnrecorded', params: {} })}
            </p>
          ) : (
            <RawPayload label={m({ key: 'sessions.reader.trace.callResult', params: {} })} value={call.result} />
          )}
        </>
      )}
    </>
  );
  const extras = (
    <>
      {showDiagnosis && call.sourceItem ? <ToolCallCard item={call.sourceItem} /> : null}
      {call.providerDetails && Object.values(call.providerDetails).some((value) => value !== null) ? (
        <Disclosure
          className="min-w-0"
          summaryClassName="w-fit gap-[4px] text-[12px] leading-[16px] text-text-muted hover:text-text"
          summary={m({ key: 'sessionReading.providerFields', params: {} })}
        >
          <pre className="mt-[6px] max-h-96 min-w-0 overflow-auto whitespace-pre rounded-sm border border-border bg-canvas px-[12px] py-[10px] font-mono text-[13px] leading-[18px] text-text-secondary dark:bg-inset">
            {prettyValue(call.providerDetails)}
          </pre>
        </Disclosure>
      ) : null}
      <div
        className="flex gap-[16px]"
        role="group"
        aria-label={m({ key: 'sessionReading.traceFormat', params: { name: call.name } })}
      >
        {(['structured', 'raw'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={format === mode}
            onClick={(event) => {
              event.preventDefault();
              setFormat(mode);
            }}
            className={`text-[12px] leading-[16px] ${
              format === mode ? 'font-semibold text-text' : 'text-accent-text hover:underline'
            }`}
          >
            {mode === 'structured'
              ? m({ key: 'sessionReading.structured', params: {} })
              : m({ key: 'sessionReading.raw', params: {} })}
          </button>
        ))}
      </div>
    </>
  );
  return (
    <details
      data-trace-call-id={call.key}
      data-tool-kind={view.kind}
      className="group min-w-0 rounded-sm open:bg-inset open:shadow-[inset_0_0_0_1px_var(--inset-border)]"
    >
      {drawer ? (
        <summary className={DRAWER_ROW}>
          <DrawerRowCells
            time={traceClock(call.timestamp)}
            label={action}
            content={<ToolObject view={view} wrap />}
            result={drawerResult.text}
            danger={drawerResult.danger}
            duration={duration}
          />
        </summary>
      ) : (
        <summary className={CALL_ROW_SUMMARY} title={call.name}>
          <time className={TRACE_TIME}>{traceClock(call.timestamp)}</time>
          <span className={TRACE_ICON}>
            <Icon size={14} className="text-text-secondary" role="img" aria-label={action} />
          </span>
          <span className={`${TRACE_ACTION} text-text-secondary`}>{action}</span>
          <span className="flex min-w-0 flex-1 items-baseline">
            <ToolObject view={view} />
          </span>
          <span className="flex shrink-0 items-center justify-end gap-[8px] text-meta tabular-nums md:w-[140px]">
            <span className={result ? (result.danger ? 'text-danger-text' : 'text-text-muted') : statusView.className}>
              {result ? result.text : statusView.text}
            </span>
            <span className="hidden shrink-0 text-right text-text-muted sm:block">{duration}</span>
            <StatusIcon status={call.status} />
          </span>
          <DetailsChevron />
        </summary>
      )}
      <div className={drawer ? `${DRAWER_BODY} pb-[14px]` : `${CALL_BODY} pb-[14px]`}>
        {drawer ? <CallFailure call={call} drawer /> : null}
        {drawer && call.status === 'failure' ? null : payload}
        {drawer ? (
          <Disclosure
            className="min-w-0"
            summaryClassName="w-fit gap-[4px] text-[12px] leading-[16px] text-text-muted hover:text-text"
            summary={m({ key: 'sessionReading.showArgumentsAndRaw', params: {} })}
          >
            <div className="mt-[10px] flex min-w-0 flex-col gap-[10px]">
              {call.status === 'failure' ? payload : null}
              {extras}
            </div>
          </Disclosure>
        ) : (
          extras
        )}
      </div>
    </details>
  );
}

const CALL_ROW_SUMMARY =
  'flex min-w-0 cursor-pointer list-none items-center gap-[12px] rounded-sm px-[12px] py-[9px] text-row hover:bg-hover [&::-webkit-details-marker]:hidden';

export function internalRecord(row: DrawerOutboundMsg, m: MessageRenderer): { label: string; value: unknown } {
  let value: unknown = row.content;
  try {
    value = JSON.parse(row.content) as unknown;
  } catch {}
  const valueRecord = record(value);
  const op = typeof valueRecord?.op === 'string' ? valueRecord.op : null;
  const opLabels: Record<string, string> = {
    'complete-trace': m({ key: 'sessionReading.completeTrace', params: {} }),
    'record-usage': m({ key: 'sessionReading.recordUsage', params: {} }),
    'add-fragment-if-new': m({ key: 'sessionReading.addFragment', params: {} }),
    'add-fragment': m({ key: 'sessionReading.addFragment', params: {} }),
    'add-event': m({ key: 'sessionReading.addEvent', params: {} }),
    'add-observation': m({ key: 'sessionReading.addObservation', params: {} }),
    'link-entities': m({ key: 'sessionReading.linkEntities', params: {} }),
  };
  return {
    label: op
      ? (opLabels[op] ?? op)
      : row.kind === 'chat' || row.kind === 'chat-sdk'
        ? m({ key: 'sessionReading.structuredMessage', params: {} })
        : row.kind,
    value,
  };
}

function traceLabel(item: TranscriptItemView, m: MessageRenderer): string {
  if (item.kind === 'user_message') return 'message_envelope';
  if (item.kind === 'agent_message') return 'agent_message';
  const semantic = item.semantic;
  if (!semantic) return m({ key: 'sessionReading.unmappedRecord', params: {} });
  return semantic.type === 'unknown' ? semantic.recordType : semantic.type;
}

export function traceSummary(item: TranscriptItemView, m: MessageRenderer): string {
  const semantic = item.semantic;
  if (semantic?.type === 'turn_context')
    return m({
      key: 'sessionReading.modelCwd',
      params: {
        model: semantic.model ?? m({ key: 'sessionReading.unknown', params: {} }),
        cwd: semantic.cwd ?? m({ key: 'sessionReading.cwdUnknown', params: {} }),
      },
    });
  if (semantic?.type === 'turn_started')
    return m({
      key: 'sessionReading.contextSize',
      params: {
        value:
          semantic.modelContextWindow === null
            ? m({ key: 'sessionReading.unknown', params: {} })
            : String(semantic.modelContextWindow),
      },
    });
  if (semantic?.type === 'token_usage') {
    const input = numberValue(semantic.lastUsage, 'input_tokens');
    const cached = numberValue(semantic.lastUsage, 'cached_input_tokens');
    const output = numberValue(semantic.lastUsage, 'output_tokens');
    const unknown = m({ key: 'sessionReading.unknown', params: {} });
    return m({
      key: 'sessionReading.tokenSummary',
      params: {
        input: input === null ? unknown : String(Math.max(0, input - (cached ?? 0))),
        cached: cached === null ? unknown : String(cached),
        output: output === null ? unknown : String(output),
      },
    });
  }
  if (semantic?.type === 'turn_completed') {
    return semantic.durationMs === null
      ? m({ key: 'sessionReading.durationUnknown', params: {} })
      : m({ key: 'sessionReading.duration', params: { value: (semantic.durationMs / 1000).toFixed(1) } });
  }
  if (semantic?.type === 'message_envelope') {
    if (semantic.sender && semantic.source)
      return m({
        key: 'sessionReading.senderFromSource',
        params: { sender: semantic.sender, source: semantic.source },
      });
    return semantic.sender ?? semantic.source ?? m({ key: 'sessionReading.sourceUnknown', params: {} });
  }
  if (semantic?.type === 'model_request')
    return m({
      key: 'sessionReading.modelRequestSummary',
      params: {
        model: semantic.model ?? m({ key: 'sessionReading.unknown', params: {} }),
        count: semantic.messageCount,
      },
    });
  if (semantic?.type === 'model_request_shape')
    return m({
      key: 'sessionReading.modelShapeSummary',
      params: { size: `${(semantic.systemBytes / 1024).toFixed(1)} KB`, count: semantic.toolNames.length },
    });
  if (semantic?.type === 'model_request_message') {
    const line = semantic.text.split('\n').find((part) => part.trim().length > 0) ?? '';
    return [semantic.role, line.length > 90 ? `${line.slice(0, 90)}…` : line].filter(Boolean).join(' ');
  }
  if (semantic?.type === 'model_retry') return retryText(item, m);
  if (item.text) return item.text.length > 90 ? `${item.text.slice(0, 90)}…` : item.text;
  return m({ key: 'sessionReading.expandEvidence', params: {} });
}

export function traceKindLabel(item: TranscriptItemView, m: MessageRenderer): string {
  if (item.kind === 'user_message') return m({ key: 'sessionReading.userMessage', params: {} });
  if (item.kind === 'agent_message') return m({ key: 'sessionReading.agentMessage', params: {} });
  const semantic = item.semantic;
  if (!semantic) return m({ key: 'sessionReading.unmappedRecord', params: {} });
  switch (semantic.type) {
    case 'reasoning_summary':
      return m({ key: 'sessionReading.reasoningSummary', params: {} });
    case 'turn_context':
      return m({ key: 'sessionReading.turnContext', params: {} });
    case 'turn_started':
      return m({ key: 'sessionReading.turnStarted', params: {} });
    case 'token_usage':
      return m({ key: 'sessionReading.tokenUpdate', params: {} });
    case 'turn_completed':
      return m({ key: 'sessionReading.turnCompleted', params: {} });
    case 'thread_settings':
      return m({ key: 'sessionReading.threadSettings', params: {} });
    case 'context_compacted':
      return m({ key: 'sessionReading.contextCompacted', params: {} });
    case 'patch_applied':
      return m({ key: 'sessionReading.patchApplied', params: {} });
    case 'web_search_completed':
      return m({ key: 'sessionReading.searchCompleted', params: {} });
    case 'session_metadata':
      return m({ key: 'sessionReading.sessionMetadata', params: {} });
    case 'world_state':
      return m({ key: 'sessionReading.environmentState', params: {} });
    case 'compaction_snapshot':
      return m({ key: 'sessionReading.compactionSnapshot', params: {} });
    case 'prompt_context':
      return semantic.sections.length > 0
        ? [
            ...new Set(
              semantic.sections.map((section) => (section.titleMessage ? m(section.titleMessage) : section.title)),
            ),
          ].join(m({ key: 'sessionReading.listSeparator', params: {} }))
        : m({ key: 'sessionReading.configSummary', params: {} });
    case 'environment_context':
      return m({ key: 'sessionReading.environment', params: {} });
    case 'message_envelope':
      return m({ key: 'sessionReading.userMessage', params: {} });
    case 'model_request':
      return m({ key: 'sessionReading.modelRequest', params: {} });
    case 'model_request_shape':
      return m({ key: 'sessionReading.modelShape', params: {} });
    case 'model_request_message':
      return m({ key: 'sessionReading.modelMessage', params: {} });
    case 'model_retry':
      return m({ key: 'sessionTurns.process.retry', params: {} });
    case 'unknown':
      return isApiRequestRecord(semantic.recordType)
        ? m({ key: 'sessionReading.apiRequest', params: {} })
        : traceLabel(item, m);
    default:
      return traceLabel(item, m);
  }
}

function isApiRequestRecord(recordType: string): boolean {
  return recordType.replace(/^system\./, '').replace(/_/g, '-') === 'api-request';
}

export function traceIcon(item: TranscriptItemView): LucideIcon {
  if (item.kind === 'user_message' || item.kind === 'agent_message') return MessageSquare;
  switch (item.semantic?.type) {
    case 'reasoning_summary':
      return Brain;
    case 'message_envelope':
      return MessageSquare;
    case 'turn_context':
    case 'turn_started':
    case 'thread_settings':
    case 'environment_context':
    case 'world_state':
    case 'session_metadata':
      return Settings2;
    case 'token_usage':
      return Receipt;
    case 'prompt_context':
      return Shield;
    case 'turn_completed':
      return Flag;
    case 'context_compacted':
    case 'compaction_snapshot':
      return Shrink;
    case 'patch_applied':
      return PenLine;
    case 'web_search_completed':
      return Search;
    case 'model_retry':
      return RefreshCw;
    default:
      return FileText;
  }
}

function TraceGridRow({
  timestamp,
  icon: Icon,
  label,
  gist,
  kind,
  children,
  drawer = false,
}: {
  timestamp: string | null;
  icon: LucideIcon;
  label: string;
  gist: string;
  kind: string;
  children: ReactNode;
  drawer?: boolean;
}) {
  if (drawer)
    return (
      <details
        className="group min-w-0 rounded-sm open:bg-inset open:shadow-[inset_0_0_0_1px_var(--inset-border)]"
        data-trace-record={kind}
      >
        <summary className={DRAWER_ROW}>
          <DrawerRowCells
            time={traceClock(timestamp)}
            label={label}
            content={<span className="text-text-muted">{gist}</span>}
          />
        </summary>
        <div className={`${DRAWER_BODY} pb-[14px]`}>{children}</div>
      </details>
    );
  return (
    <details
      className="group min-w-0 rounded-sm open:bg-inset open:shadow-[inset_0_0_0_1px_var(--inset-border)]"
      data-trace-record={kind}
    >
      <summary className={CALL_ROW_SUMMARY} title={label}>
        <time className={TRACE_TIME}>{traceClock(timestamp)}</time>
        <span className={TRACE_ICON}>
          <Icon size={14} className="text-text-muted" role="img" aria-label={label} />
        </span>
        <span className={`${TRACE_ACTION} text-text-muted`}>{label}</span>
        <span className="min-w-0 flex-1 truncate text-text-muted">{gist}</span>
        <DetailsChevron />
      </summary>
      <div className={`${CALL_BODY} pb-[14px]`}>{children}</div>
    </details>
  );
}

function TraceItemRow({ item, drawer }: { item: TranscriptItemView; drawer: boolean }) {
  const m = useMessage();
  return (
    <TraceGridRow
      drawer={drawer}
      timestamp={item.timestamp}
      icon={traceIcon(item)}
      label={traceKindLabel(item, m)}
      gist={traceSummary(item, m)}
      kind={item.semantic?.type ?? item.kind}
    >
      {item.kind === 'user_message' || item.kind === 'agent_message' ? (
        <MessageEvidence item={item} />
      ) : (
        <SemanticRecordCard item={item} />
      )}
    </TraceGridRow>
  );
}

function InternalTraceRow({ row, drawer }: { row: DrawerOutboundMsg; drawer: boolean }) {
  const projection = useSemanticProjection();
  const m = useMessage();
  const evidence = internalRecord(row, m);
  return (
    <TraceGridRow
      timestamp={row.timestamp}
      icon={Send}
      label={evidence.label}
      gist={m({ key: 'sessionReading.internalOutbound', params: {} })}
      kind="internal"
      drawer={drawer}
    >
      <div className="max-h-96 max-w-full overflow-auto rounded-sm border border-border bg-surface p-[12px]">
        <SemanticValueView value={projection.project(evidence.value)} />
      </div>
    </TraceGridRow>
  );
}

const FOOTER_LABELS = 3;
const FOOTER_ROW = 'flex min-h-[36px] flex-wrap items-center gap-x-[12px] gap-y-[4px] px-[12px] py-[9px] text-meta';
const TOGGLE_LINK = 'inline-flex items-center gap-[4px] font-medium text-text-secondary hover:text-text';

export function TranscriptView({
  data,
  internalRows = [],
  showAll = false,
  drawer = false,
}: {
  data: SessionTranscriptData;
  internalRows?: DrawerOutboundMsg[];
  showAll?: boolean;
  drawer?: boolean;
}) {
  const m = useMessage();
  const [showOthers, setShowOthers] = useState(showAll);
  const calls = technicalCalls(data.items, m);
  const callIds = new Set(calls.map((call) => call.key));
  const evidenceItems = data.items.filter((item, index) => {
    if (item.kind === 'tool_call') return false;
    if (item.semantic?.type !== 'mcp_tool_completed') return true;
    return !callIds.has(transcriptCallIdentity(item, `mcp-${index}`));
  });
  const timestamp = (value: string | null): number => {
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
  };
  const callEntries = calls.map((call) => ({ kind: 'call' as const, timestamp: call.timestamp, call }));
  const otherEntries = [
    ...evidenceItems.map((item) => ({ kind: 'item' as const, timestamp: item.timestamp, item })),
    ...internalRows.map((row) => ({ kind: 'internal' as const, timestamp: row.timestamp, row })),
  ];
  const foldable = otherEntries.length > 0;
  const othersFolded = foldable && !showOthers;
  const rawVisible = !othersFolded;
  const timeline = [...callEntries, ...(rawVisible ? otherEntries : [])].sort(
    (a, b) => timestamp(a.timestamp) - timestamp(b.timestamp),
  );
  const otherLabels = [
    ...new Set(
      otherEntries.map((entry) =>
        entry.kind === 'item' ? traceKindLabel(entry.item, m) : internalRecord(entry.row, m).label,
      ),
    ),
  ];
  const footerLabels =
    otherLabels.slice(0, FOOTER_LABELS).join(m({ key: 'sessionReading.listSeparator', params: {} })) +
    (otherLabels.length > FOOTER_LABELS ? '…' : '');
  const hasEncryptedNote = !drawer && data.skipped.encryptedReasoning > 0;

  return (
    <div
      className={
        drawer ? 'flex min-w-0 flex-col' : 'flex min-w-0 flex-col rounded-md border border-border bg-surface p-[4px]'
      }
      data-technical-ledger
      data-conversation-trace
    >
      {hasEncryptedNote ? (
        <Notice tone="info" className="mb-[2px]" data-encrypted-reasoning-note="">
          {m({ key: 'sessionReading.encryptedReasoning', params: { n: data.skipped.encryptedReasoning } })}
        </Notice>
      ) : null}
      {timeline.length > 0 ? (
        <ol
          className="flex min-w-0 flex-col gap-[2px]"
          aria-label={m({ key: 'sessions.reader.trace.timelineAria', params: {} })}
        >
          {timeline.map((entry, index) => (
            <li key={`${entry.kind}-${index}`} data-trace-entry>
              {entry.kind === 'call' ? (
                <>
                  <TechnicalCallRow call={entry.call} drawer={drawer} />
                  {drawer ? null : <CallFailure call={entry.call} />}
                </>
              ) : null}
              {entry.kind === 'item' ? <TraceItemRow item={entry.item} drawer={drawer} /> : null}
              {entry.kind === 'internal' ? <InternalTraceRow row={entry.row} drawer={drawer} /> : null}
            </li>
          ))}
        </ol>
      ) : !othersFolded ? (
        <p className="px-[12px] py-[9px] text-row text-text-muted">
          {m({ key: 'sessions.reader.trace.noTrace', params: {} })}
        </p>
      ) : null}
      {foldable && !drawer ? (
        <div className={FOOTER_ROW} data-trace-footer>
          <span className="min-w-0 text-text-muted">
            {m({ key: 'sessionReading.otherEntries', params: { n: otherEntries.length, labels: footerLabels } })}
          </span>
          <button
            type="button"
            aria-expanded={!othersFolded}
            onClick={() => setShowOthers((value) => !value)}
            className={TOGGLE_LINK}
            data-other-entries-toggle
          >
            {othersFolded
              ? m({ key: 'sessionReading.expandOthers', params: { n: otherEntries.length } })
              : m({ key: 'sessionTurns.process.collapse', params: {} })}
          </button>
        </div>
      ) : null}

      {data.readErrors.length > 0 ? (
        <Notice
          tone="error"
          className="mt-[2px]"
          title={m({ key: 'sessionReading.traceReadErrors', params: { n: data.readErrors.length } })}
        >
          <span className="block break-words">
            {m(sessionFailure(data.readErrors[0], productFailure('session_trace_read_failed', {})).message)}
          </span>
          <span className="mt-[2px] block text-text-secondary">
            {m({ key: 'sessionReading.traceReadHint', params: {} })}
          </span>
        </Notice>
      ) : null}
    </div>
  );
}
