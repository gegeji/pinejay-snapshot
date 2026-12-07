import fs from 'node:fs';
import path from 'node:path';

import os from 'node:os';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { feedsHost } from './host-context.js';
import {
  _testOnly_clearDigestWindowState,
  getLastSuccessfulFetchAtMs,
  isDigestWindowServed,
  isDigestWindowSuppressed,
  markDigestWindowServed,
  markDigestWindowSuppressed,
  recordEmailFetchCoverage,
} from './digest-window-state.js';

const TEST_DATA_DIR = path.join(os.tmpdir(), `nanoclaw-digest-window-${process.pid}`);
feedsHost.set({ install: { ...hostInstall, dataDir: TEST_DATA_DIR }, settings: hostExtensionSettings });

beforeEach(() => {
  if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  _testOnly_clearDigestWindowState();
});

afterEach(() => {
  if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
});

describe('digest window state', () => {
  it('starts clean when no file exists', () => {
    expect(isDigestWindowServed('2026-06-12T09')).toBe(false);
    expect(isDigestWindowSuppressed('2026-06-12T09')).toBe(false);
    expect(getLastSuccessfulFetchAtMs()).toBeNull();
  });

  it('persists a served window across a re-read (simulated restart)', () => {
    markDigestWindowServed('2026-06-12T09');
    expect(isDigestWindowServed('2026-06-12T09')).toBe(true);
    expect(isDigestWindowServed('2026-06-12T14')).toBe(false);
  });

  it('keeps served and suppressed ledgers independent', () => {
    markDigestWindowServed('2026-06-12T09');
    markDigestWindowSuppressed('2026-06-12T14');
    expect(isDigestWindowServed('2026-06-12T09')).toBe(true);
    expect(isDigestWindowSuppressed('2026-06-12T09')).toBe(false);
    expect(isDigestWindowSuppressed('2026-06-12T14')).toBe(true);
    expect(isDigestWindowServed('2026-06-12T14')).toBe(false);
  });

  it('persists and reads back the last successful fetch timestamp', () => {
    const t = Date.parse('2026-06-12T06:05:00.000Z');
    recordEmailFetchCoverage(t, new Map(), new Set());
    expect(getLastSuccessfulFetchAtMs()).toBe(t);
    markDigestWindowServed('2026-06-12T09');
    recordEmailFetchCoverage(t + 1000, new Map(), new Set());
    expect(getLastSuccessfulFetchAtMs()).toBe(t + 1000);
    expect(isDigestWindowServed('2026-06-12T09')).toBe(true);
  });

  it('bounds the served-window ring so the file cannot grow without limit', () => {
    for (let i = 0; i < 40; i++) {
      markDigestWindowServed(`2026-06-12T${String(i).padStart(2, '0')}`);
    }
    const file = path.join(TEST_DATA_DIR, 'email-digest-state.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { servedWindows?: string[] };
    expect(parsed.servedWindows?.length).toBeLessThanOrEqual(16);
    expect(isDigestWindowServed('2026-06-12T39')).toBe(true);
    expect(isDigestWindowServed('2026-06-12T00')).toBe(false);
  });

  it('treats a corrupt file as a clean slate', () => {
    const file = path.join(TEST_DATA_DIR, 'email-digest-state.json');
    fs.writeFileSync(file, '{ not valid json');
    expect(isDigestWindowServed('2026-06-12T09')).toBe(false);
    expect(getLastSuccessfulFetchAtMs()).toBeNull();
  });
});
