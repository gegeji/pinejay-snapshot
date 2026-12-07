import { apiFetch } from './apiFetch.js';

export const BEACON_PATH = '/api/runtime-board/perf/beacon';
const SETTLE_MS = 4_000;
const MAX_RESOURCES = 40;
const NARROW_MAX_WIDTH = 767;

export type BrowserClass = 'ios-safari' | 'android-chrome' | 'desktop' | 'telegram' | 'other';

export interface DeviceClass {
  viewport: 'narrow' | 'wide';
  touch: boolean;
  browser: BrowserClass;
}

export interface LoadTimingReport {
  v: 1;
  device: DeviceClass;
  timings: Partial<Record<'ttfbMs' | 'domContentLoadedMs' | 'loadMs' | 'fcpMs' | 'lcpMs' | 'dataReadyMs', number>>;
  resources: { path: string; durationMs: number; status?: number }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_AFTER = new Set(['sessions', 'issues', 'events', 'group-configs', 'groups']);

function looksLikeIdentifier(segment: string): boolean {
  if (/^\d+$/.test(segment) || UUID.test(segment) || /^[0-9a-f]{8,}$/i.test(segment)) return true;
  if (/^[A-Za-z]+[-_][0-9a-f]{6,}$/i.test(segment) || /\d{6,}/.test(segment)) return true;
  return segment.length >= 20 && /^[A-Za-z0-9_-]+$/.test(segment) && /\d/.test(segment);
}

export function normalizeApiPath(url: string, origin: string = window.location.origin): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, origin);
  } catch {
    return null;
  }
  if (parsed.origin !== origin || !parsed.pathname.startsWith('/api/')) return null;
  const segments = parsed.pathname.split('/').filter(Boolean);
  let previous = '';
  const out = segments.map((segment) => {
    const isId = ID_AFTER.has(previous) || looksLikeIdentifier(segment);
    previous = segment;
    return isId ? ':id' : segment;
  });
  return `/${out.join('/')}`;
}

export function classifyBrowser(userAgent: string): BrowserClass {
  if (/Telegram/i.test(userAgent)) return 'telegram';
  if (/iPhone|iPad|iPod/.test(userAgent))
    return /Safari/.test(userAgent) && !/CriOS|FxiOS/.test(userAgent) ? 'ios-safari' : 'other';
  if (/Android/.test(userAgent)) return /Chrome/.test(userAgent) ? 'android-chrome' : 'other';
  return /Mobile/.test(userAgent) ? 'other' : 'desktop';
}

function deviceClass(): DeviceClass {
  return {
    viewport: window.innerWidth <= NARROW_MAX_WIDTH ? 'narrow' : 'wide',
    touch: navigator.maxTouchPoints > 0 || window.matchMedia?.('(pointer: coarse)').matches === true,
    browser: classifyBrowser(navigator.userAgent),
  };
}

let dataReadyAt: number | null = null;
let largestPaintAt: number | null = null;
let reported = false;
let observing = false;
let settled = false;

export function markDataReady(): void {
  if (dataReadyAt !== null || typeof performance === 'undefined') return;
  dataReadyAt = performance.now();
  if (settled && !reported && typeof window !== 'undefined') window.setTimeout(sendLoadTimingReport, 0);
}

function observeLargestPaint(): void {
  if (observing || typeof PerformanceObserver === 'undefined') return;
  observing = true;
  try {
    new PerformanceObserver((list) => {
      const last = list.getEntries().at(-1);
      if (last) largestPaintAt = last.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
}

function whole(value: number): number {
  return Math.round(value);
}

export function buildLoadTimingReport(): LoadTimingReport | null {
  if (dataReadyAt === null) return null;
  const timings: LoadTimingReport['timings'] = { dataReadyMs: whole(dataReadyAt) };
  const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if (navigation) {
    if (navigation.responseStart > 0) timings.ttfbMs = whole(navigation.responseStart);
    if (navigation.domContentLoadedEventEnd > 0)
      timings.domContentLoadedMs = whole(navigation.domContentLoadedEventEnd);
    if (navigation.loadEventEnd > 0) timings.loadMs = whole(navigation.loadEventEnd);
  }
  const fcp = performance.getEntriesByName('first-contentful-paint')[0];
  if (fcp) timings.fcpMs = whole(fcp.startTime);
  if (largestPaintAt !== null) timings.lcpMs = whole(largestPaintAt);

  const resources: LoadTimingReport['resources'] = [];
  for (const entry of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
    if (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest') continue;
    const path = normalizeApiPath(entry.name);
    if (!path || path === BEACON_PATH || path.endsWith('/stream')) continue;
    const status = (entry as PerformanceResourceTiming & { responseStatus?: number }).responseStatus;
    resources.push({ path, durationMs: whole(entry.duration), ...(status ? { status } : {}) });
    if (resources.length >= MAX_RESOURCES) break;
  }
  return { v: 1, device: deviceClass(), timings, resources };
}

export function sendLoadTimingReport(): void {
  if (reported) return;
  const report = buildLoadTimingReport();
  if (!report) return;
  reported = true;
  void apiFetch(BEACON_PATH, {
    method: 'POST',
    keepalive: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  }).catch(() => {});
}

export function startLoadTimingReport(): void {
  if (typeof window === 'undefined') return;
  observeLargestPaint();
  const schedule = (): void => {
    window.setTimeout(() => {
      settled = true;
      sendLoadTimingReport();
    }, SETTLE_MS);
  };
  if (document.readyState === 'complete') schedule();
  else window.addEventListener('load', schedule, { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      settled = true;
      sendLoadTimingReport();
    }
  });
}

export function __resetLoadTimingForTest(): void {
  dataReadyAt = null;
  largestPaintAt = null;
  reported = false;
  observing = false;
  settled = false;
}
