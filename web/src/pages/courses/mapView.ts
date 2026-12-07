export interface CentreInput {
  at: { x: number; y: number };
  k: number;
  width: number;
  height: number;
  insetRight: number;
  insetBottom: number;
  narrow: boolean;
}

export function centredView({ at, k, width, height, insetRight, insetBottom, narrow }: CentreInput) {
  const availW = Math.max(0, width - insetRight);
  const availH = Math.max(0, height - insetBottom);
  return {
    x: narrow ? 0 : availW / 2 - at.x * k,
    y: availH / 2 - at.y * k,
    k,
  };
}
