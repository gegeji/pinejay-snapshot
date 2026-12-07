import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Minus, Plus } from 'lucide-react';

import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import type { LearnedSectionSummary } from '../../hooks/useCourses';
import { cn } from '../../lib/cn';
import { Button } from '../../components/ui/Button';
import type { GraphLayout, GraphLoop, GraphModule, GraphNode } from './courseGraph';
import { sectionName } from './courseLabels';
import { canvasMeasure, fitText } from './fitText';
import { PointPreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from './CoursePointPreview';
import { placePreview, type Rect } from './previewPlacement';
import { centredView } from './mapView';

const MIN_SCALE = 0.4;
const MAX_SCALE = 1.8;

interface View {
  x: number;
  y: number;
  k: number;
}

interface Pt {
  x: number;
  y: number;
}

function makeProjection(layout: GraphLayout, narrow: boolean) {
  const axisY = layout.rise + 130;
  const axisX = 150;
  const width = narrow ? axisX + layout.rise + 190 : layout.length;
  const height = narrow ? layout.length : axisY + 150;
  const pt = (u: number, v: number): Pt => (narrow ? { x: axisX + v, y: u } : { x: u, y: axisY - v });
  return { pt, width, height, axisX, axisY };
}

type Projection = ReturnType<typeof makeProjection>;

function loopCurve(loop: GraphLoop, project: Projection['pt']): { d: string; arrow: string | null } {
  const pts = [loop.from, ...loop.nodes.map((n) => ({ u: n.u, v: n.v }))];
  const first = pts[1];
  const p = (u: number, v: number) => {
    const { x, y } = project(u, v);
    return `${x} ${y}`;
  };
  let d = `M${p(loop.from.u, loop.from.v)} `;
  d += `C ${p(loop.from.u + (first.u - loop.from.u) * 0.1, loop.from.v + (first.v - loop.from.v) * 0.75)}, ${p(first.u - (first.u - loop.from.u) * 0.4, first.v)}, ${p(first.u, first.v)} `;
  for (const node of pts.slice(2)) d += `L ${p(node.u, node.v)} `;
  const last = pts[pts.length - 1];
  if (!loop.to) return { d, arrow: null };
  const end = { u: loop.to.u, v: loop.to.v + 14 };
  d += `C ${p(last.u + (end.u - last.u) * 0.4, last.v)}, ${p(end.u - (end.u - last.u) * 0.1, end.v + (last.v - end.v) * 0.75)}, ${p(end.u, end.v)}`;
  const tip = project(loop.to.u, loop.to.v + 4);
  const a = project(loop.to.u - 5, loop.to.v + 14);
  const b = project(loop.to.u + 5, loop.to.v + 14);
  return { d, arrow: `${a.x},${a.y} ${tip.x},${tip.y} ${b.x},${b.y}` };
}

function nodesOf(layout: GraphLayout): GraphNode[] {
  return [...layout.modules.flatMap((module) => module.nodes), ...layout.loops.flatMap((loop) => loop.nodes)];
}

function Legend() {
  const m = useMessage();
  return (
    <div
      data-map-legend
      className="flex items-center gap-[14px] rounded-md bg-surface/85 px-[12px] py-[8px] text-meta text-text-muted"
    >
      <span className="flex items-center gap-[6px]">
        <span className="block h-[3px] w-[18px] shrink-0 bg-text-secondary" />
        {m(productMessage('courses.ui.mainPath', {}))}
      </span>
      <span className="flex items-center gap-[6px]">
        <span className="block h-0 w-[18px] shrink-0 border-t-2 border-dashed border-accent" />
        {m(productMessage('courses.live.legendDetour', {}))}
      </span>
      <span className="flex items-center gap-[6px]">
        <span className="block h-0 w-[18px] shrink-0 border-t-2 border-dashed border-text-disabled" />
        {m(productMessage('courses.live.legendFuture', {}))}
      </span>
    </div>
  );
}

function UnmappedLine({
  sections,
  selectedId,
  onSelect,
  className,
  below = false,
}: {
  sections: readonly LearnedSectionSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  className?: string;
  below?: boolean;
}) {
  const m = useMessage();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <div data-unmapped-learning-records className={cn('relative flex flex-col gap-[6px]', className)}>
      {open && !below ? (
        <ul className="flex max-h-[220px] w-[260px] flex-col overflow-y-auto rounded-md border border-border bg-surface p-[4px] shadow-[var(--menu-shadow)]">
          {sections.map((section) => (
            <li key={section.id}>
              <button
                type="button"
                data-unmapped-section={section.id}
                aria-pressed={section.id === selectedId}
                onClick={() => onSelect(section.id)}
                className={cn(
                  'focus-ring w-full rounded-xs px-[8px] py-[5px] text-left text-row outline-none hover:bg-hover',
                  section.id === selectedId ? 'font-semibold text-text' : 'text-text-secondary',
                )}
              >
                {sectionName(m, locale, section)}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="focus-ring flex w-fit items-center gap-[2px] rounded-md bg-surface/85 px-[10px] py-[6px] text-meta text-text-secondary outline-none hover:text-text"
      >
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        {m(productMessage('courses.live.unmapped', { n: sections.length }))}
      </button>
      {open && below ? (
        <ul
          className="absolute left-0 top-full mt-1 flex max-h-[220px] w-[260px] flex-col overflow-y-auto rounded-md border border-border bg-surface p-[4px] shadow-[var(--menu-shadow)]"
          style={{ zIndex: 20 }}
        >
          {sections.map((section) => (
            <li key={section.id}>
              <button
                type="button"
                data-unmapped-section={section.id}
                aria-pressed={section.id === selectedId}
                onClick={() => onSelect(section.id)}
                className={cn(
                  'focus-ring w-full rounded-xs px-[8px] py-[5px] text-left text-row outline-none hover:bg-hover',
                  section.id === selectedId ? 'font-semibold text-text' : 'text-text-secondary',
                )}
              >
                {sectionName(m, locale, section)}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function CourseMapCanvas({
  layout,
  numbers,
  narrow,
  selectedId,
  onSelect,
  recenterKey,
  insetRight = 0,
  insetBottom = 0,
}: {
  layout: GraphLayout;
  numbers: ReadonlyMap<string, number>;
  narrow: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  recenterKey: number;
  insetRight?: number;
  insetBottom?: number;
}) {
  const m = useMessage();
  const locale = useLocale();
  const proj = useMemo(() => makeProjection(layout, narrow), [layout, narrow]);
  const { pt } = proj;
  const frame = useRef<HTMLDivElement | null>(null);
  const [view, setViewRaw] = useState<View>({ x: 0, y: 0, k: 1 });
  const [family, setFamily] = useState('system-ui');
  const setView = useCallback(
    (next: View | ((v: View) => View)) =>
      setViewRaw((v) => {
        const target = typeof next === 'function' ? next(v) : next;
        const el = frame.current;
        if (!el || el.clientWidth === 0) return target;
        const margin = 160;
        const w = proj.width * target.k;
        const h = proj.height * target.k;
        const visibleW = Math.max(margin, el.clientWidth - insetRight);
        const visibleH = Math.max(margin, el.clientHeight - insetBottom);
        return {
          k: target.k,
          x: Math.min(Math.max(target.x, Math.min(margin, w) - w), visibleW - Math.min(margin, w)),
          y: Math.min(Math.max(target.y, Math.min(margin, h) - h), visibleH - Math.min(margin, h)),
        };
      }),
    [insetBottom, insetRight, proj.height, proj.width],
  );
  const viewRef = useRef(view);
  viewRef.current = view;
  const drag = useRef<{ px: number; py: number; vx: number; vy: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [tip, setTip] = useState<{
    node: GraphNode;
    x: number;
    top: number;
    bottom: number;
    avoid: Rect[];
  } | null>(null);
  const current = layout.currentNode;
  const currentSection = current?.section ?? null;
  const nodes = useMemo(() => nodesOf(layout), [layout]);
  const selectedNode = selectedId ? (layout.nodeBySection.get(selectedId) ?? null) : null;
  useLayoutEffect(() => {
    if (frame.current) setFamily(getComputedStyle(frame.current).fontFamily || 'system-ui');
  }, []);
  const measure = (weight: number) => canvasMeasure(`${weight} 12px ${family}`);

  const centre = useCallback(() => {
    const el = frame.current;
    if (!el) return;
    const focus =
      (selectedId ? layout.nodeBySection.get(selectedId) : null) ??
      current ??
      [...layout.modules.flatMap((module) => module.nodes)].reverse().find((node) => node.section) ??
      null;
    const k = viewRef.current.k;
    const at = focus ? pt(focus.u, focus.v) : { x: 0, y: 0 };
    setView(
      centredView({
        at,
        k,
        width: el.clientWidth,
        height: el.clientHeight,
        insetRight,
        insetBottom,
        narrow,
      }),
    );
  }, [current, insetBottom, insetRight, layout.modules, layout.nodeBySection, narrow, pt, selectedId, setView]);

  const centredFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const token = `${recenterKey}:${narrow}:${current?.id ?? ''}:${selectedId ?? ''}:${Math.round(layout.length)}`;
    if (centredFor.current === token) return;
    centredFor.current = token;
    centre();
  }, [centre, current?.id, layout.length, narrow, recenterKey, selectedId]);

  const zoom = useCallback(
    (factor: number) => {
      const el = frame.current;
      const cx = (el?.clientWidth ?? 0) / 2;
      const cy = (el?.clientHeight ?? 0) / 2;
      setView((v) => {
        const k = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.k * factor));
        const ratio = k / v.k;
        return { k, x: cx - (cx - v.x) * ratio, y: cy - (cy - v.y) * ratio };
      });
    },
    [setView],
  );

  useEffect(() => {
    const el = frame.current;
    if (!el) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1);
      else setView((v) => ({ ...v, x: v.x - event.deltaX, y: v.y - event.deltaY }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoom, setView]);

  const pick = (id: string) => {
    if (!suppressClick.current) onSelect(id);
  };

  const [cardAside, setCardAside] = useState(false);
  const cardTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(cardTimer.current), []);
  const hideTip = () => {
    setTip(null);
    window.clearTimeout(cardTimer.current);
    cardTimer.current = window.setTimeout(() => setCardAside(false), 160);
  };

  const showTip = (node: GraphNode, target: HTMLElement) => {
    if (narrow || !frame.current || !node.section) return;
    window.clearTimeout(cardTimer.current);
    setCardAside(true);
    const box = target.getBoundingClientRect();
    const host = frame.current.getBoundingClientRect();
    const avoid = ['[data-current-label]', '[data-module-title]'].flatMap((selector) =>
      [...(frame.current?.querySelectorAll(selector) ?? [])].flatMap((element) => {
        const found = element.getBoundingClientRect();
        return found.width > 0
          ? [
              {
                left: found.left - host.left,
                top: found.top - host.top,
                right: found.right - host.left,
                bottom: found.bottom - host.top,
              },
            ]
          : [];
      }),
    );
    setTip({
      avoid,
      node,
      x: box.left - host.left + box.width / 2,
      top: box.top - host.top,
      bottom: box.bottom - host.top,
    });
  };

  const sectionAria = (section: LearnedSectionSummary) =>
    m(productMessage('courses.ui.sectionAria', { ordinal: section.ordinal, summary: sectionName(m, locale, section) }));

  const numberOf = (node: GraphNode): number =>
    node.section ? (numbers.get(node.section.id) ?? node.section.ordinal) : 0;

  const shown = (name: string, suffix: string, room: number, weight: number): string => {
    const measureText = measure(weight);
    if (!measureText) return name;
    return fitText(name, room - measureText(suffix) - 1, measureText);
  };

  const moduleTitle = (module: GraphModule) => {
    const name = module.entry.label;
    const suffix =
      module.count > 0
        ? `${m(productMessage('courses.detail.separator', {}))}${m(productMessage('courses.live.countSuffix', { n: module.count }))}`
        : '';
    return { name, suffix };
  };

  const loopLabel = (loop: GraphLoop) => {
    const first = loop.nodes[0].section;
    const text = loop.label.text ?? (first ? sectionName(m, locale, first) : '');
    const suffix =
      loop.label.count > 1
        ? `${m(productMessage('courses.detail.separator', {}))}${m(productMessage('courses.live.countSuffix', { n: loop.label.count }))}`
        : '';
    return { text, suffix };
  };

  const chipRow = narrow && layout.unmapped.length > 0;
  return (
    <div className="absolute inset-0">
      {chipRow ? (
        <div
          className="absolute inset-x-0 top-0 flex h-[36px] items-center border-b border-border bg-canvas px-3"
          style={{ zIndex: 5 }}
        >
          <UnmappedLine sections={layout.unmapped} selectedId={selectedId} onSelect={onSelect} below />
        </div>
      ) : null}
      <div
        ref={frame}
        style={{ top: chipRow ? 36 : 0 }}
        data-course-map
        data-learning-map
        role="group"
        aria-label={m(productMessage('courses.ui.learningPath', {}))}
        className="absolute inset-x-0 bottom-0 cursor-grab touch-none select-none active:cursor-grabbing overflow-hidden bg-canvas"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          drag.current = {
            px: event.clientX,
            py: event.clientY,
            vx: viewRef.current.x,
            vy: viewRef.current.y,
            moved: false,
          };
        }}
        onPointerMove={(event) => {
          const d = drag.current;
          if (!d) return;
          const dx = event.clientX - d.px;
          const dy = event.clientY - d.py;
          if (!d.moved && Math.hypot(dx, dy) < 5) return;
          if (!d.moved) {
            d.moved = true;
            hideTip();
            frame.current?.setPointerCapture?.(event.pointerId);
          }
          setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
        }}
        onPointerUp={() => {
          if (drag.current?.moved) {
            suppressClick.current = true;
            window.setTimeout(() => {
              suppressClick.current = false;
            }, 0);
          }
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        <div
          data-map-layer
          className="absolute left-0 top-0 origin-top-left"
          style={{
            width: proj.width,
            height: proj.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`,
          }}
        >
          <svg width={proj.width} height={proj.height} className="absolute left-0 top-0 overflow-visible" aria-hidden>
            {layout.modules.map((module, index) => {
              const fill =
                module.state === 'active'
                  ? 'color-mix(in srgb, var(--item-current) 55%, transparent)'
                  : module.state === 'past'
                    ? 'var(--bg-hover)'
                    : 'transparent';
              const a = pt(module.start, 0);
              const b = pt(module.end, 0);
              const rect = narrow
                ? { x: -4000, y: a.y, width: 8000 + proj.width, height: b.y - a.y }
                : { x: a.x, y: -4000, width: b.x - a.x, height: proj.height + 8000 };
              return (
                <g key={module.entry.id} data-chapter-band={module.entry.id} data-band-state={module.state}>
                  <rect {...rect} style={{ fill }} />
                  {index > 0 ? (
                    narrow ? (
                      <line x1={-4000} x2={proj.width + 4000} y1={a.y} y2={a.y} stroke="var(--border)" />
                    ) : (
                      <line x1={a.x} x2={a.x} y1={-4000} y2={proj.height + 4000} stroke="var(--border)" />
                    )
                  ) : null}
                </g>
              );
            })}
            {(() => {
              const start = pt(0, 0);
              const split = pt(layout.traveledUntil, 0);
              const end = pt(layout.length, 0);
              return (
                <>
                  {layout.traveledUntil > 0 ? (
                    <line
                      data-main-connector-state="completed"
                      x1={start.x}
                      y1={start.y}
                      x2={split.x}
                      y2={split.y}
                      stroke="var(--text-secondary)"
                      strokeWidth="3"
                    />
                  ) : null}
                  <line
                    data-main-connector-state="future"
                    x1={split.x}
                    y1={split.y}
                    x2={end.x}
                    y2={end.y}
                    stroke="var(--text-disabled)"
                    strokeWidth="2"
                    strokeDasharray="5 6"
                  />
                </>
              );
            })()}
            {layout.loops.map((loop) => {
              const { d, arrow } = loopCurve(loop, pt);
              const nested = loop.depth > 1;
              return (
                <g key={loop.id} data-detour-loop={loop.id} data-detour-depth={loop.depth}>
                  <path
                    d={d}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={nested ? 1.6 : 2}
                    strokeDasharray={nested ? '4 4' : '5 4'}
                  />
                  {arrow ? <polygon points={arrow} fill="var(--accent)" /> : null}
                </g>
              );
            })}
            {nodes.map((node) => {
              const at = pt(node.u, node.v);
              const isCurrent = current?.id === node.id;
              const selected =
                !isCurrent && selectedId !== null && layout.nodeBySection.get(selectedId)?.id === node.id;
              const hovered = tip?.node.id === node.id;
              if (node.kind === 'detour') {
                const r = node.depth > 1 ? 4 : 4.5;
                return (
                  <g key={node.id}>
                    {isCurrent ? (
                      <circle
                        cx={at.x}
                        cy={at.y}
                        r="10"
                        fill="var(--item-current)"
                        stroke="var(--accent)"
                        strokeWidth="2.5"
                      />
                    ) : null}
                    {hovered && !isCurrent ? (
                      <circle
                        data-map-hover-ring
                        cx={at.x}
                        cy={at.y}
                        r="10"
                        fill="var(--item-current)"
                        stroke="var(--accent)"
                        strokeWidth="2"
                      />
                    ) : null}
                    {selected ? (
                      <circle
                        data-map-selected-ring
                        cx={at.x}
                        cy={at.y}
                        r="10"
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth="2.5"
                      />
                    ) : null}
                    <circle
                      cx={at.x}
                      cy={at.y}
                      r={isCurrent ? 3.5 : r}
                      fill={isCurrent ? 'var(--text-secondary)' : 'var(--bg-surface)'}
                      stroke={isCurrent ? 'none' : 'var(--accent)'}
                      strokeWidth="2"
                    />
                  </g>
                );
              }
              const taught = node.section !== null;
              return (
                <g key={node.id}>
                  {isCurrent ? (
                    <circle
                      cx={at.x}
                      cy={at.y}
                      r="12"
                      fill="var(--item-current)"
                      stroke="var(--accent)"
                      strokeWidth="3"
                    />
                  ) : null}
                  {hovered && !isCurrent ? (
                    <circle
                      data-map-hover-ring
                      cx={at.x}
                      cy={at.y}
                      r="11"
                      fill="var(--item-current)"
                      stroke="var(--accent)"
                      strokeWidth="2"
                    />
                  ) : null}
                  {selected ? (
                    <circle
                      data-map-selected-ring
                      cx={at.x}
                      cy={at.y}
                      r="11"
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth="2.5"
                    />
                  ) : null}
                  <circle
                    cx={at.x}
                    cy={at.y}
                    r={taught ? (isCurrent ? 5 : 4.5) : 6}
                    fill={taught ? 'var(--text-secondary)' : 'var(--bg-surface)'}
                    stroke={taught ? 'none' : 'var(--text-disabled)'}
                    strokeWidth={taught ? 0 : 2}
                  />
                </g>
              );
            })}
          </svg>

          {layout.modules.map((module) => {
            const at = pt(module.start, 0);
            const { name, suffix } = moduleTitle(module);
            const stage =
              layout.hasStages && module.stageStart && module.stage
                ? m(productMessage('courses.detail.chapter', { n: module.stage.ordinal, title: module.stage.title }))
                : null;
            const tone =
              module.state === 'active'
                ? 'font-semibold text-accent-text'
                : module.state === 'past'
                  ? 'text-text-muted'
                  : 'text-text-placeholder';
            const end = pt(module.end, 0);
            const visLeft = -view.x / view.k;
            const visTop = -view.y / view.k;
            const wide = Math.min(Math.max(40, end.x - at.x - 24), 380);
            const left = narrow ? 12 : Math.max(at.x + 16, Math.min(visLeft + 12, end.x - 12 - wide));
            const top = narrow
              ? Math.max(at.y + (stage ? 26 : 8), Math.min(visTop + 8, end.y - 52))
              : proj.axisY - layout.rise - 24;
            const width = narrow ? proj.axisX - 28 : wide;
            const titleTop = top;
            return (
              <div key={module.entry.id}>
                {stage ? (
                  <div
                    className="absolute w-max max-w-[320px] truncate text-caption text-text-muted"
                    style={{ left: narrow ? 12 : at.x + 16, top: narrow ? at.y + 8 : proj.axisY - layout.rise - 46 }}
                  >
                    {stage}
                  </div>
                ) : null}
                <div
                  data-module-title={module.entry.id}
                  title={`${name}${suffix}`}
                  className={cn(
                    'absolute text-meta',
                    narrow ? 'line-clamp-2 break-words' : 'overflow-hidden whitespace-nowrap',
                    tone,
                  )}
                  style={{ left, top: titleTop, width }}
                >
                  {shown(name, suffix, narrow ? width * 2 - 14 : width, module.state === 'active' ? 600 : 400)}
                  {suffix ? <span className="whitespace-nowrap">{suffix}</span> : null}
                </div>
              </div>
            );
          })}

          {layout.loops.map((loop) => {
            const { text, suffix } = loopLabel(loop);
            if (narrow) {
              const centreU = (loop.nodes[0].u + loop.nodes[loop.nodes.length - 1].u) / 2;
              const at = pt(centreU, loop.nodes[0].v);
              return (
                <div
                  key={loop.id}
                  data-detour-label={loop.id}
                  title={`${text}${suffix}`}
                  className="pointer-events-none absolute overflow-hidden whitespace-nowrap text-meta text-accent-text"
                  style={{ left: at.x + 10, top: at.y - 9, width: 140 }}
                >
                  {shown(text, suffix, 140, 400)}
                  {suffix}
                </div>
              );
            }
            const left = pt(loop.label.left, 0).x;
            const right = pt(loop.label.right, 0).x;
            const top = proj.axisY - loop.label.v - 16;
            return (
              <div
                key={loop.id}
                data-detour-label={loop.id}
                title={`${text}${suffix}`}
                className="pointer-events-auto absolute overflow-hidden whitespace-nowrap text-meta text-accent-text"
                style={{
                  left,
                  top,
                  width: Math.max(24, right - left),
                  textAlign: loop.label.align === 'right' ? 'right' : 'center',
                }}
              >
                {shown(text, suffix, Math.max(24, right - left), 400)}
                {suffix}
              </div>
            );
          })}

          {nodes.map((node) => {
            const section = node.section;
            if (!section) return null;
            const at = pt(node.u, node.v);
            const isCurrent = current?.id === node.id;
            const selected = selectedId !== null && layout.nodeBySection.get(selectedId)?.id === node.id;
            const size = narrow ? 22 : 20;
            return (
              <button
                key={node.id}
                type="button"
                data-section-node={section.id}
                data-branch-from-main={node.kind === 'detour' ? '' : undefined}
                data-main-path-node={node.kind === 'main' ? layout.modules[node.moduleIndex].entry.id : undefined}
                data-current-main-path={isCurrent ? 'true' : undefined}
                aria-label={sectionAria(section)}
                aria-pressed={selected}
                onClick={() => pick(section.id)}
                onPointerEnter={(event) => showTip(node, event.currentTarget)}
                onPointerLeave={hideTip}
                onFocus={(event) => showTip(node, event.currentTarget)}
                onBlur={hideTip}
                className="focus-ring absolute rounded-full outline-none"
                style={{ left: at.x - size / 2, top: at.y - size / 2, width: size, height: size }}
              />
            );
          })}

          {current?.section ? (
            <div
              data-current-label
              className="pointer-events-none absolute w-[88px] text-center text-meta font-semibold text-accent-text"
              style={
                narrow
                  ? { left: pt(current.u, current.v).x - 112, top: pt(current.u, current.v).y - 8, textAlign: 'right' }
                  : { left: pt(current.u, current.v).x - 44, top: pt(current.u, current.v).y + 18 }
              }
            >
              {m(
                productMessage('courses.detail.metaOrdinal', {
                  n: numbers.get(current.section.id) ?? current.section.ordinal,
                }),
              )}
            </div>
          ) : null}

          {selectedNode?.section && selectedNode.id !== current?.id ? (
            <div
              data-selected-label
              className="pointer-events-none absolute w-[88px] text-center text-meta font-semibold text-accent-text"
              style={
                narrow
                  ? selectedNode.kind === 'detour'
                    ? {
                        left: pt(selectedNode.u, selectedNode.v).x - 114,
                        top: pt(selectedNode.u, selectedNode.v).y - 8,
                        textAlign: 'right',
                      }
                    : {
                        left: pt(selectedNode.u, selectedNode.v).x + 18,
                        top: pt(selectedNode.u, selectedNode.v).y - 8,
                        textAlign: 'left',
                      }
                  : {
                      left: pt(selectedNode.u, selectedNode.v).x - 44,
                      top:
                        current && Math.abs(current.u - selectedNode.u) < 100
                          ? pt(selectedNode.u, selectedNode.v).y - 36
                          : pt(selectedNode.u, selectedNode.v).y + 18,
                    }
              }
            >
              {m(productMessage('courses.detail.metaOrdinal', { n: numberOf(selectedNode) }))}
            </div>
          ) : null}

          {!narrow && current?.kind === 'main' && currentSection ? (
            <div
              data-current-position
              className={cn(
                'absolute flex w-max max-w-[176px] -translate-x-1/2 flex-col gap-[2px] rounded-md border border-accent bg-surface px-[10px] py-[8px]',
                cardAside && 'invisible',
              )}
              style={{ left: pt(current.u, 0).x, top: proj.axisY + 52 }}
            >
              <div className="text-caption text-accent-text">
                {m(productMessage('courses.live.currentCallout', {}))}
              </div>
              {currentSection.relatedConcepts.length > 0 ? (
                <div className="line-clamp-2 text-meta text-text-secondary">
                  {m(productMessage('courses.detail.focusLabel', {}))}{' '}
                  {currentSection.relatedConcepts.join(m(productMessage('courses.detail.separator', {})))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {tip?.node.section
          ? (() => {
              const placed = placePreview({
                anchorX: tip.x,
                anchorTop: tip.top,
                anchorBottom: tip.bottom,
                width: PREVIEW_WIDTH,
                height: PREVIEW_HEIGHT,
                bounds: {
                  left: 0,
                  right: Math.max(PREVIEW_WIDTH + 16, (frame.current?.clientWidth ?? 0) - insetRight),
                  top: 0,
                  bottom: frame.current?.clientHeight || Number.MAX_SAFE_INTEGER,
                },
                prefer: 'below',
                gap: 8,
                avoid: tip.avoid,
              });
              if (!placed.clear) return null;
              return (
                <PointPreview
                  node={tip.node}
                  n={numberOf(tip.node)}
                  style={{ zIndex: 20, left: placed.left, top: placed.top }}
                />
              );
            })()
          : null}

        {narrow ? null : (
          <div
            className="absolute bottom-4 left-4 flex items-center gap-[16px]"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="flex flex-col overflow-hidden rounded-md border border-border bg-surface">
              <Button
                variant="ghost"
                aria-label={m(productMessage('courses.live.zoomIn', {}))}
                className="h-[32px] w-[34px] rounded-none px-0"
                onClick={() => zoom(1.2)}
              >
                <Plus size={16} aria-hidden />
              </Button>
              <div className="h-px bg-border" />
              <Button
                variant="ghost"
                aria-label={m(productMessage('courses.live.zoomOut', {}))}
                className="h-[32px] w-[34px] rounded-none px-0"
                onClick={() => zoom(1 / 1.2)}
              >
                <Minus size={16} aria-hidden />
              </Button>
            </div>
            <Legend />
          </div>
        )}
        {layout.unmapped.length > 0 && !narrow ? (
          <div className="absolute bottom-[76px] left-4" onPointerDown={(e) => e.stopPropagation()}>
            <UnmappedLine sections={layout.unmapped} selectedId={selectedId} onSelect={onSelect} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
