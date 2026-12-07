import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Check, CircleX, Code, PenLine, Plug, Terminal, Wrench } from 'lucide-react';

import { useMessage } from '../../i18n';
import {
  clampText,
  prettyValue,
  type CommandView,
  type McpView,
  type PatchFile,
  type PatchView,
  type ScriptSubcall,
  type ScriptView,
  subcallAction,
  subcallToolName,
  type ToolCallStatus,
  type ToolView,
  type UnknownView,
} from './toolCallView';

type MessageRenderer = ReturnType<typeof useMessage>;

const OUTPUT_LINES = 6;
const BODY_LINES = 9;
const BODY_CHARS = 700;

const MONO_BLOCK =
  'min-w-0 overflow-x-auto rounded-sm border border-border bg-surface px-[12px] py-[10px] font-mono text-[12px] leading-[20px] text-text';
const LINK_BUTTON = 'text-[12px] leading-[16px] text-accent-text hover:underline';

export const TOOL_ICONS: Record<ToolView['kind'], LucideIcon> = {
  command: Terminal,
  script: Code,
  patch: PenLine,
  mcp: Plug,
  unknown: Wrench,
};

export function toolActionLabel(view: ToolView, m: MessageRenderer): string {
  switch (view.kind) {
    case 'command':
      return m({ key: 'sessionReading.toolActionCommand', params: {} });
    case 'script':
      return m({ key: 'sessionReading.toolActionScript', params: {} });
    case 'patch':
      return m({ key: 'sessionReading.toolActionPatch', params: {} });
    case 'mcp':
      return m({ key: 'sessionReading.toolActionMcp', params: {} });
    default:
      return m({ key: 'sessionReading.toolActionTool', params: {} });
  }
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim().length > 0) ?? '';
}

export function ToolObject({ view, wrap = false }: { view: ToolView; wrap?: boolean }) {
  const m = useMessage();
  const clip = wrap ? '[overflow-wrap:anywhere]' : 'truncate';
  if (view.kind === 'command') {
    return <span className={`min-w-0 ${clip} font-mono text-text`}>{firstLine(view.command)}</span>;
  }
  if (view.kind === 'script') {
    const text = view.subcalls.length
      ? view.settled
        ? m({ key: 'sessionReading.toolParallelCalls', params: { n: view.subcalls.length } })
        : m({ key: 'sessionReading.toolSubcalls', params: { n: view.subcalls.length } })
      : firstLine(view.source);
    return <span className={`min-w-0 ${clip} text-text ${view.subcalls.length ? '' : 'font-mono'}`}>{text}</span>;
  }
  if (view.kind === 'patch') {
    const first = view.files[0];
    const added = view.files.reduce((total, file) => total + file.added, 0);
    const removed = view.files.reduce((total, file) => total + file.removed, 0);
    return (
      <span className="flex min-w-0 items-baseline gap-[10px]">
        <span className={`min-w-0 ${clip} font-mono text-text`}>{first?.path ?? ''}</span>
        {view.files.length > 1 ? (
          <span className="shrink-0 text-text-muted">
            {m({ key: 'sessionReading.toolMoreFiles', params: { n: view.files.length - 1 } })}
          </span>
        ) : null}
        <span className="shrink-0 font-mono text-[12px] text-positive">{`+${added}`}</span>
        <span className="shrink-0 font-mono text-[12px] text-danger-text">{`−${removed}`}</span>
      </span>
    );
  }
  if (view.kind === 'mcp') {
    return (
      <span className="flex min-w-0 items-baseline gap-[8px]">
        <span className={`min-w-0 ${clip} font-mono text-text`}>{view.tool}</span>
        {view.server ? <span className="shrink-0 text-[12px] text-text-muted">{view.server}</span> : null}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-baseline gap-[8px]">
      <span className={`min-w-0 ${clip} font-mono text-text`}>{view.name}</span>
      <span className="hidden shrink-0 text-[12px] text-text-muted md:inline">
        {m({ key: 'sessionReading.toolUnknownNote', params: {} })}
      </span>
    </span>
  );
}

export function toolResultText(
  view: ToolView,
  status: ToolCallStatus,
  m: MessageRenderer,
): { text: string; danger: boolean } | null {
  if (view.kind === 'command' && view.exitCode !== null) {
    return {
      text: m({ key: 'sessionReading.toolExit', params: { code: String(view.exitCode) } }),
      danger: view.exitCode !== 0,
    };
  }
  if (view.kind === 'script' && view.failures > 0) {
    return { text: m({ key: 'sessionReading.toolFailedCount', params: { n: view.failures } }), danger: true };
  }
  if (view.kind === 'patch' && view.applied !== null) {
    return view.applied
      ? { text: m({ key: 'sessionReading.toolPatchApplied', params: {} }), danger: false }
      : { text: m({ key: 'sessionReading.toolPatchFailed', params: {} }), danger: true };
  }
  return null;
}

export function durationText(ms: number | null, m: MessageRenderer): string {
  if (ms === null) return '';
  if (ms < 60_000) {
    const value = ms < 10_000 ? (ms / 1000).toFixed(1) : String(Math.round(ms / 1000));
    return m({ key: 'sessionReading.spanSeconds', params: { value } });
  }
  const total = Math.round(ms / 1000);
  return m({ key: 'sessionReading.spanMinutes', params: { minutes: Math.floor(total / 60), seconds: total % 60 } });
}

export function StatusIcon({ status }: { status: ToolCallStatus }) {
  const m = useMessage();
  if (status === 'success')
    return (
      <Check
        size={12}
        strokeWidth={2.5}
        className="shrink-0 text-positive"
        role="img"
        aria-label={m({ key: 'sessionReading.success', params: {} })}
      />
    );
  if (status === 'failure')
    return (
      <CircleX
        size={12}
        strokeWidth={2.5}
        className="shrink-0 text-danger"
        role="img"
        aria-label={m({ key: 'sessionReading.failure', params: {} })}
      />
    );
  return <span aria-hidden className="block h-[12px] w-[12px] shrink-0" />;
}

function ClampedBlock({
  text,
  lines = BODY_LINES,
  className = '',
}: {
  text: string;
  lines?: number;
  className?: string;
}) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const clamp = clampText(text, lines, BODY_CHARS);
  return (
    <div className="flex min-w-0 flex-col gap-[8px]">
      <pre className={`${MONO_BLOCK} whitespace-pre-wrap break-words ${className}`}>
        {open || !clamp.clamped ? text : `${clamp.text}\n…`}
      </pre>
      {clamp.clamped ? (
        <div className="flex gap-[16px]">
          <button type="button" className={LINK_BUTTON} onClick={() => setOpen((value) => !value)}>
            {open
              ? m({ key: 'sessionReading.toolShowLess', params: {} })
              : m({ key: 'sessionReading.toolShowAllLines', params: { n: clamp.lines } })}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function CommandBody({ view }: { view: CommandView }) {
  const m = useMessage();
  const multiLineCommand = view.command.includes('\n');
  return (
    <div className="flex min-w-0 flex-col gap-[8px]">
      {multiLineCommand ? <ClampedBlock text={view.command} /> : null}
      {view.output ? (
        <ClampedBlock text={view.output} lines={OUTPUT_LINES} />
      ) : (
        <p className="text-[12px] leading-[16px] text-text-muted">
          {m({ key: 'sessionReading.toolNoOutput', params: {} })}
        </p>
      )}
    </div>
  );
}

function SubcallRow({ call }: { call: ScriptSubcall }) {
  const m = useMessage();
  const failed = call.status === 'failure';
  const action = subcallAction(call);
  const toolName = subcallToolName(call);
  const actionText =
    action === 'command'
      ? m({ key: 'sessionReading.toolActionCommand', params: {} })
      : action === 'read'
        ? m({ key: 'sessionReading.toolActionRead', params: {} })
        : action === 'search'
          ? m({ key: 'sessionReading.toolActionSearch', params: {} })
          : action === 'write'
            ? m({ key: 'sessionReading.toolActionWrite', params: {} })
            : null;
  const result =
    call.exitCode !== null
      ? m({
          key: call.text ? 'sessionReading.toolExit' : 'sessionReading.toolExitNoOutput',
          params: { code: String(call.exitCode) },
        })
      : failed
        ? m({ key: 'sessionReading.failure', params: {} })
        : '';
  return (
    <li className="flex min-w-0 flex-col gap-[6px] py-[6px]" data-script-subcall>
      <div className="flex min-w-0 items-center gap-[12px] text-[13px] leading-[18px]">
        <span className="w-[64px] shrink-0 text-text-muted" title={call.tool ?? undefined}>
          {actionText ?? <span className="break-all font-mono">{toolName}</span>}
        </span>
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-[8px]">
          <span className="min-w-0 break-all font-mono text-text">{call.object}</span>
          {actionText && !call.isCommand && toolName ? (
            <span className="text-[12px] leading-[16px] text-text-muted">{toolName}</span>
          ) : null}
        </span>
        <span
          className={`shrink-0 font-mono text-[12px] leading-[16px] ${failed ? 'text-danger-text' : 'text-text-muted'}`}
        >
          {result}
        </span>
        <span className="hidden w-[44px] shrink-0 text-right font-mono text-[12px] leading-[16px] text-text-muted sm:block">
          {durationText(call.durationMs, m)}
        </span>
      </div>
      {failed && call.text ? (
        <pre className="whitespace-pre-wrap break-words rounded-sm bg-danger-soft px-[12px] py-[8px] font-mono text-[13px] leading-[18px] text-danger-text">
          {clampText(call.text, BODY_LINES, BODY_CHARS).text}
        </pre>
      ) : call.text ? (
        <ClampedBlock text={call.text} lines={OUTPUT_LINES} />
      ) : null}
    </li>
  );
}

function ScriptBody({ view }: { view: ScriptView }) {
  const m = useMessage();
  const [showSource, setShowSource] = useState(view.subcalls.length === 0);
  return (
    <div className="flex min-w-0 flex-col gap-[8px]">
      {view.subcalls.length ? (
        <ul className="flex min-w-0 flex-col gap-[2px]">
          {view.subcalls.map((call, index) => (
            <SubcallRow key={index} call={call} />
          ))}
        </ul>
      ) : null}
      {view.output !== null ? (
        <ClampedBlock text={view.output || m({ key: 'sessionReading.toolNoOutput', params: {} })} />
      ) : null}
      {showSource ? (
        <div className="flex min-w-0 flex-col gap-[6px]">
          <span className="text-[12px] leading-[16px] text-text-muted">
            {m({ key: 'sessionReading.toolScriptSource', params: {} })}
          </span>
          <ClampedBlock text={view.source} />
        </div>
      ) : (
        <div>
          <button type="button" className={LINK_BUTTON} onClick={() => setShowSource(true)}>
            {m({ key: 'sessionReading.toolShowScript', params: {} })}
          </button>
        </div>
      )}
    </div>
  );
}

const DIFF_LINE: Record<PatchFile['lines'][number]['type'], string> = {
  add: 'bg-positive-soft text-text',
  del: 'bg-danger-soft text-danger-text',
  ctx: 'text-text-muted',
  hunk: 'text-text-muted',
};
const DIFF_MARK: Record<PatchFile['lines'][number]['type'], string> = { add: '+ ', del: '− ', ctx: '  ', hunk: '' };

function PatchFileBlock({ file, showPath }: { file: PatchFile; showPath: boolean }) {
  const m = useMessage();
  return (
    <div className="flex min-w-0 flex-col gap-[6px]" data-patch-file={file.path}>
      {showPath || file.moveTo || file.op !== 'update' ? (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-[10px] text-[12px] leading-[16px]">
          <span className="min-w-0 truncate font-mono text-text">{file.path}</span>
          {file.op !== 'update' ? (
            <span className="text-text-muted">
              {file.op === 'add'
                ? m({ key: 'sessionReading.toolFileAdded', params: {} })
                : m({ key: 'sessionReading.toolFileDeleted', params: {} })}
            </span>
          ) : null}
          {file.moveTo ? (
            <span className="text-text-muted">
              {m({ key: 'sessionReading.toolFileMoved', params: { path: file.moveTo } })}
            </span>
          ) : null}
          <span className="font-mono text-positive">{`+${file.added}`}</span>
          <span className="font-mono text-danger-text">{`−${file.removed}`}</span>
        </div>
      ) : null}
      {file.lines.length ? (
        <div className="min-w-0 overflow-x-auto rounded-sm border border-border bg-canvas py-[8px] dark:bg-inset">
          {file.lines.map((line, index) => (
            <div
              key={index}
              className={`w-max min-w-full whitespace-pre px-[12px] font-mono text-[13px] leading-[18px] ${DIFF_LINE[line.type]}`}
            >
              {DIFF_MARK[line.type]}
              {line.text}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PatchBody({ view, status }: { view: PatchView; status: ToolCallStatus }) {
  return (
    <div className="flex min-w-0 flex-col gap-[10px]">
      {view.files.map((file, index) => (
        <PatchFileBlock key={`${file.path}-${index}`} file={file} showPath={view.files.length > 1} />
      ))}
      {view.output && (view.applied !== true || status === 'failure' || view.files.length === 0) ? (
        <ClampedBlock text={view.output} />
      ) : null}
    </div>
  );
}

function LabelledJson({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="flex min-w-0 flex-1 basis-0 flex-col gap-[6px]">
      <span className="text-[12px] leading-[16px] text-text-muted">{label}</span>
      <pre className={`${MONO_BLOCK} max-h-96 overflow-auto whitespace-pre`}>{prettyValue(value)}</pre>
    </div>
  );
}

function McpBody({ view }: { view: McpView }) {
  const m = useMessage();
  const hasArguments =
    view.arguments !== undefined &&
    view.arguments !== null &&
    !(typeof view.arguments === 'object' && Object.keys(view.arguments as object).length === 0);
  return (
    <div className="flex min-w-0 flex-col gap-[10px]">
      {hasArguments ? (
        <LabelledJson label={m({ key: 'sessionReading.toolArguments', params: {} })} value={view.arguments} />
      ) : null}
      {view.result !== null ? (
        <div className="flex min-w-0 flex-col gap-[6px]">
          <span className="text-[12px] leading-[16px] text-text-muted">
            {m({ key: 'sessionReading.toolResult', params: {} })}
          </span>
          <ClampedBlock text={view.result || m({ key: 'sessionReading.toolNoOutput', params: {} })} />
        </div>
      ) : null}
    </div>
  );
}

function UnknownBody({ view }: { view: UnknownView }) {
  const m = useMessage();
  return (
    <div className="flex min-w-0 flex-col gap-[12px] md:flex-row">
      <LabelledJson label={m({ key: 'sessionReading.toolArguments', params: {} })} value={view.arguments} />
      {view.result !== null && view.result !== undefined ? (
        <LabelledJson label={m({ key: 'sessionReading.toolResult', params: {} })} value={view.result} />
      ) : null}
    </div>
  );
}

export function ToolCallBody({ view, status }: { view: ToolView; status: ToolCallStatus }) {
  if (view.kind === 'command') return <CommandBody view={view} />;
  if (view.kind === 'script') return <ScriptBody view={view} />;
  if (view.kind === 'patch') return <PatchBody view={view} status={status} />;
  if (view.kind === 'mcp') return <McpBody view={view} />;
  return <UnknownBody view={view} />;
}
