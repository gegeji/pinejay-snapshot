import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadFeedFilterConfig } from './filter-config.js';

describe('loadFeedFilterConfig', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-filter-config-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads all four thresholds from yaml', () => {
    const yaml = `silent_threshold: 3\nmax_post_age_days: 3\nrecent_briefings_lookback_days: 7\nscore_floor: 7.0\n`;
    fs.writeFileSync(path.join(tmp, 'feed-config.yaml'), yaml);
    const cfg = loadFeedFilterConfig(path.join(tmp, 'feed-config.yaml'));
    expect(cfg).toEqual({
      silent_threshold: 3,
      max_post_age_days: 3,
      recent_briefings_lookback_days: 7,
      score_floor: 7.0,
    });
  });

  it('throws if score_floor is missing (catches stale yaml in old installs)', () => {
    const yaml = `silent_threshold: 3\nmax_post_age_days: 3\nrecent_briefings_lookback_days: 7\n`;
    fs.writeFileSync(path.join(tmp, 'feed-config.yaml'), yaml);
    expect(() => loadFeedFilterConfig(path.join(tmp, 'feed-config.yaml'))).toThrow(/score_floor/);
  });
});
