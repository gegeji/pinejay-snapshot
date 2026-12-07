import type { CSSProperties } from 'react';

import { useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import type { GraphNode } from './courseGraph';

export const PREVIEW_WIDTH = 236;
export const PREVIEW_HEIGHT = 104;

export function previewContent(node: GraphNode, n: number) {
  const section = node.section;
  return {
    detour: node.kind === 'detour' ? (section?.branchLabel ?? '') : '',
    summary: section?.summary ?? '',
    n,
  };
}

export function PointPreview({ node, n, style }: { node: GraphNode; n: number; style: CSSProperties }) {
  const m = useMessage();
  const content = previewContent(node, n);
  const title =
    node.kind === 'detour'
      ? m(productMessage('courses.live.pointDetour', { k: node.chainIndex + 1, n }))
      : m(productMessage('courses.detail.metaOrdinal', { n }));
  return (
    <div
      role="tooltip"
      data-point-tooltip
      className="pointer-events-none absolute flex flex-col gap-[2px] rounded-md border border-accent bg-surface px-[10px] py-[8px]"
      style={{ width: PREVIEW_WIDTH, ...style }}
    >
      <div className="text-caption text-accent-text">{title}</div>
      {content.detour ? <div className="line-clamp-1 text-meta text-text">{content.detour}</div> : null}
      {content.summary ? <div className="line-clamp-3 text-meta text-text-secondary">{content.summary}</div> : null}
    </div>
  );
}
