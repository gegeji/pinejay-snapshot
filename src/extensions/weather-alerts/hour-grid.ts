export const HOURLY_HORIZON_HOURS = 76;

export function hourGrid(now: number): string[] {
  const currentHour = Math.floor(now / 3_600_000) * 3_600_000;
  return Array.from({ length: HOURLY_HORIZON_HOURS + 1 }, (_, i) =>
    new Date(currentHour + i * 3_600_000).toISOString(),
  );
}
