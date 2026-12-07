const CAP_UTF8_MARKER = '…[truncated]';

export function capUtf8(s: string, capBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= capBytes) return s;
  const target = Math.max(0, capBytes - Buffer.byteLength(CAP_UTF8_MARKER, 'utf8'));
  let out = s;
  while (out.length > 0 && Buffer.byteLength(out, 'utf8') > target) {
    out = out.slice(0, Math.max(0, Math.floor(out.length * 0.9) - 1));
  }
  return `${out}${CAP_UTF8_MARKER}`;
}
