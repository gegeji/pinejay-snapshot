export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Transform extends Point {
  scale: number;
}

export const MIN_SCALE = 0.2;
export const MAX_SCALE = 8;
export const ZOOM_STEP = 1.25;

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

export function parseSvgSize(svg: string): Size | null {
  const match = /viewBox="\s*([-\d.]+)[,\s]+([-\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*"/.exec(svg);
  if (!match) return null;
  const width = Number(match[3]);
  const height = Number(match[4]);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

export function fitScale(content: Size, viewport: Size): number {
  if (!(content.width > 0) || !(content.height > 0)) return 1;
  if (!(viewport.width > 0) || !(viewport.height > 0)) return 1;
  return clampScale(Math.min(1, Math.min(viewport.width / content.width, viewport.height / content.height)));
}

export function clampPan(transform: Transform, content: Size, viewport: Size): Transform {
  const width = content.width * transform.scale;
  const height = content.height * transform.scale;
  const axis = (value: number, drawn: number, available: number): number => {
    if (drawn <= available) return (available - drawn) / 2;
    return Math.min(0, Math.max(available - drawn, value));
  };
  return {
    scale: transform.scale,
    x: axis(transform.x, width, viewport.width),
    y: axis(transform.y, height, viewport.height),
  };
}

export function fitTransform(content: Size, viewport: Size): Transform {
  const scale = fitScale(content, viewport);
  return clampPan({ scale, x: 0, y: 0 }, content, viewport);
}

export function zoomAt(transform: Transform, factor: number, focus: Point, content: Size, viewport: Size): Transform {
  const scale = clampScale(transform.scale * factor);
  const applied = scale / transform.scale;
  return clampPan(
    {
      scale,
      x: focus.x - (focus.x - transform.x) * applied,
      y: focus.y - (focus.y - transform.y) * applied,
    },
    content,
    viewport,
  );
}

export function zoomTo(transform: Transform, scale: number, content: Size, viewport: Size): Transform {
  const focus = { x: viewport.width / 2, y: viewport.height / 2 };
  return zoomAt(transform, clampScale(scale) / transform.scale, focus, content, viewport);
}

export function wheelZoomFactor(deltaY: number): number {
  return Math.exp(-deltaY / 300);
}

export const READABLE_SCALE = 0.7;
export const INLINE_MIN_HEIGHT = 120;
export const INLINE_MAX_HEIGHT = 560;

export function inlineScale(content: Size, width: number): number {
  if (!(content.width > 0) || !(content.height > 0) || !(width > 0)) return 1;
  const fit = Math.min(1, width / content.width, INLINE_MAX_HEIGHT / content.height);
  return clampScale(Math.max(READABLE_SCALE, fit));
}

export function inlineHeight(content: Size, width: number): number {
  const drawn = content.height * inlineScale(content, width);
  return Math.round(Math.min(INLINE_MAX_HEIGHT, Math.max(INLINE_MIN_HEIGHT, drawn)));
}

export function readableTransform(content: Size, viewport: Size): Transform {
  return clampPan({ scale: inlineScale(content, viewport.width), x: 0, y: 0 }, content, viewport);
}
