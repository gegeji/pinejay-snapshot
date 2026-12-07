import { useEffect, useRef, useState } from 'react';
import type {
  InspectionLink,
  InspectionLinkState,
  InspectionNode,
  InspectionScaledPath,
  InspectionTimelineRow,
} from '../../../../src/shared/contracts/issue-inspection';
import { message } from '../../../../src/shared/i18n/messages';
import { useMessage } from '../../i18n';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { cn } from '../../lib/cn';
import { formatClockTime, parseRuntimeTimestamp } from '../../lib/format';
import { StatusDot } from '../ui/StatusDot';

const stroke: Record<InspectionLinkState, string> = {
  happened: 'var(--color-text-secondary)',
  rejected: 'var(--color-danger-text)',
  skipped: 'var(--color-text-disabled)',
};
const labelColor: Record<InspectionLinkState, string> = {
  happened: 'var(--color-text-secondary)',
  rejected: 'var(--color-danger-text)',
  skipped: 'var(--color-text-muted)',
};
const MONO = 'var(--font-mono, ui-monospace, monospace)';

function textWidth(value: string, size: number): number {
  return Array.from(value).reduce((sum, c) => sum + (c.codePointAt(0)! > 0x2e7f ? size : size * 0.6), 0);
}
function lineCount(value: string | undefined, size: number, width: number): number {
  return value ? Math.max(1, Math.ceil(textWidth(value, size) / width)) : 0;
}

const PAD = 20;
const ITEM = { height: 44, gap: 12 };
const RULE = { height: 38, gap: 8 };

interface Box {
  node: InspectionNode;
  x: number;
  y: number;
  width: number;
  height: number;
  header: number;
  subtitle?: string;
  body?: string;
}

function layout(path: InspectionScaledPath, kindLabel: (node: InspectionNode) => string | undefined) {
  const groupsWithNodes = new Set(path.nodes.map((n) => n.group).filter(Boolean));
  const hasBands = (path.groups ?? []).length > 0;
  const boxes: Box[] = path.nodes.map((node) => {
    const width = node.items || node.rules ? 340 : Math.min(320, Math.max(250, textWidth(node.name, 15) + 2 * PAD + 4));
    const inner = width - 2 * PAD;
    const kind = kindLabel(node);
    const subtitle = kind ?? node.note;
    const body = kind ? node.note : undefined;
    const header =
      22 * lineCount(node.name, 15, inner) +
      (subtitle ? 4 + 18 * lineCount(subtitle, 12, inner) : 0) +
      (body ? 16 + 20 * lineCount(body, 14, inner) : 0);
    const rows = node.items
      ? node.items.length * (ITEM.height + ITEM.gap) - ITEM.gap
      : node.rules
        ? node.rules.length * (RULE.height + RULE.gap) - RULE.gap
        : 0;
    const height = Math.max(116, 2 * PAD + header + (rows ? 12 + rows : 0));
    return { node, x: 0, y: 0, width, height, header, subtitle, body };
  });
  const index = new Map(boxes.map((b, i) => [b.node.id, i]));
  const vias: Array<{ id: string; name: string; x: number; width: number; center: number }> = [];
  let x = boxes[0]?.node.group ? 40 : 0;
  boxes.forEach((box, i) => {
    if (i > 0) {
      const via = path.links.find(
        (l) =>
          l.via &&
          !l.returns &&
          Math.min(index.get(l.from)!, index.get(l.to)!) === i - 1 &&
          Math.max(index.get(l.from)!, index.get(l.to)!) === i,
      )?.via;
      const band = via && path.groups?.find((g) => g.id === via);
      if (band && !vias.some((v) => v.id === band.id)) {
        vias.push({ id: band.id, name: band.name, x: x + 150, width: 210, center: x + 255 });
        x += 500;
      } else x += 120;
    }
    box.x = x;
    x += box.width;
  });
  const top = hasBands ? 52 : 12;
  const anchor = (b: Box) =>
    b.node.items?.length
      ? PAD + b.header + 12 + (b.node.items.length * (ITEM.height + ITEM.gap) - ITEM.gap) / 2
      : b.height / 2;
  const middle = top + Math.max(0, ...boxes.map(anchor));
  for (const box of boxes) box.y = middle - anchor(box);
  const tallest = Math.max(0, ...boxes.map((b) => b.y + b.height)) - top;
  const below = path.links.filter((l) => routedBelow(l, index));
  const routeY = top + tallest + 46;
  const height = below.length ? routeY + 30 * (below.length - 1) + 34 : top + tallest + (hasBands ? 32 : 12);
  const bands = (path.groups ?? [])
    .filter((g) => groupsWithNodes.has(g.id))
    .map((g) => {
      const members = boxes.filter((b) => b.node.group === g.id);
      const left = Math.min(...members.map((b) => b.x)) - 40;
      return { id: g.id, name: g.name, x: left, width: Math.max(...members.map((b) => b.x + b.width)) + 22 - left };
    });
  const width = Math.max(x, ...bands.map((b) => b.x + b.width));
  return { boxes, index, vias, bands, middle, routeY, height, width };
}
function routedBelow(link: InspectionLink, index: Map<string, number>): boolean {
  return !!link.returns || index.get(link.to)! !== index.get(link.from)! + 1;
}
function itemCenter(box: Box, name: string): number | null {
  const i = box.node.items?.findIndex((item) => item.name === name) ?? -1;
  return i < 0 ? null : box.y + PAD + box.header + 12 + i * (ITEM.height + ITEM.gap) + ITEM.height / 2;
}

function Arrow({ x, y, direction, color }: { x: number; y: number; direction: 'right' | 'up'; color: string }) {
  const d =
    direction === 'right'
      ? `M${x - 8} ${y - 6} L${x} ${y} L${x - 8} ${y + 6}`
      : `M${x - 6} ${y + 8} L${x} ${y} L${x + 6} ${y + 8}`;
  return <path d={d} fill="none" stroke={color} strokeWidth="2" />;
}

function Links({ path, view }: { path: InspectionScaledPath; view: ReturnType<typeof layout> }) {
  const { boxes, index, vias, middle } = view;
  let below = 0;
  return (
    <>
      {path.links.map((link, n) => {
        const from = boxes[index.get(link.from)!];
        const to = boxes[index.get(link.to)!];
        const color = stroke[link.state];
        if (routedBelow(link, index)) {
          const y = view.routeY + 30 * below++;
          const x1 = from.x + from.width / 2;
          const x2 = to.x + to.width / 2;
          return (
            <g key={n} data-path-link={`${link.from}-${link.to}`}>
              <path
                d={`M${x1} ${from.y + from.height} V${y} H${x2} V${to.y + to.height + 4}`}
                fill="none"
                stroke={color}
                strokeWidth="2"
                strokeDasharray={link.state === 'skipped' ? '6 5' : undefined}
              />
              {link.state !== 'skipped' && <Arrow x={x2} y={to.y + to.height + 4} direction="up" color={color} />}
              {link.label && (
                <text
                  x={(x1 + x2) / 2}
                  y={y - 12}
                  textAnchor="middle"
                  fontSize="13"
                  fontWeight="600"
                  fill={labelColor[link.state]}
                >
                  {link.label}
                </text>
              )}
            </g>
          );
        }
        const x1 = from.x + from.width;
        const x2 = to.x;
        const via = vias.find((v) => v.id === link.via);
        const cut = link.break !== undefined;
        const junction = via ? via.center : (x1 + x2) / 2;
        const end = cut ? junction - 15 : x2;
        const starts = (link.items ?? [])
          .map((name) => itemCenter(from, name))
          .filter((y): y is number => y !== null)
          .map((y) => ({ x: from.x + from.width - PAD, y }));
        const lines = starts.length ? starts : [{ x: x1, y: middle }];
        const dash = link.state === 'skipped' ? '6 5' : undefined;
        return (
          <g key={n} data-path-link={`${link.from}-${link.to}`}>
            {lines.map((s, i) => (
              <path
                key={i}
                d={
                  s.y === middle
                    ? `M${s.x} ${s.y} L${end} ${middle}`
                    : `M${s.x} ${s.y} C${s.x + 120} ${s.y}, ${end - 90} ${middle}, ${end} ${middle}`
                }
                fill="none"
                stroke={color}
                strokeWidth="2"
                strokeDasharray={dash}
              />
            ))}
            {cut ? (
              <>
                <circle cx={junction} cy={middle} r="15" fill="var(--color-surface)" stroke={color} strokeWidth="2" />
                <path
                  d={`M${junction - 7} ${middle - 7} L${junction + 7} ${middle + 7} M${junction + 7} ${middle - 7} L${junction - 7} ${middle + 7}`}
                  stroke={color}
                  strokeWidth="2"
                />
                <path
                  d={`M${junction + 15} ${middle} L${x2} ${middle}`}
                  stroke={stroke.skipped}
                  strokeWidth="2"
                  strokeDasharray="6 5"
                />
                <text
                  x={junction}
                  y={middle - 42}
                  textAnchor="middle"
                  fontSize="13"
                  fontWeight="600"
                  fill={labelColor[link.state]}
                >
                  {link.break}
                </text>
                {link.label && (
                  <text
                    x={junction}
                    y={middle + 40}
                    textAnchor="middle"
                    fontSize="12"
                    fontFamily={MONO}
                    fill={labelColor[link.state]}
                  >
                    {link.label}
                  </text>
                )}
              </>
            ) : (
              <>
                {link.state !== 'skipped' && <Arrow x={x2} y={middle} direction="right" color={color} />}
                {link.label && (
                  <text
                    x={(x1 + x2) / 2}
                    y={middle - 10}
                    textAnchor="middle"
                    fontSize="12"
                    fill={labelColor[link.state]}
                  >
                    {link.label}
                  </text>
                )}
              </>
            )}
          </g>
        );
      })}
    </>
  );
}

const nodeTone = {
  ok: 'border-border-strong bg-surface',
  broken: 'border-[1.5px] border-danger-text bg-surface',
  skipped: 'border-dashed border-text-disabled bg-canvas dark:bg-inset',
};

function NodeBox({ box }: { box: Box }) {
  const m = useMessage();
  const { node } = box;
  const skipped = node.state === 'skipped';
  return (
    <article
      data-path-node={node.id}
      className={cn('absolute rounded-md border p-5 [overflow-wrap:anywhere]', nodeTone[node.state])}
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
    >
      <div style={{ height: box.header }}>
        <h3 className={cn('text-[15px] font-semibold leading-[22px]', skipped ? 'text-text-muted' : 'text-text')}>
          {node.name}
        </h3>
        {box.subtitle && <p className="mt-1 text-[12px] leading-[18px] text-text-muted">{box.subtitle}</p>}
        {box.body && (
          <p
            className={cn(
              'mt-4 text-[14px] leading-5',
              node.state === 'broken' ? 'text-danger-text' : skipped ? 'text-text-muted' : 'text-text',
            )}
          >
            {box.body}
          </p>
        )}
      </div>
      {node.items && (
        <ul className="mt-3 flex flex-col" style={{ gap: ITEM.gap }}>
          {node.items.map((item, i) => (
            <li
              key={i}
              className={cn(
                'flex items-center rounded-sm border border-border bg-canvas px-4 text-[14px] dark:bg-inset',
                item.state === 'skipped' ? 'text-text-muted' : 'text-text',
              )}
              style={{ height: ITEM.height }}
            >
              <span className="truncate" title={item.name}>
                {item.name}
              </span>
            </li>
          ))}
        </ul>
      )}
      {node.rules && (
        <ul className="mt-3 flex flex-col" style={{ gap: RULE.gap }}>
          {node.rules.map((rule, i) => (
            <li
              key={i}
              data-rule-hit={rule.hit ? '' : undefined}
              className={cn(
                'flex items-center justify-between gap-3 rounded-sm px-4 text-[14px]',
                rule.hit && !rule.allowed ? 'bg-danger-soft font-semibold text-danger-text' : 'bg-canvas text-text',
                rule.hit && rule.allowed && 'font-semibold',
              )}
              style={{ height: RULE.height }}
            >
              <span className="truncate" title={rule.name}>
                {rule.name}
              </span>
              {rule.allowed ? (
                <StatusDot tone="positive" className="shrink-0 text-[13px]">
                  {m(message('inspection.allowed', {}))}
                </StatusDot>
              ) : (
                <span className={cn('shrink-0 text-[13px]', rule.hit ? 'text-danger-text' : 'text-text-muted')}>
                  {m(message('inspection.denied', {}))}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function LegendLine({ state }: { state: InspectionLinkState }) {
  return (
    <svg aria-hidden width="18" height="8" viewBox="0 0 18 8" className="shrink-0">
      <path
        d="M1 4 H17"
        stroke={stroke[state]}
        strokeWidth="2"
        strokeDasharray={state === 'skipped' ? '4 3' : undefined}
      />
    </svg>
  );
}

export function ScaledInspectionPath({ path }: { path: InspectionScaledPath }) {
  const m = useMessage();
  const kindLabel = (node: InspectionNode) =>
    node.kind === 'actor'
      ? m(message('inspection.kindActor', {}))
      : node.kind === 'external'
        ? m(message('inspection.kindExternal', {}))
        : node.kind === 'function'
          ? m(message('inspection.kindFunction', {}))
          : undefined;
  const view = layout(path, kindLabel);
  const system = path.scale === 'system';
  const states = new Set(path.links.map((l) => l.state));
  if (path.links.some((l) => l.break !== undefined)) states.add('skipped');
  const legend = (['happened', 'rejected', 'skipped'] as const).filter((s) => states.has(s));
  const legendKey = {
    happened: 'inspection.legendHappened',
    rejected: system ? 'inspection.legendCut' : 'inspection.legendRejected',
    skipped: system ? 'inspection.legendUnreached' : 'inspection.legendSkipped',
  } as const;
  return (
    <section
      data-path-scale={path.scale}
      className="flex min-w-0 flex-col gap-4 rounded-md border border-border bg-surface px-6 py-5"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-text">{m(message('inspection.path', {}))}</h2>
        <ul className="flex flex-wrap items-center gap-[18px] text-[12px] text-text-muted">
          {legend.map((state) => (
            <li key={state} className="flex items-center gap-1.5">
              <LegendLine state={state} />
              {m(message(legendKey[state], {}))}
            </li>
          ))}
        </ul>
      </header>
      <div
        className="max-w-full overflow-x-auto"
        tabIndex={0}
        role="region"
        aria-label={m(message('inspection.path', {}))}
      >
        <div className="relative" style={{ width: view.width, height: view.height }}>
          <svg aria-hidden className="absolute inset-0" width={view.width} height={view.height}>
            {view.bands.map((band) => (
              <g key={band.id}>
                <rect
                  x={band.x}
                  y={0}
                  width={band.width}
                  height={view.height}
                  rx="10"
                  fill="var(--color-inset)"
                  stroke="var(--color-inset-border)"
                />
                <text x={band.x + 22} y={28} fontSize="13" fill="var(--color-text-muted)">
                  {band.name}
                </text>
              </g>
            ))}
            {view.vias.map((band) => (
              <g key={band.id}>
                <rect
                  x={band.x}
                  y={0}
                  width={band.width}
                  height={view.height}
                  rx="8"
                  fill="var(--color-inset)"
                  stroke="var(--color-inset-border)"
                />
                <text x={band.center} y={26} textAnchor="middle" fontSize="13" fill="var(--color-text-muted)">
                  {band.name}
                </text>
              </g>
            ))}
          </svg>
          {view.boxes.map((box) => (
            <NodeBox key={box.node.id} box={box} />
          ))}
          <svg aria-hidden className="pointer-events-none absolute inset-0" width={view.width} height={view.height}>
            <Links path={path} view={view} />
          </svg>
        </div>
      </div>
      {path.timeline?.length ? <Timeline rows={path.timeline} /> : null}
      {path.after && (
        <div className="border-t border-border pt-3 text-[13px] leading-6 text-text-secondary">
          <h3 className="text-[12px] text-text-muted">{m(message('inspection.after', {}))}</h3>
          <p className="whitespace-pre-wrap">{path.after}</p>
        </div>
      )}
    </section>
  );
}

const MINUTE = 60000;
const STEPS = [15, 30, 60, 120, 180, 360, 720, 1440].map((n) => n * MINUTE);
function time(value: string | undefined): number | null {
  return value ? (parseRuntimeTimestamp(value)?.getTime() ?? null) : null;
}

function ticks(start: number, end: number): number[] {
  const step = STEPS.find((s) => (end - start) / s <= 6) ?? STEPS[STEPS.length - 1];
  const first = new Date(start);
  first.setSeconds(0, 0);
  if (step >= 60 * MINUTE) first.setMinutes(0);
  else first.setMinutes(Math.ceil(first.getMinutes() / (step / MINUTE)) * (step / MINUTE));
  if (step >= 1440 * MINUTE) first.setHours(0);
  const out: number[] = [];
  for (let t = first.getTime(); t <= end; t += step) if (t >= start) out.push(t);
  return out;
}

function Timeline({ rows }: { rows: InspectionTimelineRow[] }) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(560, Math.floor(entry.contentRect.width))));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const parsed = rows.map((row) => ({
    row,
    ok: time(row.lastOkAt),
    since: time(row.failingSince),
    fail: time(row.lastFailAt),
    attempts: (row.attempts ?? []).map(time).filter((t): t is number => t !== null),
  }));
  const all = parsed.flatMap((p) => [p.ok, p.since, p.fail, ...p.attempts]).filter((t): t is number => t !== null);
  if (!all.length) return null;
  const floor = new Date(Math.min(...all));
  floor.setMinutes(0, 0, 0);
  const start = floor.getTime();
  const latest = Math.max(...all);
  const end = latest + Math.max(10 * MINUTE, (latest - start) * 0.1);
  const left = 150;
  const x = (t: number) => left + ((t - start) / (end - start)) * (width - left);
  const axis = 18 + 44 * rows.length;
  const height = axis + 26;
  const lastOk = Math.max(...parsed.map((p) => p.ok ?? -Infinity));
  const lastFail = Math.max(...parsed.flatMap((p) => [p.fail ?? -Infinity, ...p.attempts]));
  const iso = (t: number) => new Date(t).toISOString();
  return (
    <div ref={ref} className="flex flex-col gap-2.5 border-t border-border pt-[18px]">
      <h3 className="text-[13px] font-semibold text-text">{m(message('inspection.timeline', {}))}</h3>
      <svg data-path-timeline width={width} height={height} className="block max-w-full">
        <path d={`M${left} ${axis} H${width}`} stroke="var(--color-border-strong)" />
        {ticks(start, end).map((t) => (
          <g key={t}>
            <path d={`M${x(t)} ${axis - 4} V${axis + 4}`} stroke="var(--color-text-disabled)" />
            <text
              x={x(t)}
              y={axis + 20}
              textAnchor="middle"
              fontSize="11"
              fontFamily={MONO}
              fill="var(--color-text-muted)"
            >
              {end - start > 1440 * MINUTE ? format.shortDate(iso(t)) : formatClockTime(iso(t))}
            </text>
          </g>
        ))}
        {parsed.map((p, i) => {
          const y = 40 + 44 * i;
          return (
            <g key={i} data-timeline-row={p.row.name}>
              <text x={0} y={y} fontSize="13" fill="var(--color-text)">
                {p.row.name}
              </text>
              {p.row.cadence && (
                <text x={0} y={y + 16} fontSize="11" fill="var(--color-text-muted)">
                  {p.row.cadence}
                </text>
              )}
              {p.attempts.length ? (
                <>
                  {p.ok !== null && <circle cx={x(p.ok)} cy={y - 2} r="6" fill="var(--color-positive)" />}
                  {p.attempts.map((t) => (
                    <circle key={t} cx={x(t)} cy={y - 2} r="6" fill="var(--color-danger-text)" />
                  ))}
                </>
              ) : (
                <>
                  {p.ok !== null && (
                    <rect
                      x={left}
                      y={y - 6}
                      width={Math.max(2, x(p.ok) - left)}
                      height="12"
                      rx="3"
                      fill="var(--color-positive)"
                    />
                  )}
                  {p.since !== null && (
                    <rect
                      x={x(p.since)}
                      y={y - 6}
                      width={width - x(p.since)}
                      height="12"
                      rx="3"
                      fill="var(--color-danger-text)"
                    />
                  )}
                  {p.since === null && p.fail !== null && (
                    <circle cx={x(p.fail)} cy={y} r="6" fill="var(--color-danger-text)" />
                  )}
                </>
              )}
            </g>
          );
        })}
        {Number.isFinite(lastOk) && (
          <g>
            <path d={`M${x(lastOk)} 20 V${axis - 4}`} stroke="var(--color-text-secondary)" strokeDasharray="3 3" />
            <text x={x(lastOk) + 6} y={14} fontSize="12" fill="var(--color-text-secondary)">
              {m(message('inspection.lastOk', { time: formatClockTime(iso(lastOk)) }))}
            </text>
          </g>
        )}
        {Number.isFinite(lastFail) && (
          <text x={x(lastFail)} y={14} textAnchor="end" fontSize="12" fill="var(--color-danger-text)">
            {m(message('inspection.stillFailing', { time: formatClockTime(iso(lastFail)) }))}
          </text>
        )}
      </svg>
    </div>
  );
}
