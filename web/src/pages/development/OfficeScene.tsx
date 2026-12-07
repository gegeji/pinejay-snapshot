import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import type { OfficeDesk } from '../../../../src/extensions/development/desks';
import {
  Cloud,
  DeskAway,
  DeskNapping,
  DeskWorking,
  DoorFrame,
  PaperPile,
  Plane,
  PLANE_TRANSFORM,
  PlaneTrail,
  PoseCheer,
  PoseWalk,
  Postman,
  Reviewer,
  ReviewStack,
  ReviewTable,
  ShelfBooks,
  ShelfFrame,
  StampedStack,
  StampMachine,
  WALL_NOTE_LINES,
  WALL_NOTES,
  WALL_PIN_SPOTS,
  WallBoard,
  WindowFrame,
} from './officeArt';

const FLOOR_Y = 300;
const ROW_BOTTOM = 324;
const SLOT_X = 422;
export const DESK_W = 236;
const HOST_W = 300;
const HOST_SHIFT = -458;
const HOST_BUBBLE_W = 196;
const BUBBLE_W = DESK_W - 8;
const BUBBLE_BOTTOM = 86;
const BUBBLE_LINE = 18;
const BUBBLE_ROWS = 3;
const MAX_GAP = 56;
const CARD_SCALE = 0.3 / 0.36;
const CARD_FLOOR = 172;
const MIN_SCALE = 0.9;
const FLIGHT_PATH = 'M1104,206 C1036,198 1028,124 1078,106 S1142,80 1146,40';
const PLANE_NOSE = 18;
const SQUEEZE = 0.94;

type BlockKind = 'door' | 'shelf' | 'desk' | 'host' | 'review' | 'wall';

const RANGE: Record<BlockKind, [number, number]> = {
  door: [0, 292],
  shelf: [290, 410],
  desk: [SLOT_X - 14, SLOT_X - 14 + DESK_W],
  host: [SLOT_X - 14, SLOT_X - 14 + HOST_W],
  review: [1008, 1176],
  wall: [1166, 1312],
};

const TOP: Record<Exclude<BlockKind, 'desk' | 'host'>, number> = { door: 150, shelf: 106, review: 190, wall: 96 };
const DESK_TOP = 96;
const HOST_TOP = 18;

export const bubbleLines = (work: number) => (work ? Math.min(work, BUBBLE_ROWS) + (work > BUBBLE_ROWS ? 1 : 0) : 0);
const bubbleHeight = (lines: number) => 12 + lines * BUBBLE_LINE;
const deskTop = (lines: number, host: boolean) =>
  Math.min(host ? HOST_TOP : DESK_TOP, lines ? BUBBLE_BOTTOM - bubbleHeight(lines) - 8 : DESK_TOP);

export type OfficeAct =
  | { kind: 'arrive'; key: number }
  | { kind: 'start'; key: number; slot: number }
  | { kind: 'sent-back'; key: number; slot: number | null }
  | { kind: 'merge'; key: number }
  | { kind: 'return'; key: number; slot: number };

export interface OfficeCounts {
  triage: number;
  todo: number;
  review: number;
  mergeable: number;
  followUp: number;
  mergedUnverified: number;
}

export interface OfficeLabels {
  triage: string;
  todo: string;
  review: string;
  mergeable: string;
  followUp: string;
  state: (desk: OfficeDesk) => string;
  rows: (desk: OfficeDesk) => { rows: Array<{ role: string; title: string; time: string }>; more: string | null };
}

export interface OfficeSeat {
  lines: number;
  host: boolean;
}

export interface PlacedBlock {
  kind: BlockKind;
  slot: number;
  x: number;
}

export interface OfficeRow {
  width: number;
  top: number;
  blocks: PlacedBlock[];
}

export interface OfficeLayout {
  scale: number;
  rows: OfficeRow[];
}

const blockWidth = (kind: BlockKind) => RANGE[kind][1] - RANGE[kind][0];

function greedyRows(widths: number[], limit: number): number {
  let rows = 0;
  let used = Infinity;
  for (const width of widths) {
    if (used + width <= limit + 0.5) used += width;
    else {
      rows += 1;
      used = width;
    }
  }
  return rows;
}

export function balanceRows(widths: number[], rows: number): number[] {
  const n = widths.length;
  const prefix = [0];
  for (const width of widths) prefix.push(prefix.at(-1)! + width);
  const best: number[][] = Array.from({ length: rows + 1 }, () => Array<number>(n + 1).fill(Infinity));
  best[0][0] = 0;
  for (let row = 1; row <= rows; row += 1)
    for (let end = row; end <= n; end += 1)
      for (let start = row - 1; start < end; start += 1)
        best[row][end] = Math.min(best[row][end], Math.max(best[row - 1][start], prefix[end] - prefix[start]));
  const limit = best[rows][n];
  const sizes: number[] = [];
  let used = Infinity;
  for (const width of widths) {
    if (used + width <= limit) {
      sizes[sizes.length - 1] += 1;
      used += width;
    } else {
      sizes.push(1);
      used = width;
    }
  }
  return sizes;
}

export function layoutOffice(available: number, seats: OfficeSeat[]): OfficeLayout {
  const sequence: Array<{ kind: BlockKind; slot: number }> = [
    { kind: 'door', slot: -1 },
    { kind: 'shelf', slot: -1 },
    ...seats.map((seat, slot) => ({ kind: seat.host ? ('host' as const) : ('desk' as const), slot })),
    { kind: 'review', slot: -1 },
    { kind: 'wall', slot: -1 },
  ];
  const widths = sequence.map((block) => blockWidth(block.kind));
  const widest = Math.max(...widths);
  const base = Math.min(1, Math.max(MIN_SCALE, available / widest));
  let count = greedyRows(widths, available / base);
  const tight = Math.min(base, SQUEEZE);
  const squeezed = greedyRows(widths, available / tight);
  if (squeezed < count) count = squeezed;
  const sizes = balanceRows(widths, Math.min(count, widths.length));
  const lines: Array<typeof sequence> = [];
  let index = 0;
  for (const size of sizes) {
    lines.push(sequence.slice(index, index + size));
    index += size;
  }
  const longest = Math.max(...lines.map((line) => line.reduce((sum, block) => sum + blockWidth(block.kind), 0)));
  const scale = Math.min(base, available / longest);
  const width = available / scale;
  const rows = lines.map((line) => {
    const total = line.reduce((sum, block) => sum + blockWidth(block.kind), 0);
    const gap = line.length > 1 ? Math.min(MAX_GAP, (width - total) / (line.length - 1)) : 0;
    const lead = (width - total - gap * (line.length - 1)) / 2;
    let x = lead;
    const blocks = line.map((block) => {
      const placed = { ...block, x };
      x += blockWidth(block.kind) + gap;
      return placed;
    });
    const top = Math.min(
      ...line.map((block) =>
        block.kind === 'desk' || block.kind === 'host'
          ? deskTop(seats[block.slot]?.lines ?? 0, block.kind === 'host')
          : TOP[block.kind],
      ),
    );
    return { width, top, blocks };
  });
  return { scale, rows };
}

let canvas: CanvasRenderingContext2D | null | undefined;

function measured(text: string, size: number, weight: number): number | null {
  if (canvas === undefined) {
    canvas =
      typeof document === 'undefined' || /jsdom/i.test(navigator.userAgent)
        ? null
        : document.createElement('canvas').getContext('2d');
  }
  if (!canvas || !document.body) return null;
  canvas.font = `${weight} ${size}px ${getComputedStyle(document.body).fontFamily}`;
  return canvas.measureText(text).width;
}

export function textWidth(text: string, size = 12, weight = 400): number {
  const real = measured(text, size, weight);
  if (real !== null) return Math.ceil(real);
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) > 0x2e80 ? size : size * 0.6;
  return Math.ceil(width);
}

function fit(text: string, max: number, size = 13, weight = 400): string {
  if (textWidth(text, size, weight) <= max) return text;
  let out = '';
  for (const char of text) {
    if (textWidth(`${out}${char}…`, size, weight) > max) break;
    out += char;
  }
  return `${out}…`;
}

export const DESK_TAG_MAX = 150;

export function fitTag(name: string, detail: string, maxWidth?: number): { shown: string; width: number } {
  const detailWidth = detail ? 8 + textWidth(detail) : 0;
  const shown = maxWidth === undefined ? name : fit(name, Math.max(24, maxWidth - 20 - detailWidth), 12, 600);
  return { shown, width: textWidth(shown, 12, 600) + detailWidth + 20 };
}

function Tag({
  x,
  y,
  name,
  detail,
  maxWidth,
}: {
  x: number;
  y: number;
  name: string;
  detail: string;
  maxWidth?: number;
}) {
  const { shown, width } = fitTag(name, detail, maxWidth);
  return (
    <g data-office-tag>
      {shown === name ? null : <title>{name}</title>}
      <rect
        x={x}
        y={y}
        width={width}
        height={24}
        rx={12}
        fill="var(--office-label)"
        stroke="var(--office-label-border)"
      />
      <text x={x + 10} y={y + 16} fontSize={12} fontWeight={600} fill="var(--text)">
        {shown}
        {detail ? (
          <tspan dx={8} fontWeight={400} fill="var(--text-muted)">
            {detail}
          </tspan>
        ) : null}
      </text>
    </g>
  );
}

function Bubble({
  x,
  tail,
  rows,
  more,
  width = BUBBLE_W,
}: {
  x: number;
  tail: number;
  rows: Array<{ role: string; title: string; time: string }>;
  more: string | null;
  width?: number;
}) {
  const lines = rows.length + (more ? 1 : 0);
  const top = BUBBLE_BOTTOM - bubbleHeight(lines);
  const right = x + width;
  const roleWidth = Math.max(...rows.map((row) => textWidth(row.role, 12))) + 8;
  const cut = rows.some((row) => fit(row.title, 1, 12) !== row.title);
  return (
    <g data-office-bubble data-office-rows={rows.length}>
      {cut || more ? <title>{rows.map((row) => `${row.role} ${row.title} ${row.time}`).join('\n')}</title> : null}
      <path
        d={`M${x + 8},${top} H${right - 8} Q${right},${top} ${right},${top + 8} V${BUBBLE_BOTTOM - 8} Q${right},${BUBBLE_BOTTOM} ${right - 8},${BUBBLE_BOTTOM} H${tail + 12} L${tail + 4},${BUBBLE_BOTTOM + 8} L${tail},${BUBBLE_BOTTOM} H${x + 8} Q${x},${BUBBLE_BOTTOM} ${x},${BUBBLE_BOTTOM - 8} V${top + 8} Q${x},${top} ${x + 8},${top} Z`}
        fill="var(--office-label)"
        stroke="var(--office-label-border)"
      />
      {rows.map((row, index) => {
        const y = top + 19 + index * BUBBLE_LINE;
        const timeWidth = textWidth(row.time, 12);
        const room = width - 20 - roleWidth - timeWidth - 8;
        return (
          <g key={index} data-office-row>
            <text x={x + 10} y={y} fontSize={12} fill="var(--text-muted)">
              {row.role}
            </text>
            <text x={x + 10 + roleWidth} y={y} fontSize={12} fill="var(--text)">
              {fit(row.title, room, 12)}
            </text>
            <text x={right - 10} y={y} fontSize={12} textAnchor="end" fill="var(--text-muted)">
              {row.time}
            </text>
          </g>
        );
      })}
      {more ? (
        <text x={x + 10} y={top + 19 + rows.length * BUBBLE_LINE} fontSize={12} fill="var(--text-muted)">
          {more}
        </text>
      ) : null}
    </g>
  );
}

function Card({
  x,
  children,
  className,
  style,
  walking,
}: {
  x: number;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  walking?: boolean;
}) {
  return (
    <g transform={`translate(${x},${FLOOR_Y - CARD_FLOOR * CARD_SCALE}) scale(${CARD_SCALE})`}>
      <g className={className} style={style}>
        {walking ? <g className="office-step">{children}</g> : children}
      </g>
    </g>
  );
}

const walkFrom = (distance: number) => ({ '--office-from': `${distance}px` }) as CSSProperties;

function Sleep() {
  const marks: Array<[number, number, number]> = [
    [566, 232, 7],
    [576, 220, 8.5],
    [588, 206, 10],
  ];
  return (
    <g
      data-office-zzz
      fill="none"
      stroke="var(--text-muted)"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {marks.map(([x, y, size], index) => (
        <path
          key={size}
          d={`M${x},${y - size} h${size} l${-size},${size} h${size}`}
          className={`office-z office-z-${index}`}
        />
      ))}
    </g>
  );
}

function Desk({
  desk,
  labels,
  act,
  host,
  quiet,
}: {
  desk: OfficeDesk;
  labels: OfficeLabels;
  act: OfficeAct | null;
  host: boolean;
  quiet: boolean;
}) {
  const { rows, more } = labels.rows(desk);
  const seating = act?.kind === 'start' || act?.kind === 'return';
  const merging = host && act?.kind === 'merge';
  const reviewing = desk.work[0]?.role === 'verification';
  const motion = [seating ? 'office-seating' : '', merging ? 'office-merging' : ''].join(' ').trim();
  return (
    <g data-office-desk={desk.id} data-office-state={desk.state} data-office-host={host || undefined}>
      {host ? <HostCorner quiet={quiet} act={merging ? act : null} /> : null}
      {desk.state === 'working' && reviewing ? (
        <g className={`office-reviewing ${motion}`} data-office-pose="review">
          <g className="office-furniture-only">
            <DeskWorking />
          </g>
          <g className="office-body">
            <g className="office-sway">
              <g transform={`translate(${SLOT_X + 20 - 948},0)`}>
                <Reviewer />
              </g>
            </g>
          </g>
        </g>
      ) : desk.state === 'working' ? (
        <g className={`office-typing ${motion}`} data-office-pose="type">
          <DeskWorking />
        </g>
      ) : desk.state === 'present' ? (
        <g className={`office-napping ${motion}`} data-office-pose="nap">
          <g transform={`translate(${SLOT_X - 596},0)`}>
            <DeskNapping />
          </g>
          <Sleep />
        </g>
      ) : (
        <g transform={`translate(${SLOT_X - 776},0)`} data-office-pose="away">
          <DeskAway />
        </g>
      )}
      <Tag x={SLOT_X + 8} y={104} name={desk.name} detail={labels.state(desk)} maxWidth={DESK_TAG_MAX} />
      {rows.length ? (
        <Bubble x={SLOT_X - 10} tail={SLOT_X + 52} rows={rows} more={more} width={host ? HOST_BUBBLE_W : BUBBLE_W} />
      ) : null}
      {act && (act.kind === 'start' || act.kind === 'return') ? (
        <Card key={act.key} x={SLOT_X + 20} className="office-walk" style={walkFrom(-170)} walking>
          <PoseWalk />
        </Card>
      ) : null}
      {act?.kind === 'sent-back' ? (
        <g key={act.key}>
          <g className="office-toss-back">
            <Sheet x={SLOT_X + 110} y={222} />
          </g>
          <Alert x={SLOT_X + 132} y={176} />
        </g>
      ) : null}
      {merging ? <Merge key={act.key} /> : null}
    </g>
  );
}

function HostCorner({ quiet, act }: { quiet: boolean; act: OfficeAct | null }) {
  return (
    <g transform={`translate(${HOST_SHIFT},0)`} data-office-corner>
      <WindowFrame />
      {quiet ? (
        <Moon />
      ) : (
        <g className="office-cloud">
          <Cloud />
        </g>
      )}
      <PlaneTrail />
      <g
        key={act ? `machine-${act.key}` : 'machine'}
        className={act ? 'office-stamp-run' : undefined}
        data-office-machine
      >
        <StampMachine />
      </g>
      <g transform={PLANE_TRANSFORM}>
        <g key={act ? `plane-${act.key}` : 'plane'} className={act ? 'office-back-after-flight' : undefined}>
          <g className="office-hover">
            <Plane />
          </g>
        </g>
      </g>
      {act ? <FlyingPlane key={act.key} /> : null}
    </g>
  );
}

function Alert({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x},${y})`}>
      <g className="office-pop" data-office-alert>
        <rect x={0} y={-22} width={6} height={15} rx={3} fill="var(--warning)" />
        <circle cx={3} cy={-1} r={3.2} fill="var(--warning)" />
      </g>
    </g>
  );
}

function Sheet({ x, y }: { x: number; y: number }) {
  return (
    <rect
      x={x}
      y={y}
      width={26}
      height={30}
      rx={2}
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth={1.2}
    />
  );
}

function Moon() {
  return (
    <g data-office-moon>
      <circle cx={1093} cy={51} r={11} fill="var(--office-lamp)" />
      <circle cx={1098} cy={47} r={9} fill="var(--office-window-night)" />
    </g>
  );
}

function Wall({ notes, red, pinning }: { notes: number; red: number; pinning: boolean }) {
  const shown = Math.max(0, Math.min(WALL_NOTES.length, notes));
  const clip = `office-wall-${shown}`;
  const settled = pinning ? Math.max(0, shown - 1) : shown;
  return (
    <g>
      <WallBoard />
      <clipPath id={clip}>{WALL_NOTES.slice(0, shown)}</clipPath>
      {WALL_NOTES.slice(0, settled)}
      {pinning && shown > 0 ? (
        <g className="office-note-in" data-office-note-in>
          {WALL_NOTES.slice(shown - 1, shown)}
        </g>
      ) : null}
      <g clipPath={`url(#${clip})`}>{WALL_NOTE_LINES}</g>
      {WALL_PIN_SPOTS.slice(0, shown).map(([cx, cy], index) => (
        <circle
          key={`${cx}-${cy}`}
          cx={cx}
          cy={cy}
          r={3.2}
          className={pinning && index === shown - 1 ? 'office-note-in' : undefined}
          fill={index < red ? 'var(--office-pin)' : 'var(--office-frame)'}
          data-office-pin={index < red ? 'red' : 'grey'}
        />
      ))}
    </g>
  );
}

const sheets = (count: number, per: number) => (count > 0 ? Math.max(1, Math.ceil(count / per)) : 0);

interface SceneProps {
  desks: OfficeDesk[];
  counts: OfficeCounts;
  labels: OfficeLabels;
  quiet: boolean;
  act: OfficeAct | null;
}

function Block({ block, scene }: { block: PlacedBlock; scene: SceneProps }) {
  const { counts, labels, act, quiet } = scene;
  switch (block.kind) {
    case 'door': {
      const returning = act?.kind === 'return';
      return (
        <g data-office-block="door">
          <g className={returning ? 'office-door-open' : act?.kind === 'arrive' ? 'office-door-let-in' : undefined}>
            <DoorFrame />
          </g>
          <PaperPile count={sheets(counts.triage, 20)} />
          <g
            key={act?.kind === 'arrive' ? `postman-${act.key}` : 'postman'}
            className={act?.kind === 'arrive' ? 'office-postman-in' : 'office-idle'}
          >
            <g className={act?.kind === 'arrive' ? 'office-postman-steps' : undefined}>
              <g className={act?.kind === 'arrive' ? 'office-postman-bow' : undefined} data-office-postman>
                <Postman />
              </g>
            </g>
          </g>
          <Tag x={214} y={162} name={labels.triage} detail={String(counts.triage)} />
          {act?.kind === 'arrive' ? (
            <g key={`drop-${act.key}`} className="office-hand-over">
              <Sheet x={142} y={232} />
            </g>
          ) : null}
          {returning ? (
            <Card key={`out-${act.key}`} x={40} className="office-walk-out" walking>
              <PoseWalk />
            </Card>
          ) : null}
        </g>
      );
    }
    case 'shelf':
      return (
        <g data-office-block="shelf">
          <ShelfFrame />
          <ShelfBooks count={sheets(counts.todo, 4)} />
          <Tag x={296} y={114} name={labels.todo} detail={String(counts.todo)} />
          {act?.kind === 'sent-back' ? (
            <g key={act.key} className="office-land">
              <Sheet x={330} y={166} />
            </g>
          ) : null}
          {act?.kind === 'start' ? (
            <g key={act.key} className="office-lift">
              <Sheet x={330} y={166} />
            </g>
          ) : null}
        </g>
      );
    case 'desk':
    case 'host': {
      const desk = scene.desks[block.slot];
      if (!desk) return null;
      const mine =
        act && (('slot' in act && act.slot === block.slot) || (act.kind === 'merge' && block.kind === 'host'))
          ? act
          : null;
      return <Desk desk={desk} labels={labels} act={mine} host={block.kind === 'host'} quiet={quiet} />;
    }
    case 'review':
      return (
        <g data-office-block="review">
          <ReviewTable />
          <ReviewStack count={sheets(counts.review, 5)} />
          <Tag x={1014} y={196} name={labels.review} detail={String(counts.review)} />
          {act?.kind === 'sent-back' && act.slot === null ? (
            <g key={act.key}>
              <g className="office-toss-back">
                <Sheet x={1046} y={206} />
              </g>
              <Alert x={1050} y={190} />
            </g>
          ) : null}
          <StampedStack count={sheets(counts.mergeable, 2)} />
          <Tag
            x={1100}
            y={254}
            name={labels.mergeable}
            detail={String(counts.mergeable)}
            maxWidth={RANGE.review[1] - 1102}
          />
        </g>
      );
    case 'wall':
      return (
        <g data-office-block="wall">
          <Wall notes={counts.followUp} red={counts.mergedUnverified} pinning={act?.kind === 'merge'} />
          <Tag
            x={1170}
            y={104}
            name={labels.followUp}
            detail={String(counts.followUp)}
            maxWidth={RANGE.wall[1] - 1174}
          />
        </g>
      );
  }
}

const STAMP_STAND = 515;
const FLIGHT_DELAY = 2_300;
const FLIGHT_MS = 1_600;

function Merge() {
  return (
    <g data-office-merge>
      <Card x={STAMP_STAND} className="office-stamper">
        <g className="office-stamper-in">
          <g className="office-step">
            <PoseWalk />
          </g>
        </g>
        <g className="office-stamper-stand">
          <g className="office-stamper-dip">
            <PoseWalk />
          </g>
        </g>
        <g className="office-stamper-cheer">
          <g className="office-cheer-hop">
            <PoseCheer />
          </g>
        </g>
        <g className="office-stamper-out">
          <g transform={`translate(${CARD_FLOOR + 36},0) scale(-1,1)`}>
            <g className="office-step">
              <PoseWalk />
            </g>
          </g>
        </g>
      </Card>
    </g>
  );
}

function flightFrames(path: SVGPathElement): Keyframe[] {
  const length = path.getTotalLength();
  const steps = 32;
  const frames: Keyframe[] = [];
  for (let step = 0; step <= steps; step += 1) {
    const at = (length * step) / steps;
    const point = path.getPointAtLength(at);
    const ahead = path.getPointAtLength(Math.min(length, at + 2));
    const behind = path.getPointAtLength(Math.max(0, at - 2));
    const angle = (Math.atan2(ahead.y - behind.y, ahead.x - behind.x) * 180) / Math.PI + PLANE_NOSE;
    const progress = step / steps;
    const scale = progress < 0.7 ? 1 : 1 - ((progress - 0.7) / 0.3) * 0.55;
    frames.push({
      offset: progress,
      opacity: step === 0 ? 0 : step === steps ? 0 : 1,
      transform: `translate(${point.x}px, ${point.y}px) rotate(${angle}deg) scale(${scale})`,
    });
  }
  return frames;
}

function FlyingPlane() {
  const plane = useRef<SVGGElement>(null);
  const track = useRef<SVGPathElement>(null);
  useEffect(() => {
    const node = plane.current;
    const path = track.current;
    if (!node || !path || typeof path.getTotalLength !== 'function' || typeof node.animate !== 'function') return;
    const animation = node.animate(flightFrames(path), {
      duration: FLIGHT_MS,
      delay: FLIGHT_DELAY,
      fill: 'both',
      easing: 'ease-in-out',
    });
    return () => animation.cancel();
  }, []);
  return (
    <g data-office-flight>
      <path ref={track} d={FLIGHT_PATH} fill="none" stroke="none" />
      <g ref={plane} style={{ opacity: 0 }}>
        <g transform="translate(-15,-10)">
          <Plane />
        </g>
      </g>
    </g>
  );
}

export function OfficeScene({ layout, title, ...scene }: SceneProps & { layout: OfficeLayout; title: string }) {
  return (
    <div role="img" aria-label={title} className="flex flex-col" data-office-rows={layout.rows.length}>
      {layout.rows.map((row, index) => (
        <svg
          key={index}
          viewBox={`0 ${row.top} ${row.width} ${ROW_BOTTOM - row.top}`}
          aria-hidden
          className="block h-auto w-full"
          data-office-scene
          data-office-quiet={scene.quiet || undefined}
        >
          <rect y={row.top} width={row.width} height={ROW_BOTTOM - row.top} fill="var(--office-bg)" />
          <rect y={FLOOR_Y} width={row.width} height={ROW_BOTTOM - FLOOR_Y} fill="var(--office-floor)" />
          <rect y={FLOOR_Y} width={row.width} height={3} fill="var(--office-floor-line)" />
          {row.blocks.map((block) => (
            <g key={`${block.kind}-${block.slot}`} transform={`translate(${block.x - RANGE[block.kind][0]},0)`}>
              <Block block={block} scene={scene} />
            </g>
          ))}
          {scene.quiet ? (
            <rect
              y={row.top}
              width={row.width}
              height={ROW_BOTTOM - row.top}
              fill="var(--office-night)"
              pointerEvents="none"
            />
          ) : null}
        </svg>
      ))}
    </div>
  );
}
