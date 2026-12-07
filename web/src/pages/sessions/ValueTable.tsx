import { ChevronRight } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';

import { useMessage } from '../../i18n';
import { flattenOptionsFor } from './fieldOptions';
import { flattenValue, type FlattenOptions, type ValueRow } from './valueRows';

const TEXT_LINES = 6;
const TABLE_ROWS = 5;
export function RefLink({ text, to, className }: { text: string; to?: string | null; className?: string }) {
  const inRouter = useInRouterContext();
  if (!to || !inRouter) return <span className={className}>{text}</span>;
  return (
    <Link to={to} className={`text-link hover:underline ${className ?? ''}`}>
      {text}
    </Link>
  );
}

export type GridCell = string | { text: string; to?: string; failed?: boolean };

const LINK_BUTTON = 'w-fit text-[12px] leading-[16px] text-accent-text hover:underline';

export function useFlattenOptions(): FlattenOptions {
  return flattenOptionsFor(useMessage());
}

export const TABLE_BOX = 'min-w-0 rounded-md bg-hover px-[14px] py-[4px]';
export const TABLE_LABEL = 'w-[76px] shrink-0 text-[12px] leading-[18px] text-text-muted sm:w-[112px]';

export function TableRow({
  label,
  children,
  first,
  mono = false,
  plain = false,
}: {
  label: ReactNode;
  children: ReactNode;
  first: boolean;
  mono?: boolean;
  plain?: boolean;
}) {
  return (
    <div
      className={`flex min-w-0 gap-[12px] ${plain ? 'py-[8px]' : `py-[7px]${first ? '' : ' border-t border-border'}`}`}
      data-table-row
    >
      <dt
        className={
          plain ? 'w-[120px] shrink-0 text-[13px] leading-[18px] text-text-muted max-sm:w-[88px]' : TABLE_LABEL
        }
      >
        {label}
      </dt>
      <dd className={`min-w-0 flex-1 break-words text-[13px] leading-[18px] text-text${mono ? ' font-mono' : ''}`}>
        {children}
      </dd>
    </div>
  );
}

function PathLabel({ path }: { path: string[] }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-[2px]">
      {path.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? <ChevronRight size={10} aria-hidden className="shrink-0" /> : null}
          <span>{part}</span>
        </Fragment>
      ))}
    </span>
  );
}

function NumberedList({ items }: { items: string[] }) {
  return (
    <ol className="flex flex-col gap-[6px]">
      {items.map((item, index) => (
        <li key={index} className="flex min-w-0 items-baseline gap-[10px]">
          <span
            className="flex size-[18px] shrink-0 items-center justify-center self-start rounded-full bg-hover text-[11px] leading-[14px] text-text-muted"
            aria-hidden
          >
            {index + 1}
          </span>
          <span className="min-w-0 break-words">{item}</span>
        </li>
      ))}
    </ol>
  );
}

const VIEW_CHARS = 1200;

export function clampView(text: string): { shown: string; lines: number; clipped: boolean } {
  const lines = text.split('\n');
  const head = lines.slice(0, TEXT_LINES).join('\n');
  const clipped = lines.length > TEXT_LINES || head.length > VIEW_CHARS;
  const shown = head.length > VIEW_CHARS ? `${head.slice(0, VIEW_CHARS)}…` : head;
  return { shown, lines: lines.length, clipped };
}

export function ShowAllLabel({ text, outputLines = false }: { text: string; outputLines?: boolean }) {
  const m = useMessage();
  const { lines } = clampView(text);
  if (lines > TEXT_LINES) {
    return m(
      outputLines
        ? { key: 'sessionReading.stepShowAllOutput', params: { n: lines } }
        : { key: 'sessionTurns.process.showAll', params: { n: lines } },
    );
  }
  return m({ key: 'sessionReading.stepShowAllChars', params: { n: text.length.toLocaleString('en-US') } });
}

export function ClampedText({ text, mono = false }: { text: string; mono?: boolean }) {
  const [whole, setWhole] = useState(false);
  const view = clampView(text);
  const font = mono ? 'font-mono text-[12px]' : '';
  if (!view.clipped) return <span className={`whitespace-pre-wrap ${font}`}>{text}</span>;
  return (
    <span className="flex flex-col gap-[4px]">
      <span className={`whitespace-pre-wrap break-words ${font}`}>{whole ? text : view.shown}</span>
      {whole ? null : (
        <button type="button" onClick={() => setWhole(true)} className={LINK_BUTTON}>
          <ShowAllLabel text={text} />
        </button>
      )}
    </span>
  );
}

export function GridTable({ columns, rows }: { columns: string[]; rows: GridCell[][] }) {
  const m = useMessage();
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, TABLE_ROWS);
  const fixed = 'w-[88px] shrink-0';
  const widthOf = (index: number) => (index < columns.length - 1 ? fixed : 'min-w-0 flex-1');
  return (
    <div className="flex min-w-0 flex-col" data-grid-table>
      <div className="flex gap-[12px] py-[5px] text-[12px] leading-[18px] text-text-muted">
        {columns.map((column, index) => (
          <span key={index} className={widthOf(index)}>
            {column}
          </span>
        ))}
      </div>
      {shown.map((cells, rowIndex) => (
        <div
          key={rowIndex}
          className="flex gap-[12px] border-t border-border py-[5px] text-[13px] leading-[18px] text-text"
        >
          {cells.map((cell, index) => (
            <span key={index} className={`break-words ${widthOf(index)}`}>
              {typeof cell === 'string' ? (
                cell
              ) : (
                <RefLink text={cell.text} to={cell.to} className={cell.failed ? 'text-danger-text' : undefined} />
              )}
            </span>
          ))}
        </div>
      ))}
      {!all && rows.length > TABLE_ROWS ? (
        <button type="button" onClick={() => setAll(true)} className={`${LINK_BUTTON} border-t border-border pt-[7px]`}>
          {m({ key: 'sessionReading.stepShowAllRows', params: { n: rows.length } })}
        </button>
      ) : null}
    </div>
  );
}

export function Tags({ items, total }: { items: string[]; total: number }) {
  const m = useMessage();
  return (
    <span className="flex flex-wrap items-center gap-[6px]" data-tags>
      {items.map((item, index) => (
        <span
          key={index}
          className="rounded-xs bg-hover px-[8px] py-[1px] text-[12px] leading-[18px] text-text-secondary"
        >
          {item}
        </span>
      ))}
      {total > items.length ? (
        <span className="text-[12px] leading-[18px] text-text-muted">
          {m({ key: 'sessionReading.stepTagTotal', params: { n: total } })}
        </span>
      ) : null}
    </span>
  );
}

function ExpandRow({ row }: { row: ValueRow }) {
  const [open, setOpen] = useState(false);
  const sub = row.fields?.rows ?? null;
  const full = row.chars?.full ?? null;
  return (
    <span className="flex min-w-0 flex-col gap-[6px]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="w-fit text-left text-[13px] leading-[18px] text-accent-text hover:underline"
      >
        {row.text}
      </button>
      {open && sub ? <ValueRows rows={sub} /> : null}
      {open && full !== null ? (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-border bg-surface px-[12px] py-[10px] font-mono text-[12px] leading-[18px] text-text-secondary">
          {full}
        </pre>
      ) : null}
    </span>
  );
}

const FAILED_WORDS = new Set(['failed', 'failure', 'error', 'false']);

export function RowValue({ row }: { row: ValueRow }) {
  if (row.kind === 'chars' || row.kind === 'fields') return <ExpandRow row={row} />;
  if (row.kind === 'ref') return <RefLink text={row.text} to={row.to} />;
  if (row.kind === 'table' && row.table)
    return (
      <GridTable
        columns={row.table.columns}
        rows={row.table.rows.map((cells, r) =>
          cells.map((cell, c): GridCell => (row.table?.failed?.[r]?.[c] ? { text: cell, failed: true } : cell)),
        )}
      />
    );
  if (row.kind === 'tags' && row.tags) return <Tags items={row.tags} total={row.tagsTotal ?? row.tags.length} />;
  if (row.list) return <NumberedList items={row.list} />;
  if (row.kind === 'link' && row.href) {
    return (
      <a href={row.href} target="_blank" rel="noreferrer" className="text-link hover:underline">
        {row.text}
      </a>
    );
  }
  const failed = row.kind === 'status' && row.raw !== null && FAILED_WORDS.has(row.raw);
  return (
    <>
      <span className={failed ? 'text-danger-text' : undefined}>
        <ClampedText text={row.text} mono={row.kind === 'mono'} />
      </span>
      {row.raw ? <span className="ml-[6px] text-text-muted">{row.raw}</span> : null}
    </>
  );
}

export function ValueRows({ rows }: { rows: ValueRow[] }) {
  return (
    <dl className={TABLE_BOX}>
      {rows.map((row, index) =>
        row.label === '' ? (
          <div key={index} className="py-[7px] text-[13px] leading-[18px] text-text">
            <RowValue row={row} />
          </div>
        ) : (
          <TableRow key={`${row.label}:${index}`} label={<PathLabel path={row.path} />} first={index === 0}>
            <RowValue row={row} />
          </TableRow>
        ),
      )}
    </dl>
  );
}

export function ValueTable({ value, caption }: { value: unknown; caption?: string }) {
  const options = useFlattenOptions();
  const rows = flattenValue(value, options);
  if (rows.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-[4px]" data-value-table>
      {caption ? <span className="text-[12px] leading-[16px] text-text-muted">{caption}</span> : null}
      <ValueRows rows={rows} />
    </div>
  );
}
