import { parseRuntimeTimestamp } from '../../lib/format';

export function toolElapsedMs(currentTool: { startedAt: string } | null | undefined, now: Date): number {
  if (!currentTool) return 0;
  const t = parseRuntimeTimestamp(currentTool.startedAt)?.getTime() ?? Number.NaN;
  return Number.isNaN(t) ? 0 : Math.max(0, now.getTime() - t);
}
