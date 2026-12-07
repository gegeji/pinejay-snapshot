export const TRUNCATION_MARKER = '…[truncated]';

export function capUtf8(s: string, capBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= capBytes) return s;
  const targetBytes = Math.max(0, capBytes - Buffer.byteLength(TRUNCATION_MARKER, 'utf8'));
  let out = s;
  while (out.length > 0 && Buffer.byteLength(out, 'utf8') > targetBytes) {
    out = out.slice(0, Math.max(0, Math.floor(out.length * 0.9) - 1));
  }
  while (out.length > 0 && Buffer.byteLength(`${out}${TRUNCATION_MARKER}`, 'utf8') > capBytes) {
    out = out.slice(0, -1);
  }
  return `${out}${TRUNCATION_MARKER}`;
}
