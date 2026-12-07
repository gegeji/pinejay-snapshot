export interface DividerPosition {
  id: string;
  top: number;
}

export function readingSectionId(
  dividers: readonly DividerPosition[],
  readingLine: number,
  atEnd: boolean,
): string | null {
  if (dividers.length === 0) return null;
  if (atEnd) return dividers[dividers.length - 1].id;
  let found = dividers[0].id;
  for (const divider of dividers) {
    if (divider.top <= readingLine) found = divider.id;
    else break;
  }
  return found;
}
