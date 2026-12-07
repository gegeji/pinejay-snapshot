import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { Fragment, type ReactNode } from 'react';
import { parse } from 'yaml';

import { useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';

export type FigureKind = 'flow' | 'sequence' | 'state' | 'tables' | 'records' | 'timeline';
export type FigureColour = 'hb1' | 'hb2' | 'hb3' | 'hb4' | 'hberror' | 'hbdim';

const LEGEND_ORDER: readonly FigureColour[] = ['hb1', 'hb3', 'hb4', 'hb2', 'hberror', 'hbdim'];

const KIND_KEY = {
  flow: 'handbook.figure.kind.flow',
  sequence: 'handbook.figure.kind.sequence',
  state: 'handbook.figure.kind.state',
  tables: 'handbook.figure.kind.tables',
  records: 'handbook.figure.kind.records',
  timeline: 'handbook.figure.kind.timeline',
} as const;
const LEGEND_KEY = {
  hb1: 'handbook.figure.legend.hb1',
  hb2: 'handbook.figure.legend.hb2',
  hb3: 'handbook.figure.legend.hb3',
  hb4: 'handbook.figure.legend.hb4',
  hberror: 'handbook.figure.legend.hberror',
  hbdim: 'handbook.figure.legend.hbdim',
} as const;
const WRITER_KEY = {
  host: 'handbook.figure.writer.host',
  container: 'handbook.figure.writer.container',
  external: 'handbook.figure.writer.external',
} as const;

type Writer = 'host' | 'container' | 'external';
const WRITER_COLOUR: Record<Writer, FigureColour> = { host: 'hb1', container: 'hb3', external: 'hb2' };

function writerOf(value: unknown): Writer {
  return value === 'container' || value === 'external' ? value : 'host';
}

export function FigureFrame({
  number,
  kind,
  caption,
  source,
  legend,
  note,
  children,
}: {
  number: string | null;
  kind: FigureKind;
  caption: string | null;
  source: string | null;
  legend: ReactNode;
  note?: string | null;
  children: ReactNode;
}) {
  const m = useMessage();
  const label = number ? m(message('handbook.figure.number', { number })) : null;
  const hasFooter = Boolean(legend || note || source);
  return (
    <figure className="handbook-figure m-0" data-figure-kind={kind}>
      <div className="flex flex-col gap-[14px] rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[20px] pb-[20px] pt-[16px]">
        <div className="flex items-center justify-between text-[12px] leading-[16px] tracking-[0.06em] text-text-muted">
          <span className="font-mono">{label}</span>
          <span>{m(message(KIND_KEY[kind], {}))}</span>
        </div>
        {children}
      </div>
      {caption || hasFooter ? (
        <figcaption className="mt-[12px] flex flex-col gap-[8px] pl-[2px]">
          {caption ? (
            <div className="flex items-baseline gap-[10px]">
              {label ? <span className="shrink-0 text-[13px] font-[650] leading-[20px] text-text">{label}</span> : null}
              <span className="text-[13px] leading-[20px] text-text-secondary">{caption}</span>
            </div>
          ) : null}
          {hasFooter ? (
            <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px]">
              {legend}
              {note ? <span className="text-[13px] leading-[18px] text-text-muted">{note}</span> : null}
              <span className="flex-1" />
              {source ? <span className="font-mono text-[12px] leading-[16px] text-text-muted">{source}</span> : null}
            </div>
          ) : null}
        </figcaption>
      ) : null}
    </figure>
  );
}

export function LegendChip({ colour, label }: { colour: FigureColour; label: string }) {
  return (
    <span className="inline-flex items-center gap-[6px] text-[13px] leading-[18px] text-text-muted">
      <span data-hb={colour} className="handbook-hb h-[10px] w-[10px] shrink-0 rounded-[3px] border" />
      {label}
    </span>
  );
}

export function ColourLegend({ colours }: { colours: Iterable<FigureColour> }) {
  const m = useMessage();
  const used = new Set(colours);
  const ordered = LEGEND_ORDER.filter((colour) => used.has(colour));
  if (ordered.length === 0) return null;
  return (
    <>
      {ordered.map((colour) => (
        <LegendChip key={colour} colour={colour} label={m(message(LEGEND_KEY[colour], {}))} />
      ))}
    </>
  );
}

function WriterLegend({ writers }: { writers: Iterable<Writer> }) {
  const m = useMessage();
  const used = new Set(writers);
  const ordered = (['host', 'container', 'external'] as const).filter((writer) => used.has(writer));
  return (
    <>
      {ordered.map((writer) => (
        <LegendChip key={writer} colour={WRITER_COLOUR[writer]} label={m(message(WRITER_KEY[writer], {}))} />
      ))}
    </>
  );
}

type Pair = [string, string];

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function pairs(value: unknown): Pair[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => (Array.isArray(entry) ? [text(entry[0]), text(entry[1])] : [text(entry), '']));
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    : [];
}

interface FigureSpec {
  caption: string | null;
  source: string | null;
  body: Record<string, unknown>;
}

export function parseFigureSpec(yamlText: string): FigureSpec {
  const parsed: unknown = parse(yamlText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw Object.assign(new Error('expected a YAML mapping'), {
      failure: productFailure('handbook_figure_mapping_invalid', {}),
    });
  const body = parsed as Record<string, unknown>;
  return {
    caption: body.caption ? text(body.caption) : null,
    source: body.source ? text(body.source) : null,
    body,
  };
}

function referenceOf(note: string): { before: string; target: string } | null {
  const at = note.indexOf('→');
  if (at < 0) return null;
  const target = note.slice(at + 1).trim();
  return target ? { before: note.slice(0, at).trim(), target } : null;
}

const TARGET_SLOT = '\uE000';

function FieldNote({ note }: { note: string }) {
  const m = useMessage();
  const reference = referenceOf(note);
  if (!reference) return <>{note}</>;
  const sentence = m(message('handbook.figure.pointsTo', { target: TARGET_SLOT }));
  return (
    <span data-field-reference={reference.target}>
      {reference.before ? `${reference.before}${/[，、：；]$/u.test(reference.before) ? '' : ' '}` : null}
      {sentence.split(TARGET_SLOT).map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? <span className="font-mono text-[12px] text-text">{reference.target}</span> : null}
          {part}
        </Fragment>
      ))}
    </span>
  );
}

function TableCard({ table, writer }: { table: Record<string, unknown>; writer: Writer }) {
  return (
    <div
      data-hb={WRITER_COLOUR[writer]}
      className="handbook-hb-card flex flex-col overflow-hidden rounded-[6px] border bg-surface"
    >
      <div className="handbook-hb flex items-baseline justify-between gap-[8px] border-0 px-[10px] py-[6px]">
        <span className="font-mono text-[13px] font-bold leading-[18px] text-text">{text(table.name)}</span>
        {table.note ? (
          <span className="text-right text-[12px] leading-[18px] text-text-secondary">{text(table.note)}</span>
        ) : null}
      </div>
      <div className="grid grid-cols-[max-content_minmax(0,1fr)]">
        {pairs(table.fields).map(([field, note]) => (
          <div key={field} className="contents">
            <span className="border-t border-border py-[5px] pl-[10px] pr-[12px] font-mono text-[13px] leading-[18px] text-text">
              {field}
            </span>
            <span className="border-t border-border py-[5px] pr-[10px] text-[13px] leading-[18px] text-text-secondary">
              <FieldNote note={note} />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function FigureTables({ spec, number }: { spec: FigureSpec; number: string | null }) {
  const groups = list(spec.body.groups);
  const writers = groups.map((group) => writerOf(group.writer));
  return (
    <FigureFrame
      number={number}
      kind="tables"
      caption={spec.caption}
      source={spec.source}
      legend={<WriterLegend writers={writers} />}
    >
      <div className="flex flex-wrap items-start gap-[20px]">
        {groups.map((group, index) => {
          const writer = writerOf(group.writer);
          return (
            <div key={`${text(group.name)}-${index}`} className="flex min-w-[260px] flex-1 flex-col gap-[10px]">
              <div className="flex items-baseline justify-between gap-[8px]">
                <span className="font-mono text-[13px] font-bold leading-[18px] text-text">{text(group.name)}</span>
                {group.note ? (
                  <span className="text-[13px] leading-[18px] text-text-muted">{text(group.note)}</span>
                ) : null}
              </div>
              {list(group.tables).map((table) => (
                <TableCard key={text(table.name)} table={table} writer={writer} />
              ))}
            </div>
          );
        })}
      </div>
    </FigureFrame>
  );
}

export function FigureRecords({ spec, number }: { spec: FigureSpec; number: string | null }) {
  const records = list(spec.body.records);
  return (
    <FigureFrame
      number={number}
      kind="records"
      caption={spec.caption}
      source={spec.source}
      note={spec.body.captured ? text(spec.body.captured) : null}
      legend={<WriterLegend writers={records.map((record) => writerOf(record.writer))} />}
    >
      <ol className="m-0 flex list-none flex-col gap-[12px] p-0">
        {records.map((record, index) => {
          const writer = writerOf(record.writer);
          const title =
            record.seq !== undefined ? `${text(record.table)}（seq ${text(record.seq)}）` : text(record.table);
          return (
            <li key={index} className="flex items-start gap-[12px]">
              <div className="flex w-[88px] shrink-0 flex-col pt-[6px]">
                <span className="font-mono text-[13px] leading-[18px] text-text">{text(record.time)}</span>
                <span className="text-[12px] leading-[16px] text-text-muted">{text(record.label)}</span>
              </div>
              <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border border-border-strong font-mono text-[12px] leading-[16px] text-text-secondary">
                {index + 1}
              </span>
              <div
                data-hb={WRITER_COLOUR[writer]}
                className="handbook-hb-card flex min-w-0 flex-1 flex-col overflow-hidden rounded-[6px] border bg-surface"
              >
                <div className="handbook-hb flex items-baseline justify-between gap-[8px] border-0 px-[10px] py-[5px]">
                  <span className="font-mono text-[13px] font-bold leading-[18px] text-text">{title}</span>
                  {record.db ? (
                    <span className="text-[12px] leading-[18px] text-text-secondary">{text(record.db)}</span>
                  ) : null}
                </div>
                <div className="flex flex-col py-[4px]">
                  {pairs(record.fields).map(([field, value]) => (
                    <div key={field} className="flex gap-[8px] px-[10px] py-[1px]">
                      <span className="w-[144px] shrink-0 font-mono text-[13px] leading-[18px] text-text-muted">
                        {field}
                      </span>
                      <span className="min-w-0 flex-1 break-all font-mono text-[13px] leading-[18px] text-text">
                        {value}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </FigureFrame>
  );
}

export function FigureTimeline({ spec, number }: { spec: FigureSpec; number: string | null }) {
  const groups = list(spec.body.groups);
  const end = spec.body.end ? text(spec.body.end) : null;
  return (
    <FigureFrame
      number={number}
      kind="timeline"
      caption={spec.caption}
      source={spec.source}
      legend={end ? <ColourLegend colours={['hberror']} /> : null}
    >
      <div className="flex items-stretch gap-[12px] overflow-x-auto">
        {groups.map((group, groupIndex) => {
          const cells = pairs(group.cells);
          return (
            <div
              key={groupIndex}
              className="flex min-w-[128px] flex-col gap-[6px]"
              style={{ flexGrow: Math.max(cells.length, 1), flexBasis: 0 }}
            >
              <div className="flex flex-col gap-[4px]">
                <span className="text-[13px] leading-[18px] text-text-secondary">{text(group.label)}</span>
                <span className="h-px bg-border-strong" />
              </div>
              <div className="flex gap-[4px]">
                {cells.map(([step, wait]) => (
                  <div
                    key={step}
                    className="flex min-w-[36px] flex-1 flex-col items-center gap-[2px] rounded-[4px] bg-surface px-[4px] py-[7px]"
                  >
                    <span className="whitespace-nowrap font-mono text-[13px] font-bold leading-[18px] text-text">
                      {step}
                    </span>
                    <span className="whitespace-nowrap text-[12px] leading-[16px] text-text-secondary">{wait}</span>
                  </div>
                ))}
              </div>
              {group.total ? (
                <span className="whitespace-nowrap text-right text-[13px] leading-[18px] text-text-muted">
                  {text(group.total)}
                </span>
              ) : null}
            </div>
          );
        })}
        {end ? (
          <div className="flex shrink-0 flex-col pt-[26px]">
            <div
              data-hb="hberror"
              className="handbook-hb flex h-[46px] items-center justify-center rounded-[4px] border px-[10px] text-[13px] font-semibold leading-[18px] text-text"
            >
              {end}
            </div>
          </div>
        ) : null}
      </div>
    </FigureFrame>
  );
}
