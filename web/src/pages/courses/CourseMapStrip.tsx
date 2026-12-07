import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';
import type { GraphLayout, GraphNode } from './courseGraph';
import { sectionName } from './courseLabels';
import { PointPreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from './CoursePointPreview';
import { placePreview } from './previewPlacement';

const AXIS = 26;
const HEIGHT = 36;
const HIT_RADIUS = 12;
const EDGE = 48;

function at(u: number, v: number) {
  return { x: u, y: AXIS - v };
}

export function nearestStripNode(nodes: readonly GraphNode[], x: number, y: number): GraphNode | null {
  let best: GraphNode | null = null;
  let bestDistance = HIT_RADIUS;
  for (const node of nodes) {
    if (!node.section) continue;
    const p = at(node.u, node.v);
    const distance = Math.hypot(p.x - x, (p.y - y) * 0.7);
    if (distance < bestDistance || (distance === bestDistance && best === null)) {
      best = node;
      bestDistance = distance;
    }
  }
  return best;
}

export function CourseMapStrip({
  layout,
  narrow,
  currentLabel,
  numbers,
  readingId = null,
  onPick,
}: {
  layout: GraphLayout;
  narrow: boolean;
  currentLabel: string;
  numbers: ReadonlyMap<string, number>;
  readingId?: string | null;
  onPick: (sectionId: string) => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  const scroller = useRef<HTMLDivElement | null>(null);
  const inner = useRef<HTMLDivElement | null>(null);
  const width = layout.length;
  const current = layout.currentNode;
  const [hover, setHover] = useState<GraphNode | null>(null);
  const [preview, setPreview] = useState<{ left: number; top: number } | null>(null);

  const nodes: GraphNode[] = [
    ...layout.modules.flatMap((module) => module.nodes),
    ...layout.loops.flatMap((loop) => loop.nodes),
  ];
  const readingNode = readingId ? (layout.nodeBySection.get(readingId) ?? null) : null;
  const reading = readingNode && readingNode.id !== current?.id ? readingNode : null;
  const panTo = readingNode ?? current;
  const numberOf = (node: GraphNode) => (node.section ? (numbers.get(node.section.id) ?? node.section.ordinal) : 0);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !current) return;
    el.scrollLeft = Math.max(0, current.u - el.clientWidth / 2);
  }, [current, width]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !panTo || el.clientWidth === 0) return;
    if (panTo.u < el.scrollLeft + EDGE || panTo.u > el.scrollLeft + el.clientWidth - EDGE) {
      el.scrollLeft = Math.max(0, panTo.u - el.clientWidth / 2);
    }
  }, [panTo, width]);

  useLayoutEffect(() => {
    const host = scroller.current;
    if (!hover || !host || typeof window === 'undefined') {
      setPreview(null);
      return;
    }
    const box = host.getBoundingClientRect();
    const frame = inner.current?.getBoundingClientRect();
    const x = (frame?.left ?? box.left) + at(hover.u, hover.v).x;
    const placed = placePreview({
      anchorX: x,
      anchorTop: box.top,
      anchorBottom: box.bottom,
      width: PREVIEW_WIDTH,
      height: PREVIEW_HEIGHT,
      bounds: { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight },
      prefer: 'below',
      gap: 4,
    });
    setPreview({ left: placed.left, top: placed.top });
  }, [hover]);

  const split = at(layout.traveledUntil, 0);
  const local = (event: { clientX: number; clientY: number }) => {
    const box = inner.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };
  const labelLeft = reading && current && reading.u < current.u && at(reading.u, 0).x - 10 - 48 >= 0;

  return (
    <div className={narrow ? 'w-full' : 'mx-auto max-w-full'} style={{ width: narrow ? undefined : width }}>
      <div
        ref={scroller}
        data-course-strip
        role="group"
        aria-label={m(productMessage('courses.ui.learningPath', {}))}
        className={cn('overflow-x-auto')}
        onScroll={() => setHover(null)}
      >
        <div ref={inner} className="relative" style={{ width, height: HEIGHT }}>
          <svg width={width} height={HEIGHT} className="absolute left-0 top-0" aria-hidden>
            {layout.modules.slice(1).map((module) => (
              <line
                key={module.entry.id}
                x1={module.start}
                x2={module.start}
                y1={AXIS - 6}
                y2={AXIS + 6}
                stroke="var(--border-strong)"
              />
            ))}
            {layout.traveledUntil > 0 ? (
              <line x1="0" y1={AXIS} x2={split.x} y2={AXIS} stroke="var(--text-secondary)" strokeWidth="2" />
            ) : null}
            <line
              x1={split.x}
              y1={AXIS}
              x2={width}
              y2={AXIS}
              stroke="var(--text-disabled)"
              strokeWidth="1.5"
              strokeDasharray="4 5"
            />
            {layout.loops.map((loop) => {
              const first = loop.nodes[0];
              const last = loop.nodes[loop.nodes.length - 1];
              const from = at(loop.from.u, 0);
              const a = at(first.u, first.v);
              const z = at(last.u, last.v);
              const to = loop.to ? at(loop.to.u, 0) : null;
              const head = `M${from.x} ${from.y} C ${from.x + 2} ${a.y}, ${a.x - 3} ${a.y}, ${a.x} ${a.y} L ${z.x} ${z.y}`;
              const d = to ? `${head} C ${z.x + 3} ${z.y}, ${to.x - 2} ${to.y - 6}, ${to.x} ${to.y}` : head;
              return (
                <path key={loop.id} d={d} fill="none" stroke="var(--accent)" strokeWidth="1.25" strokeDasharray="3 3" />
              );
            })}
            {nodes.map((node) => {
              const p = at(node.u, node.v);
              const isCurrent = current?.id === node.id;
              const taught = node.section !== null;
              return (
                <g key={node.id}>
                  {isCurrent ? (
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r="6.5"
                      fill="var(--item-current)"
                      stroke="var(--accent)"
                      strokeWidth="2"
                    />
                  ) : null}
                  {hover?.id === node.id && !isCurrent ? (
                    <circle
                      data-strip-hover-ring
                      cx={p.x}
                      cy={p.y}
                      r="6"
                      fill="var(--item-current)"
                      stroke="var(--accent)"
                      strokeWidth="1.5"
                    />
                  ) : null}
                  {reading?.id === node.id ? (
                    <circle
                      data-strip-reading-marker
                      cx={p.x}
                      cy={p.y}
                      r="6"
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth="2"
                    />
                  ) : null}
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={node.kind === 'detour' ? 2 : taught ? 2.2 : 3}
                    fill={
                      taught
                        ? node.kind === 'detour'
                          ? 'var(--bg-surface)'
                          : 'var(--text-secondary)'
                        : 'var(--bg-surface)'
                    }
                    stroke={node.kind === 'detour' ? 'var(--accent)' : taught ? 'none' : 'var(--text-disabled)'}
                    strokeWidth={taught && node.kind === 'main' ? 0 : 1.25}
                  />
                </g>
              );
            })}
          </svg>
          <div
            data-strip-hit
            className="absolute inset-0 cursor-pointer"
            onPointerMove={(event) => {
              if (event.pointerType === 'touch') return;
              const p = local(event);
              const next = nearestStripNode(nodes, p.x, p.y);
              setHover((previous) => (previous?.id === next?.id ? previous : next));
            }}
            onPointerLeave={() => setHover(null)}
            onClick={(event) => {
              const p = local(event);
              const node = nearestStripNode(nodes, p.x, p.y);
              if (node?.section) onPick(node.section.id);
            }}
          />
          {nodes.map((node) => {
            const section = node.section;
            if (!section) return null;
            const p = at(node.u, node.v);
            return (
              <button
                key={node.id}
                type="button"
                data-strip-node={section.id}
                data-current-main-path={current?.id === node.id ? 'true' : undefined}
                aria-label={m(
                  productMessage('courses.ui.sectionAria', {
                    ordinal: section.ordinal,
                    summary: sectionName(m, locale, section),
                  }),
                )}
                onClick={() => onPick(section.id)}
                onFocus={() => setHover(node)}
                onBlur={() => setHover((previous) => (previous?.id === node.id ? null : previous))}
                className="focus-ring pointer-events-none absolute rounded-xs outline-none"
                style={{ left: p.x - 4, top: p.y - 8, width: 8, height: 16 }}
              />
            );
          })}
          {!narrow && current ? (
            <span
              className="pointer-events-none absolute whitespace-nowrap text-caption text-accent-text"
              style={{ left: at(current.u, 0).x + 12, top: 0 }}
            >
              {currentLabel}
            </span>
          ) : null}
          {reading ? (
            <span
              data-strip-reading-label
              className="pointer-events-none absolute whitespace-nowrap text-caption font-semibold text-accent-text"
              style={
                labelLeft
                  ? { left: at(reading.u, 0).x - 10, top: 0, transform: 'translateX(-100%)' }
                  : { left: at(reading.u, 0).x + 10, top: 0 }
              }
            >
              {m(productMessage('courses.detail.metaOrdinal', { n: numberOf(reading) }))}
            </span>
          ) : null}
        </div>
      </div>
      {narrow ? <div className="mt-[2px] text-meta text-accent-text">{currentLabel}</div> : null}
      {hover && preview && typeof document !== 'undefined'
        ? createPortal(
            <PointPreview
              node={hover}
              n={numberOf(hover)}
              style={{ position: 'fixed', left: preview.left, top: preview.top, zIndex: 60 }}
            />,
            document.body,
          )
        : null}
    </div>
  );
}
