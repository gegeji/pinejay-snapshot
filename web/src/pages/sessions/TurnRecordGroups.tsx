import { useState, type ReactNode } from 'react';

import { useMessage } from '../../i18n';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { parseRuntimeTimestamp } from '../../lib/format';
import type { MessageRef } from '../../../../src/shared/i18n/messages';
import type { TranscriptItemView } from '../../hooks/useSessionDetail';
import { clockText } from './clock';
import { providerName } from './providerName';
import {
  changedConditions,
  isModelContentType,
  modelRequestSummary,
  type ComparedCondition,
  type ModelRequestSummary,
  type PreviousTurn,
  type RuleSection,
  type RunConditions,
  type TurnRecordsInput,
  type UsageSplit,
} from './turnRecords';
import { TableRow, TABLE_BOX, ValueTable } from './ValueTable';

type MessageRenderer = ReturnType<typeof useMessage>;

const NOTE = 'text-[12px] leading-[16px] text-text-muted';
const MONO_BLOCK =
  'min-w-0 whitespace-pre-wrap break-words rounded-xs bg-hover px-[12px] py-[8px] font-mono text-[12px] leading-[18px] text-text-secondary';
const LINK = 'w-fit text-[12px] leading-[16px] text-accent-text hover:underline';

function BlockHeader({ title, note }: { title: string; note: string | null }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-[10px] gap-y-[2px]">
      <h4 className="text-[13px] font-semibold leading-[18px] text-text-secondary">{title}</h4>
      {note ? <span className={NOTE}>{note}</span> : null}
    </div>
  );
}

function approvalText(value: string | null, m: MessageRenderer): string | null {
  const keys: Record<string, MessageRef> = {
    never: { key: 'sessionTurns.conditions.approvalNever', params: {} },
    'on-request': { key: 'sessionTurns.conditions.approvalOnRequest', params: {} },
    'on-failure': { key: 'sessionTurns.conditions.approvalOnFailure', params: {} },
    untrusted: { key: 'sessionTurns.conditions.approvalUntrusted', params: {} },
  };
  return value === null ? null : keys[value] ? m(keys[value]) : value;
}

export function sandboxText(type: string | null, network: boolean | null, m: MessageRenderer): string | null {
  const keys: Record<string, MessageRef> = {
    'read-only': { key: 'sessionTurns.conditions.sandboxReadOnly', params: {} },
    'workspace-write': { key: 'sessionTurns.conditions.sandboxWorkspaceWrite', params: {} },
    'danger-full-access': { key: 'sessionTurns.conditions.sandboxFullAccess', params: {} },
  };
  if (type === null) return null;
  const sandbox = keys[type] ? m(keys[type]) : type;
  if (network === null) return sandbox;
  return m({
    key: 'sessionTurns.conditions.sandboxWithNetwork',
    params: {
      sandbox,
      network: m({
        key: network ? 'sessionTurns.conditions.networkOn' : 'sessionTurns.conditions.networkOff',
        params: {},
      }),
    },
  });
}

function compactTokens(value: number): string {
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
}

function conditionValue(field: string, conditions: RunConditions, m: MessageRenderer): string | null {
  switch (field) {
    case 'dateZone':
      return [conditions.date, conditions.timezone].filter(Boolean).join(' ') || null;
    case 'approvalPolicy':
      return approvalText(conditions.approvalPolicy, m);
    case 'sandbox':
      return sandboxText(conditions.sandboxType, conditions.networkAccess, m);
    case 'context':
      if (conditions.contextWindow === null) return null;
      return conditions.contextShare === null
        ? compactTokens(conditions.contextWindow)
        : m({
            key: 'sessionTurns.conditions.contextShare',
            params: {
              window: compactTokens(conditions.contextWindow),
              percent: String(Math.round(conditions.contextShare * 100)),
            },
          });
    default: {
      const value = conditions[field as keyof RunConditions];
      return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
    }
  }
}

const SETTING_ROWS = [
  { row: 'model', label: 'sessionTurns.conditions.model', fields: ['model', 'reasoningEffort'] },
  { row: 'approvalPolicy', label: 'sessionTurns.process.permission', fields: ['approvalPolicy'] },
  { row: 'sandbox', label: 'sessionTurns.conditions.sandbox', fields: ['sandboxType', 'networkAccess'] },
  { row: 'cwd', label: 'sessionTurns.conditions.cwd', fields: ['cwd'], mono: true },
  { row: 'context', label: 'sessionTurns.process.context', fields: ['contextWindow'] },
  { row: 'dateZone', label: 'sessionTurns.conditions.dateZone', fields: ['date', 'timezone'] },
] as const satisfies ReadonlyArray<{
  row: string;
  label: MessageRef['key'];
  fields: ComparedCondition[];
  mono?: boolean;
}>;

export function effortText(value: string, m: MessageRenderer): string {
  const keys: Record<string, MessageRef> = {
    minimal: { key: 'sessionTurns.process.effortMinimal', params: {} },
    low: { key: 'sessionTurns.process.effortLow', params: {} },
    medium: { key: 'sessionTurns.process.effortMedium', params: {} },
    high: { key: 'sessionTurns.process.effortHigh', params: {} },
    xhigh: { key: 'sessionTurns.process.effortXhigh', params: {} },
    max: { key: 'sessionTurns.process.effortMax', params: {} },
    none: { key: 'sessionTurns.process.effortNone', params: {} },
  };
  return Object.hasOwn(keys, value) ? m(keys[value]) : value;
}

function settingValue(row: string, conditions: RunConditions, m: MessageRenderer): string | null {
  if (row !== 'model') return conditionValue(row, conditions, m);
  if (conditions.model === null) return null;
  return conditions.reasoningEffort
    ? m({
        key: 'sessionTurns.process.modelWithEffort',
        params: { model: conditions.model, effort: effortText(conditions.reasoningEffort, m) },
      })
    : conditions.model;
}

function SettingsBlock({ conditions, previous }: { conditions: RunConditions | null; previous: PreviousTurn }) {
  const m = useMessage();
  const before = previous?.turn.conditions ?? null;
  const changed = conditions && before ? changedConditions(conditions, before) : null;
  const rows = conditions
    ? SETTING_ROWS.flatMap((spec) => {
        const value = settingValue(spec.row, conditions, m);
        if (value === null) return [];
        const rowChanged = changed ? spec.fields.some((field) => changed.has(field)) : false;
        const previousValue = rowChanged && before ? settingValue(spec.row, before, m) : null;
        return [{ spec, value, previousValue }];
      })
    : [];
  return (
    <section className="flex min-w-0 flex-col gap-[14px]" data-record-group="settings">
      <BlockHeader title={m({ key: 'sessionTurns.process.settings', params: {} })} note={null} />
      {rows.length > 0 ? (
        <dl className={TABLE_BOX}>
          {rows.map(({ spec, value, previousValue }, index) => (
            <TableRow
              key={spec.row}
              label={m({ key: spec.label, params: {} })}
              first={index === 0}
              mono={'mono' in spec}
              plain
            >
              <span data-condition={spec.row}>{value}</span>
              {previousValue ? (
                <span className="ml-[8px] text-text-muted" data-previous-value>
                  {m({ key: 'sessionTurns.compare.previousValue', params: { value: previousValue } })}
                </span>
              ) : null}
            </TableRow>
          ))}
        </dl>
      ) : (
        <p className={NOTE}>{m({ key: 'sessionTurns.conditions.empty', params: {} })}</p>
      )}
    </section>
  );
}

export interface TurnToolCount {
  calls: number;
  failures: number;
}

function UsageBlock({ usage, tools }: { usage: UsageSplit | null; tools: TurnToolCount | null }) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const unknown = m({ key: 'sessionTurns.usage.unknown', params: {} });
  const rows: Array<{ key: string; label: string; value: string }> = [];
  if (usage) {
    const input = usage.newInput === null ? null : usage.newInput + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    rows.push({
      key: 'input',
      label: m({ key: 'sessionTurns.usage.input', params: {} }),
      value:
        input === null
          ? unknown
          : usage.cacheRead
            ? m({
                key: 'sessionTurns.usage.tokensCached',
                params: { v: format.compact(input), cached: format.compact(usage.cacheRead) },
              })
            : m({ key: 'sessionTurns.usage.tokens', params: { v: format.compact(input) } }),
    });
    rows.push({
      key: 'output',
      label: m({ key: 'sessionTurns.usage.output', params: {} }),
      value:
        usage.output === null
          ? unknown
          : m({ key: 'sessionTurns.usage.tokens', params: { v: format.compact(usage.output) } }),
    });
    rows.push({
      key: 'cost',
      label: m({ key: 'sessionTurns.usage.cost', params: {} }),
      value:
        usage.costUsd === null
          ? unknown
          : m({
              key: usage.costEstimated ? 'sessionReading.costAbout' : 'sessionReading.costExact',
              params: { value: usage.costUsd.toFixed(usage.costUsd > 0 && usage.costUsd < 0.01 ? 4 : 2) },
            }),
    });
  }
  if (tools)
    rows.push({
      key: 'tools',
      label: m({ key: 'sessionTurns.usage.tools', params: {} }),
      value:
        tools.failures > 0
          ? m({ key: 'sessionTurns.usage.toolsFailedValue', params: { n: tools.calls, failed: tools.failures } })
          : m({ key: 'sessionTurns.usage.toolsValue', params: { n: tools.calls } }),
    });
  return (
    <section className="flex min-w-0 flex-col gap-[14px]" data-record-group="usage">
      <BlockHeader title={m({ key: 'sessionTurns.process.usage', params: {} })} note={null} />
      {rows.length > 0 ? (
        <dl className={TABLE_BOX} data-usage-split>
          {rows.map((row, index) => (
            <TableRow key={row.key} label={row.label} first={index === 0} plain>
              <span className="tabular-nums" data-usage-row={row.key}>
                {row.value}
              </span>
            </TableRow>
          ))}
        </dl>
      ) : (
        <p className={NOTE}>{m({ key: 'sessionTurns.usage.empty', params: {} })}</p>
      )}
    </section>
  );
}

const SYSTEM_PREVIEW_LINES = 3;
const TOOL_PREVIEW = 8;

function SystemPromptRow({ summary }: { summary: ModelRequestSummary }) {
  const m = useMessage();
  const [whole, setWhole] = useState(false);
  const text = summary.systemText ?? '';
  const lines = text.split('\n');
  const cut = !whole && lines.length > SYSTEM_PREVIEW_LINES;
  const sameness =
    summary.requestCount === 0
      ? null
      : summary.systemDiffersAt === null
        ? m({ key: 'sessionTurns.process.requestsSame', params: { n: summary.requestCount } })
        : m({ key: 'sessionTurns.process.requestsDiffer', params: { k: summary.systemDiffersAt } });
  return (
    <TableRow
      first
      label={
        <span className="flex flex-col gap-[2px]">
          <span className="text-[13px] text-text">{m({ key: 'sessionTurns.process.systemPrompt', params: {} })}</span>
          <span className="text-[12px] text-text-muted">{`${(summary.systemBytes / 1024).toFixed(1)} KB`}</span>
        </span>
      }
    >
      <div className="flex flex-col gap-[6px]">
        <pre className={MONO_BLOCK} data-system-prompt>
          {cut ? `${lines.slice(0, SYSTEM_PREVIEW_LINES).join('\n')}\n…` : text}
        </pre>
        <div className="flex flex-wrap gap-x-[12px] gap-y-[2px]">
          {cut ? (
            <button type="button" className={LINK} onClick={() => setWhole(true)}>
              {m({ key: 'sessionTurns.process.showAll', params: { n: lines.length } })}
            </button>
          ) : null}
          {sameness ? <span className={NOTE}>{sameness}</span> : null}
        </div>
      </div>
    </TableRow>
  );
}

function ToolListRow({ names }: { names: string[] }) {
  const m = useMessage();
  return (
    <TableRow
      first={false}
      label={
        <span className="flex flex-col gap-[2px]">
          <span className="text-[13px] text-text">{m({ key: 'sessionTurns.process.toolList', params: {} })}</span>
          <span className="text-[12px] text-text-muted">
            {m({ key: 'sessionTurns.process.toolCount', params: { n: names.length } })}
          </span>
        </span>
      }
    >
      <span className="flex flex-wrap gap-x-[12px] gap-y-[2px] font-mono text-[12px] leading-[18px]">
        {names.slice(0, TOOL_PREVIEW).map((name) => (
          <span key={name}>{name}</span>
        ))}
        {names.length > TOOL_PREVIEW ? (
          <span className="font-sans text-text-muted">
            {m({ key: 'sessionTurns.process.toolMore', params: { n: names.length - TOOL_PREVIEW } })}
          </span>
        ) : null}
      </span>
    </TableRow>
  );
}

function RequestListRow({ summary }: { summary: ModelRequestSummary }) {
  const m = useMessage();
  return (
    <TableRow
      first={false}
      label={
        <span className="flex flex-col gap-[2px]">
          <span className="text-[13px] text-text">{m({ key: 'sessionTurns.process.requests', params: {} })}</span>
          <span className="text-[12px] text-text-muted">
            {m({ key: 'sessionTurns.process.requestCount', params: { n: summary.requestCount } })}
          </span>
        </span>
      }
    >
      <ol className="flex flex-col gap-[6px]">
        {summary.requests.map((request, index) => {
          const date = request.time ? parseRuntimeTimestamp(request.time) : null;
          const line =
            request.added === null
              ? m({ key: 'sessionTurns.process.requestLineCount', params: { count: request.messageCount } })
              : m({
                  key: 'sessionTurns.process.requestLine',
                  params: { count: request.messageCount, added: request.added },
                });
          return (
            <li key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-[16px] gap-y-[2px]">
              <span className="w-[64px] shrink-0 font-mono text-[12px] text-text-muted">
                {date ? clockText(date, true) : ''}
              </span>
              <span className="min-w-[96px] font-mono text-[12px]">{request.model ?? ''}</span>
              <span>
                {request.retried ? m({ key: 'sessionTurns.process.requestRetried', params: { line } }) : line}
              </span>
            </li>
          );
        })}
      </ol>
    </TableRow>
  );
}

const MODEL_CONTENT_RENDERERS: Record<
  string,
  (props: { summary: ModelRequestSummary; items: TranscriptItemView[] }) => ReactNode
> = {
  model_request_shape: ({ summary }) => (
    <>
      <SystemPromptRow summary={summary} />
      {summary.toolNames && summary.toolNames.length > 0 ? <ToolListRow names={summary.toolNames} /> : null}
    </>
  ),
  model_request: ({ summary }) => (summary.requestCount > 0 ? <RequestListRow summary={summary} /> : null),
  model_request_message: () => null,
};

function ModelContentRows({ items }: { items: TranscriptItemView[] }) {
  const summary = modelRequestSummary(items);
  if (!summary) return null;
  const types = [
    ...new Set(
      items.flatMap((item) => (isModelContentType(item.semantic?.type) ? [item.semantic!.type as string] : [])),
    ),
  ];
  const known = ['model_request_shape', 'model_request'].filter((type) => types.includes(type));
  const unknownTypes = types.filter((type) => !Object.hasOwn(MODEL_CONTENT_RENDERERS, type));
  return (
    <dl className={TABLE_BOX}>
      {known.map((type) => (
        <div key={type} className="contents">
          {MODEL_CONTENT_RENDERERS[type]({
            summary,
            items: items.filter((item) => item.semantic?.type === type),
          })}
        </div>
      ))}
      {unknownTypes.map((type) => (
        <div key={type} className="py-[7px]">
          {items
            .filter((item) => item.semantic?.type === type)
            .map((item, index) => (
              <ValueTable
                key={index}
                value={'data' in item.semantic! ? (item.semantic as { data: unknown }).data : item.semantic}
              />
            ))}
        </div>
      ))}
    </dl>
  );
}

function RuleSectionRows({ rules }: { rules: RuleSection[] }) {
  const m = useMessage();
  return (
    <dl className={TABLE_BOX}>
      {rules.map((rule, index) => (
        <TableRow
          key={rule.key}
          first={index === 0}
          label={rule.section.titleMessage ? m(rule.section.titleMessage) : rule.section.title}
        >
          <RuleText text={rule.section.text} />
        </TableRow>
      ))}
    </dl>
  );
}

function RuleText({ text }: { text: string }) {
  const m = useMessage();
  const [whole, setWhole] = useState(false);
  const lines = text.split('\n');
  const cut = !whole && lines.length > SYSTEM_PREVIEW_LINES;
  return (
    <div className="flex flex-col gap-[6px]">
      <pre className={MONO_BLOCK}>{cut ? `${lines.slice(0, SYSTEM_PREVIEW_LINES).join('\n')}\n…` : text}</pre>
      {cut ? (
        <button type="button" className={LINK} onClick={() => setWhole(true)}>
          {m({ key: 'sessionTurns.process.showAll', params: { n: lines.length } })}
        </button>
      ) : null}
    </div>
  );
}

function ModelContentBlock({ input }: { input: TurnRecordsInput }) {
  const m = useMessage();
  const summary = modelRequestSummary(input.items);
  if (!summary && !input.rules) return null;
  return (
    <section className="flex min-w-0 flex-col gap-[8px]" data-record-group="model-content">
      <BlockHeader
        title={m({ key: 'sessionTurns.process.content', params: {} })}
        note={
          summary
            ? m({ key: 'sessionTurns.process.contentSource', params: { provider: providerName(summary.source) } })
            : m({ key: 'sessionTurns.process.contentPrompt', params: {} })
        }
      />
      {summary ? <ModelContentRows items={input.items} /> : <RuleSectionRows rules={input.rules!} />}
    </section>
  );
}

export function TurnSettingsAndUsage({
  input,
  tools,
}: {
  input: TurnRecordsInput | null;
  tools: TurnToolCount | null;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-[14px]" data-turn-record-groups data-turn-settings-usage>
      <SettingsBlock conditions={input?.conditions ?? null} previous={input?.previous ?? null} />
      <UsageBlock usage={input?.usage ?? null} tools={tools} />
    </div>
  );
}

export function TurnModelContent({ input }: { input: TurnRecordsInput | null }) {
  const m = useMessage();
  const block = input ? <ModelContentBlock input={input} /> : null;
  return (
    <div className="flex min-w-0 flex-col gap-[14px]" data-turn-model-content>
      {input && (modelRequestSummary(input.items) || input.rules) ? (
        block
      ) : (
        <p className={NOTE}>{m({ key: 'sessionTurns.drawer.empty', params: {} })}</p>
      )}
    </div>
  );
}
