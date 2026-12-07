export function formatTransportError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('ENOENT') || msg.includes('ECONNREFUSED')) {
    return [
      `ncl: cannot reach NanoClaw host (${msg}).`,
      `From the canonical NanoClaw checkout, run: bash stop.sh && bash start.sh`,
      ``,
    ].join('\n');
  }
  return `ncl: transport error: ${msg}\n`;
}
