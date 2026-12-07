import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { WikiNeighborView } from '../../hooks/useWiki';
import { cn } from '../../lib/cn';
import { layoutMiniNetwork, miniCentreSize, miniPointSize } from './wikiLayout';
import { wikiPagePath } from './wikiFormat';

export function WikiMiniNetwork({
  title,
  neighbours,
  narrow,
}: {
  title: string;
  neighbours: readonly WikiNeighborView[];
  narrow: boolean;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const height = narrow ? 210 : 220;
  const [width, setWidth] = useState(narrow ? 350 : 400);
  useLayoutEffect(() => {
    const element = boxRef.current;
    if (!element) return undefined;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const ring = useMemo(() => {
    const out: WikiNeighborView[] = [];
    for (const first of neighbours.filter((node) => node.level === 1)) {
      out.push(first, ...neighbours.filter((node) => node.level === 2 && node.via === first.pageId));
    }
    return out;
  }, [neighbours]);
  const layout = useMemo(
    () =>
      layoutMiniNetwork(
        { width, height },
        miniCentreSize(title),
        ring.map((node) => ({
          id: node.pageId,
          ...miniPointSize(node.title),
          parent: node.level === 2 ? (node.via ?? undefined) : undefined,
        })),
      ),
    [width, height, title, ring],
  );
  const placed = layout.points;
  const centre = layout.centre;

  return (
    <div
      ref={boxRef}
      data-wiki-mini-network
      className="relative w-full shrink-0 overflow-hidden rounded-lg bg-canvas shadow-[inset_0_0_0_1px_var(--color-border)]"
      style={{ height }}
    >
      <svg width={width} height={height} className="absolute left-0 top-0" aria-hidden="true">
        {ring.map((node) => {
          const from = node.level === 1 ? centre : placed.get(node.via ?? '');
          const to = placed.get(node.pageId);
          if (!from || !to) return null;
          return node.level === 1 ? (
            <line
              key={node.pageId}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke="var(--color-accent-text)"
              strokeWidth={1.5}
            />
          ) : (
            <line
              key={node.pageId}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke="var(--color-border-strong)"
              strokeDasharray="3 3"
            />
          );
        })}
      </svg>
      <span
        className="absolute -translate-x-1/2 -translate-y-1/2 overflow-hidden text-ellipsis whitespace-nowrap rounded-full bg-accent-text px-[16px] py-[8px] text-[14px] font-semibold leading-[20px] text-on-accent shadow-[0_0_0_5px_color-mix(in_srgb,var(--color-accent-text)_20%,transparent)]"
        style={{ left: centre.x, top: centre.y, maxWidth: centre.width }}
        title={title}
      >
        {title}
      </span>
      {ring.map((node) => {
        const at = placed.get(node.pageId);
        if (!at) return null;
        return (
          <Link
            key={node.pageId}
            to={wikiPagePath(node.pageId)}
            data-mini-point={node.level}
            title={node.reason}
            className={cn(
              'absolute -translate-x-1/2 -translate-y-1/2 overflow-hidden text-ellipsis whitespace-nowrap rounded-full bg-surface px-[12px] py-[4px] text-[12px] leading-[18px] outline-none focus-visible:outline-2 focus-visible:outline-accent',
              node.level === 1
                ? 'text-text shadow-[inset_0_0_0_1.5px_var(--color-accent-text)]'
                : 'text-text-placeholder shadow-[inset_0_0_0_1px_var(--color-border)] dark:text-text-muted dark:shadow-[inset_0_0_0_1px_var(--color-border-strong)]',
            )}
            style={{ left: at.x, top: at.y, maxWidth: at.width }}
          >
            {node.title}
          </Link>
        );
      })}
    </div>
  );
}
