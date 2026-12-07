import fs from 'node:fs';

export interface FeedFilterConfig {
  silent_threshold: number;
  max_post_age_days: number;
  recent_briefings_lookback_days: number;
  score_floor: number;
}

export function loadFeedFilterConfig(configPath: string): FeedFilterConfig {
  const raw = fs.readFileSync(configPath, 'utf8');
  const out: Partial<FeedFilterConfig> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+):\s*([0-9.]+)\s*(?:#.*)?$/.exec(line);
    if (!m) continue;
    const key = m[1] as keyof FeedFilterConfig;
    const value = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    if (
      key === 'silent_threshold' ||
      key === 'max_post_age_days' ||
      key === 'recent_briefings_lookback_days' ||
      key === 'score_floor'
    ) {
      out[key] = value;
    }
  }
  for (const k of ['silent_threshold', 'max_post_age_days', 'recent_briefings_lookback_days', 'score_floor'] as const) {
    if (out[k] === undefined) {
      throw new Error(`feed-config.yaml missing required field: ${k}`);
    }
  }
  return out as FeedFilterConfig;
}
