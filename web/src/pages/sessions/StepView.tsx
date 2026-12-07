import { useState, type ReactNode } from 'react';
import { useInRouterContext, Link } from 'react-router-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { useMessage } from '../../i18n';
import { ClampedText, GridTable, RefLink, ShowAllLabel, Tags, ValueRows, clampView } from './ValueTable';
import { StatusIcon } from './ToolCallBody';
import { ToolCallBody } from './ToolCallBody';
import { RawPayload } from './TranscriptView';
import type { Block, DiffLine, StepModel, SubLine, SummaryPart } from './stepModel';
import { clampText } from './toolCallView';

const LINK = 'text-[12px] leading-[18px] text-link hover:underline';
const ACTION = 'text-[12px] leading-[18px] text-accent-text hover:underline';
const READING_LINES = 6;

export const ROW =
  'flex min-w-0 flex-wrap items-baseline gap-x-[12px] gap-y-[2px] py-[8px] sm:grid sm:grid-cols-[64px_96px_minmax(0,1fr)_140px]';
export const BODY = 'flex min-w-0 flex-col gap-[8px] pb-[12px] sm:pl-[184px] sm:pr-[28px]';

function Part({ part }: { part: SummaryPart }) {
  if (part.t === 'line') {
    return (
      <span>
        {part.parts.map((piece, index) => (
          <RefLink key={index} text={piece.text} to={piece.to} />
        ))}
      </span>
    );
  }
  if (part.t === 'mono') {
    return (
      <span className={`min-w-0 font-mono text-[12px] leading-[18px] ${part.muted ? 'text-text-muted' : 'text-text'}`}>
        {part.text}
      </span>
    );
  }
  if (part.t === 'tone') {
    const tone =
      part.tone === 'warning' ? 'text-warning' : part.tone === 'positive' ? 'text-positive' : 'text-danger-text';
    return (
      <span className={`shrink-0 text-[12px] leading-[18px] ${tone}${part.mono ? ' font-mono' : ''}`}>{part.text}</span>
    );
  }
  return <span className={part.muted ? 'text-[12px] text-text-muted' : undefined}>{part.text}</span>;
}

function ReadingBlock({ text, markdown }: { text: string; markdown: boolean }) {
  const [whole, setWhole] = useState(false);
  const view = clampView(text);
  const clipped = view.clipped && !whole;
  const shown = clipped ? view.shown : text;
  return (
    <div
      className="flex min-w-0 flex-col gap-[6px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[14px] py-[10px]"
      data-reading-block
    >
      {markdown ? (
        <div className="min-w-0 break-words text-[13px] leading-[20px] text-text">
          <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={MARKDOWN}>
            {shown}
          </ReactMarkdown>
        </div>
      ) : (
        <div className="whitespace-pre-wrap break-words text-[13px] leading-[20px] text-text">{shown}</div>
      )}
      {clipped ? (
        <button type="button" onClick={() => setWhole(true)} className={`${ACTION} w-fit`}>
          <ShowAllLabel text={text} />
        </button>
      ) : null}
    </div>
  );
}

const MARKDOWN: Components = {
  h1: ({ children }) => <p className="font-semibold">{children}</p>,
  h2: ({ children }) => <p className="font-semibold">{children}</p>,
  h3: ({ children }) => <p className="font-semibold">{children}</p>,
  h4: ({ children }) => <p className="font-semibold">{children}</p>,
  p: ({ children }) => <p className="whitespace-pre-line">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-[20px]">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-[20px]">{children}</ol>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  code: ({ children }) => <code className="font-mono text-[12px] text-text-secondary">{children}</code>,
  a: ({ href, children }) => (
    <a href={href || undefined} className="text-link hover:underline" rel="noreferrer">
      {children}
    </a>
  ),
};

function CodeBlock({ text }: { text: string }) {
  return (
    <div
      className="min-w-0 rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[14px] py-[10px]"
      data-code-block
    >
      <ClampedText text={text} mono />
    </div>
  );
}

function OutputBlock({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const view = clampView(text);
  const clipped = view.clipped && !whole;
  return (
    <div className="flex min-w-0 flex-col gap-[4px]" data-output-block>
      <pre className="min-w-0 whitespace-pre-wrap break-words rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[14px] py-[10px] font-mono text-[12px] leading-[18px] text-text-secondary">
        {clipped ? view.shown : text}
      </pre>
      {clipped ? (
        <button type="button" onClick={() => setWhole(true)} className={`${ACTION} w-fit`}>
          <ShowAllLabel text={text} outputLines />
        </button>
      ) : null}
    </div>
  );
}

const DIFF_CLASS: Record<DiffLine['type'], string> = { add: 'text-positive', del: 'text-danger-text' };

function DiffBlock({ lines }: { lines: DiffLine[] }) {
  const m = useMessage();
  const [whole, setWhole] = useState(false);
  const shown = whole ? lines : lines.slice(0, READING_LINES);
  return (
    <div className="flex min-w-0 flex-col gap-[4px]" data-diff-block>
      <div className="min-w-0 rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[14px] py-[10px] font-mono text-[12px] leading-[18px] text-text-secondary">
        {shown.map((line, index) => (
          <div key={index} className="whitespace-pre-wrap break-words">
            <span className={DIFF_CLASS[line.type]}>{line.type === 'add' ? '+ ' : '− '}</span>
            {line.text}
          </div>
        ))}
      </div>
      {!whole && lines.length > READING_LINES ? (
        <button type="button" onClick={() => setWhole(true)} className={`${ACTION} w-fit`}>
          {m({ key: 'sessionTurns.process.showAll', params: { n: lines.length } })}
        </button>
      ) : null}
    </div>
  );
}

function SubcallList({ items }: { items: SubLine[] }) {
  return (
    <ul
      className="grid min-w-0 grid-cols-[minmax(44px,min(max-content,34%))_minmax(0,1fr)_minmax(60px,max-content)] gap-x-[12px]"
      data-script-subcalls
    >
      {items.map((item, index) => (
        <li
          key={index}
          className={`col-span-3 grid grid-cols-subgrid items-baseline py-[5px]${index === 0 ? '' : ' border-t border-border'}`}
          data-script-subcall
        >
          <span className="min-w-0 break-all text-[12px] leading-[18px] text-text-muted">{item.action}</span>
          <span className="min-w-0 break-all font-mono text-[12px] leading-[18px] text-text-secondary">
            {item.object}
          </span>
          <span
            className={`text-right text-[12px] leading-[18px] ${item.failed ? 'text-danger-text' : 'text-text-muted'}`}
            data-subcall-result={item.failed ? 'failed' : 'ok'}
          >
            {item.result}
          </span>
        </li>
      ))}
    </ul>
  );
}

function WidgetBlock({
  description,
  id,
  publication,
}: {
  description: string | null;
  id: string | null;
  publication: string | null;
}) {
  const m = useMessage();
  const inRouter = useInRouterContext();
  const [broken, setBroken] = useState(false);
  const src = id
    ? `/api/widgets/${encodeURIComponent(id)}.png${publication ? `?publication=${encodeURIComponent(publication)}` : ''}`
    : null;
  return (
    <div className="flex min-w-0 items-end gap-[12px]" data-widget-block>
      {src && !broken ? (
        <span className="flex h-[150px] w-[240px] shrink-0 items-center justify-center rounded-sm border border-border bg-surface">
          <img
            src={src}
            alt={description ?? ''}
            loading="lazy"
            onError={() => setBroken(true)}
            className="max-h-full max-w-full object-contain"
          />
        </span>
      ) : null}
      <span className="flex min-w-0 flex-col gap-[4px]">
        {description && (broken || !src) ? (
          <span className="text-[13px] leading-[18px] text-text-secondary">{description}</span>
        ) : null}
        {id && inRouter ? (
          <Link to={`/widgets/${encodeURIComponent(id)}`} className={LINK}>
            {m({ key: 'sessionReading.stepOpenWidget', params: {} })}
          </Link>
        ) : null}
      </span>
    </div>
  );
}

function BlockView({ block, status }: { block: Block; status: StepModel['status'] }) {
  const m = useMessage();
  switch (block.t) {
    case 'reading':
      return <ReadingBlock text={block.text} markdown={block.markdown} />;
    case 'code':
      return <CodeBlock text={block.text} />;
    case 'output':
      return <OutputBlock text={block.text} />;
    case 'diff':
      return <DiffBlock lines={block.lines} />;
    case 'grid':
      return (
        <div className="min-w-0 rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[14px] py-[4px]">
          <GridTable columns={block.columns} rows={block.rows} />
        </div>
      );
    case 'rows':
      return (
        <div className="flex min-w-0 flex-col gap-[4px]">
          {block.caption ? <span className="text-[12px] leading-[16px] text-text-muted">{block.caption}</span> : null}
          <ValueRows rows={block.rows} />
        </div>
      );
    case 'tags':
      return (
        <div className="flex min-w-0 items-baseline gap-[12px] px-[14px]">
          <span className="w-[76px] shrink-0 text-[12px] leading-[18px] text-text-muted sm:w-[112px]">
            {block.label}
          </span>
          <Tags items={block.items} total={block.total} />
        </div>
      );
    case 'source':
      return (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-[16px] px-[14px] text-[12px] leading-[18px]">
          <span className="text-text-muted">{block.label}</span>
          {block.items.map((item, index) => (
            <span key={index} className="text-text-secondary">
              {item}
            </span>
          ))}
        </div>
      );
    case 'subcalls':
      return <SubcallList items={block.items} />;
    case 'tool':
      return <ToolCallBody view={block.view} status={status ?? 'unknown'} />;
    case 'widget':
      return <WidgetBlock description={block.description} id={block.id} publication={block.publication} />;
    case 'error':
      return (
        <pre
          className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-danger-soft px-[14px] py-[10px] font-mono text-[12px] leading-[18px] text-danger-text"
          data-step-error
        >
          {m({
            key: 'sessionReading.stepErrorPrefix',
            params: { text: clampText(block.text.replace(/^error:\s*/i, ''), 12, 1200).text },
          })}
        </pre>
      );
  }
}

function Details({ model }: { model: StepModel }) {
  const m = useMessage();
  const [rawOpen, setRawOpen] = useState(false);
  const rows = model.detail.rows;
  const ids = [...new Set(model.detail.ids)];
  const idsRow =
    ids.length > 0
      ? [
          {
            path: [m({ key: 'sessionReading.stepFieldIds', params: {} })],
            label: m({ key: 'sessionReading.stepFieldIds', params: {} }),
            text: ids.join('、'),
            raw: null,
            list: null,
            kind: 'mono' as const,
          },
        ]
      : [];
  const all = [...rows, ...idsRow];
  return (
    <div className="flex min-w-0 flex-col gap-[8px]" data-step-details>
      {all.length > 0 ? <ValueRows rows={all} /> : null}
      <button
        type="button"
        aria-pressed={rawOpen}
        onClick={() => setRawOpen((value) => !value)}
        className={`${ACTION} w-fit`}
      >
        {m({ key: rawOpen ? 'sessionReading.stepHideRawJson' : 'sessionReading.stepRawJson', params: {} })}
      </button>
      {rawOpen ? <RawPayload label={m({ key: 'sessionReading.stepRawJson', params: {} })} value={model.raw} /> : null}
    </div>
  );
}

export function StepRow({
  time,
  model,
  kind,
  callId,
  extra,
}: {
  time: string;
  model: StepModel;
  kind: string;
  callId?: string;
  extra?: ReactNode;
}) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const Icon = model.icon;
  const hasBody = model.blocks.length > 0 || open || extra;
  return (
    <li className="min-w-0 px-[16px]" data-process-step={kind} data-step-type={model.type} data-trace-call-id={callId}>
      <div className={`${ROW}${hasBody ? ' !pb-[6px]' : ''}`}>
        <time className="w-[64px] shrink-0 font-mono text-[12px] leading-[18px] tabular-nums text-text-muted">
          {time}
        </time>
        <span className="flex min-w-0 shrink-0 items-center gap-[6px] text-[13px] leading-[18px] text-text-secondary sm:w-[96px]">
          <Icon size={14} aria-hidden className="shrink-0 text-text-secondary" />
          <span className="min-w-0 break-words sm:truncate" data-row-label>
            {model.label}
          </span>
        </span>
        <span className="order-last min-w-0 basis-full text-[13px] leading-[18px] text-text [overflow-wrap:anywhere] sm:order-none sm:basis-auto">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-[10px]" data-step-summary>
            {model.summary.map((part, index) => (
              <Part key={index} part={part} />
            ))}
          </span>
        </span>
        <span className="ml-auto flex items-center justify-end gap-[6px] text-[12px] leading-[18px] tabular-nums text-text-muted sm:ml-0">
          {model.actor ? <span>{model.actor}</span> : null}
          {model.duration ? <span>{model.duration}</span> : null}
          {model.status ? <StatusIcon status={model.status} /> : null}
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="text-accent-text hover:underline"
            data-step-details-toggle
          >
            {m({ key: open ? 'sessionReading.stepHideDetails' : 'sessionReading.stepDetails', params: {} })}
          </button>
        </span>
      </div>
      {hasBody ? (
        <div className={BODY}>
          {model.blocks.map((block, index) => (
            <BlockView key={index} block={block} status={model.status} />
          ))}
          {extra}
          {open ? <Details model={model} /> : null}
        </div>
      ) : null}
    </li>
  );
}
