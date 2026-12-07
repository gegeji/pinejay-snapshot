import { Minus, Plus } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import type { WikiNetworkResponse } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { layoutNetwork, noteWidth, placeNotes, textWidth, type LayoutNode } from './wikiLayout';
import { wikiPagePath } from './wikiFormat';

export const NETWORK_DRAWN = { wide: 40, narrow: 24 } as const;
const NOTE_CHARS = 18;
const MIN_SCALE = 0.3;
const MAX_SCALE = 2.5;
const FIT_PADDING = 16;
const CAPTION_SPACE = 44;
const FIRST_MIN_SCALE = 0.7;

type Size = 'small' | 'medium' | 'large';

function sizeOf(talked: number): Size {
  return talked >= 3 ? 'large' : talked === 2 ? 'medium' : 'small';
}

const POINT = {
  wide: {
    small: { title: 13, titleLine: 18, count: 0, countLine: 0, padY: 6, padX: 14, gap: 0 },
    medium: { title: 14, titleLine: 20, count: 12, countLine: 16, padY: 7, padX: 18, gap: 1 },
    large: { title: 16, titleLine: 22, count: 12, countLine: 16, padY: 10, padX: 22, gap: 2 },
  },
  narrow: {
    small: { title: 12, titleLine: 18, count: 0, countLine: 0, padY: 4, padX: 12, gap: 0 },
    medium: { title: 13, titleLine: 18, count: 11, countLine: 14, padY: 4, padX: 12, gap: 0 },
    large: { title: 14, titleLine: 20, count: 11, countLine: 14, padY: 6, padX: 16, gap: 0 },
  },
} as const;

function shortNote(reason: string): string {
  const chars = [...reason];
  return chars.length > NOTE_CHARS ? `${chars.slice(0, NOTE_CHARS - 1).join('')}…` : reason;
}

interface View {
  scale: number;
  x: number;
  y: number;
}

export function WikiNetwork({
  network,
  active,
  onActive,
  centred,
  narrow,
}: {
  network: WikiNetworkResponse;
  active: string | null;
  onActive: (pageId: string) => void;
  centred: string | null;
  narrow: boolean;
}) {
  const m = useMessage();
  const navigate = useNavigate();
  const mode = narrow ? 'narrow' : 'wide';
  const talkedLabel = useCallback((n: number) => m(message('wiki.network.talked', { n })), [m]);

  const ordered = useMemo(
    () =>
      [...network.pages].sort(
        (a, b) => b.talked - a.talked || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0),
      ),
    [network.pages],
  );
  const sizes = useMemo(() => {
    const nodes: LayoutNode[] = ordered.map((page) => {
      const style = POINT[mode][sizeOf(page.talked)];
      const count = style.count ? textWidth(talkedLabel(page.talked), style.count) : 0;
      return {
        id: page.id,
        width: Math.max(textWidth(page.title, style.title), count) + style.padX * 2,
        height: style.padY * 2 + style.titleLine + style.gap + style.countLine,
      };
    });
    return nodes;
  }, [ordered, mode, talkedLabel]);
  const layout = useMemo(() => layoutNetwork(sizes, network.links), [sizes, network.links]);

  const drawnBase = useMemo(
    () => new Set(ordered.slice(0, NETWORK_DRAWN[mode]).map((page) => page.id)),
    [ordered, mode],
  );
  const drawn = useMemo(() => {
    const set = new Set(drawnBase);
    if (active && layout.positions.has(active)) set.add(active);
    return set;
  }, [drawnBase, active, layout]);
  const neighbours = useMemo(() => {
    const set = new Set<string>();
    for (const link of network.links) {
      if (link.a === active) set.add(link.b);
      if (link.b === active) set.add(link.a);
    }
    return set;
  }, [network.links, active]);
  const lines = useMemo(
    () =>
      network.links.filter(
        (link) =>
          drawn.has(link.a) && drawn.has(link.b) && layout.positions.has(link.a) && layout.positions.has(link.b),
      ),
    [network.links, drawn, layout],
  );
  const lit = useCallback((link: { a: string; b: string }) => link.a === active || link.b === active, [active]);
  const shownNotes = useMemo(() => lines.filter((link) => (narrow ? lit(link) : true)), [lines, lit, narrow]);
  const notePlaces = useMemo(() => {
    const points = sizes
      .filter((node) => drawn.has(node.id) && layout.positions.has(node.id))
      .map((node) => ({ ...layout.positions.get(node.id)!, width: node.width, height: node.height }));
    const boxes = shownNotes.map((link) => {
      const on = lit(link);
      const text = shortNote(link.reason);
      const [font, padX, height] = narrow ? [11, 7, 19] : on ? [12, 8, 22] : [12, 6, 20];
      return {
        id: `${link.a}-${link.b}`,
        a: layout.positions.get(link.a)!,
        b: layout.positions.get(link.b)!,
        width: noteWidth(text, font, padX),
        height,
      };
    });
    return placeNotes(boxes, points);
  }, [shownNotes, lit, sizes, drawn, layout, narrow]);

  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: narrow ? 350 : 852, height: narrow ? 300 : 660 });
  useLayoutEffect(() => {
    const element = boxRef.current;
    if (!element) return undefined;
    const measure = () => {
      if (element.clientWidth > 0) setBox({ width: element.clientWidth, height: element.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fitted = useMemo((): View => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of drawnBase) {
      const at = layout.positions.get(id);
      if (!at) continue;
      minX = Math.min(minX, at.x - 80);
      maxX = Math.max(maxX, at.x + 80);
      minY = Math.min(minY, at.y - 30);
      maxY = Math.max(maxY, at.y + 30);
    }
    if (!Number.isFinite(minX)) return { scale: 1, x: 0, y: 0 };
    const top = narrow ? FIT_PADDING : CAPTION_SPACE;
    const width = maxX - minX;
    const height = maxY - minY;
    const scale = Math.max(
      MIN_SCALE,
      Math.min(1, (box.width - FIT_PADDING * 2) / width, (box.height - top - FIT_PADDING) / height),
    );
    return {
      scale,
      x: (box.width - width * scale) / 2 - minX * scale,
      y: top + (box.height - top - FIT_PADDING - height * scale) / 2 - minY * scale,
    };
  }, [drawnBase, layout, box, narrow]);

  const [openedWith] = useState(centred ?? active);
  const first = useMemo((): View => {
    const target =
      (openedWith && layout.positions.get(openedWith)) || (ordered[0] && layout.positions.get(ordered[0].id));
    if (fitted.scale >= FIRST_MIN_SCALE || !target) return fitted;
    const scale = FIRST_MIN_SCALE;
    return { scale, x: box.width / 2 - target.x * scale, y: box.height / 2 - target.y * scale };
  }, [fitted, openedWith, ordered, layout, box]);
  const [view, setView] = useState<View>(first);
  useEffect(() => setView(first), [first]);

  const zoom = (factor: number) =>
    setView((current) => {
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale * factor));
      const cx = box.width / 2;
      const cy = box.height / 2;
      return {
        scale,
        x: cx - ((cx - current.x) / current.scale) * scale,
        y: cy - ((cy - current.y) / current.scale) * scale,
      };
    });

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragged = useRef(false);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 1) dragged.current = false;
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const points = [...pointers.current.values()];
    const now = { x: event.clientX, y: event.clientY };
    if (pointers.current.size === 1) {
      const dx = now.x - previous.x;
      const dy = now.y - previous.y;
      if (!dragged.current && Math.hypot(dx, dy) < 4) return;
      if (!dragged.current) event.currentTarget.setPointerCapture?.(event.pointerId);
      dragged.current = true;
      pointers.current.set(event.pointerId, now);
      setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
      return;
    }
    if (pointers.current.size === 2) {
      const other = points.find((point) => point !== previous)!;
      const before = Math.hypot(previous.x - other.x, previous.y - other.y);
      const after = Math.hypot(now.x - other.x, now.y - other.y);
      pointers.current.set(event.pointerId, now);
      if (before < 1) return;
      dragged.current = true;
      const rect = event.currentTarget.getBoundingClientRect();
      const cx = (now.x + other.x) / 2 - rect.left;
      const cy = (now.y + other.y) / 2 - rect.top;
      setView((current) => {
        const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale * (after / before)));
        return {
          scale,
          x: cx - ((cx - current.x) / current.scale) * scale,
          y: cy - ((cy - current.y) / current.scale) * scale,
        };
      });
    }
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
  };

  const open = (pageId: string) => {
    if (dragged.current) return;
    if (narrow && active !== pageId) {
      onActive(pageId);
      return;
    }
    navigate(wikiPagePath(pageId));
  };

  const at = (id: string) => layout.positions.get(id)!;

  return (
    <div
      ref={boxRef}
      data-wiki-network
      className={cn(
        'relative shrink-0 touch-none select-none overflow-hidden rounded-lg bg-canvas shadow-[inset_0_0_0_1px_var(--color-border)]',
        narrow ? 'h-[300px] w-full' : 'h-[660px] min-w-0 flex-1',
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <div
        className="absolute left-0 top-0 origin-top-left"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      >
        <svg
          width={layout.width}
          height={layout.height}
          className="absolute left-0 top-0 overflow-visible"
          aria-hidden="true"
        >
          {lines
            .filter((link) => !lit(link))
            .map((link) => (
              <line
                key={`${link.a}-${link.b}`}
                x1={at(link.a).x}
                y1={at(link.a).y}
                x2={at(link.b).x}
                y2={at(link.b).y}
                stroke="var(--color-border-strong)"
              />
            ))}
          {lines.filter(lit).map((link) => (
            <line
              key={`${link.a}-${link.b}`}
              x1={at(link.a).x}
              y1={at(link.a).y}
              x2={at(link.b).x}
              y2={at(link.b).y}
              stroke="var(--color-accent-text)"
              strokeWidth={1.5}
            />
          ))}
        </svg>
        {[...shownNotes]
          .sort((a, b) => Number(lit(a)) - Number(lit(b)))
          .map((link) => {
            const { x, y } = notePlaces.get(`${link.a}-${link.b}`)!;
            return (
              <span
                key={`note-${link.a}-${link.b}`}
                title={link.reason}
                data-network-note={lit(link) ? 'lit' : 'quiet'}
                className={cn(
                  'absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap',
                  lit(link)
                    ? 'rounded-xs bg-surface text-text-secondary shadow-[inset_0_0_0_1px_var(--color-item-current)] dark:shadow-[inset_0_0_0_1px_var(--color-accent-soft)]'
                    : 'bg-canvas text-text-placeholder dark:text-text-muted',
                  narrow
                    ? 'px-[7px] py-[1px] text-[11px] leading-[17px]'
                    : lit(link)
                      ? 'px-[8px] py-[2px] text-[12px] leading-[18px]'
                      : 'px-[6px] py-[1px] text-[12px] leading-[18px]',
                )}
                style={{ left: x, top: y }}
              >
                {shortNote(link.reason)}
              </span>
            );
          })}
        {ordered
          .filter((page) => drawn.has(page.id) && layout.positions.has(page.id))
          .map((page) => {
            const size = sizeOf(page.talked);
            const style = POINT[mode][size];
            const state = page.id === active ? 'active' : neighbours.has(page.id) ? 'near' : 'quiet';
            const { x, y } = at(page.id);
            return (
              <button
                key={page.id}
                type="button"
                data-network-point={page.id}
                data-state={state}
                aria-label={page.title}
                onClick={() => open(page.id)}
                onMouseEnter={narrow ? undefined : () => onActive(page.id)}
                className={cn(
                  'absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center whitespace-nowrap rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
                  state === 'active' &&
                    (narrow
                      ? 'bg-accent-text text-on-accent shadow-[0_0_0_5px_color-mix(in_srgb,var(--color-accent-text)_20%,transparent)]'
                      : 'bg-accent-text text-on-accent shadow-[0_0_0_6px_color-mix(in_srgb,var(--color-accent-text)_20%,transparent)]'),
                  state === 'near' && 'bg-surface text-text shadow-[inset_0_0_0_1.5px_var(--color-accent-text)]',
                  state === 'quiet' &&
                    'bg-surface text-text-placeholder shadow-[inset_0_0_0_1px_var(--color-border-strong)] dark:text-text-muted',
                )}
                style={{
                  left: x,
                  top: y,
                  padding: `${style.padY}px ${style.padX}px`,
                  gap: style.gap,
                }}
              >
                <span
                  className={cn(size !== 'small' && 'font-semibold')}
                  style={{ fontSize: style.title, lineHeight: `${style.titleLine}px` }}
                >
                  {page.title}
                </span>
                {style.count ? (
                  <span
                    className={cn(state === 'active' ? 'text-on-accent opacity-85' : 'text-text-muted')}
                    style={{ fontSize: style.count, lineHeight: `${style.countLine}px` }}
                  >
                    {talkedLabel(page.talked)}
                  </span>
                ) : null}
              </button>
            );
          })}
      </div>
      {narrow ? null : (
        <>
          <p className="pointer-events-none absolute left-[24px] top-[20px] text-[12px] leading-[18px] text-text-muted">
            {m(message('wiki.network.caption', {}))}
          </p>
          <div
            className="absolute bottom-[16px] right-[16px] flex items-center rounded-sm bg-surface shadow-[inset_0_0_0_1px_var(--color-border-strong)]"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => zoom(1 / 1.25)}
              aria-label={m(message('wiki.network.zoomOut', {}))}
              className="flex size-[32px] items-center justify-center rounded-l-sm text-text-secondary outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Minus size={14} strokeWidth={2} />
            </button>
            <span className="h-[16px] w-px bg-border" />
            <button
              type="button"
              onClick={() => zoom(1.25)}
              aria-label={m(message('wiki.network.zoomIn', {}))}
              className="flex size-[32px] items-center justify-center text-text-secondary outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Plus size={14} strokeWidth={2} />
            </button>
            <span className="h-[16px] w-px bg-border" />
            <button
              type="button"
              onClick={() => setView(fitted)}
              className="flex h-[32px] items-center rounded-r-sm px-[12px] text-[13px] leading-[18px] text-text-secondary outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
            >
              {m(message('wiki.network.fit', {}))}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
