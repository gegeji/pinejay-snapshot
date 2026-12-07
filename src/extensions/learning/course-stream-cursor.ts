export interface CourseCursor {
  at: string;
  id: string;
}

export function encodeCourseCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
}

export function decodeCourseCursor(raw: string): CourseCursor | null {
  if (!raw) return null;
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const split = text.indexOf('|');
  if (split <= 0) return null;
  const at = text.slice(0, split);
  if (Number.isNaN(Date.parse(at))) return null;
  return { at, id: text.slice(split + 1) };
}

export function compareCourseKeys(a: CourseCursor, b: CourseCursor): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}
