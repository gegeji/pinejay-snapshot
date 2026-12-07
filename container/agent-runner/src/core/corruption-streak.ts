export const CORRUPTION_STREAK_EXIT = 10;

export function isCorruptionError(msg: string): boolean {
  return (
    msg.includes('database disk image is malformed') ||
    msg.includes('SQLITE_CORRUPT') ||
    msg.includes('file is not a database')
  );
}

export type FollowUpTickOutcome = { kind: 'tick-completed' } | { kind: 'tick-threw'; message: string };

export function nextCorruptionStreak(streak: number, outcome: FollowUpTickOutcome): number {
  if (outcome.kind === 'tick-completed') return 0;
  return isCorruptionError(outcome.message) ? streak + 1 : 0;
}

export const _testOnly_nextCorruptionStreak = nextCorruptionStreak;
