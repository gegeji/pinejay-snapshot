export const WORD_DAILY_DEFAULT_CHANNEL_ID = 'word-daily';

export interface WordDailySettings {
  hour: number;
  count: number;
  aiMax: number | undefined;
  targetChannelId: string;
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  const v = Number(raw);
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback;
}

export function readWordDailyHour(get: (key: string) => string | undefined): number {
  return clampInt(get('WORD_DAILY_HOUR'), 0, 23, 8);
}

export function readWordDailySettings(get: (key: string) => string | undefined): WordDailySettings {
  const count = clampInt(get('WORD_DAILY_COUNT'), 1, 50, 10);
  const aiMax = get('WORD_DAILY_AI_MAX');
  return {
    hour: readWordDailyHour(get),
    count,
    aiMax: aiMax ? clampInt(aiMax, 1, count, count) : undefined,
    targetChannelId: get('WORD_DAILY_DELIVER_VIA')?.trim() || WORD_DAILY_DEFAULT_CHANNEL_ID,
  };
}
