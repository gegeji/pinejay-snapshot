import type { IncomingMessage, ServerResponse } from 'node:http';

import { recordPerfSample } from '../../shared/runtime-board/perf-metrics.js';
import { routeTemplate } from './request-timing.js';

export const PERF_BEACON_PATH = '/api/runtime-board/perf/beacon';
export const MAX_BEACON_BYTES = 16 * 1024;
export const BEACON_LIMIT_PER_MINUTE = 20;
const MAX_RESOURCES = 40;
const MAX_PATH_LENGTH = 200;
const MAX_DURATION_MS = 600_000;

const VIEWPORTS = ['narrow', 'wide'] as const;
const BROWSERS = ['ios-safari', 'android-chrome', 'desktop', 'telegram', 'other'] as const;
const PAGE_METRICS = {
  ttfbMs: 'ttfb',
  domContentLoadedMs: 'domContentLoaded',
  loadMs: 'load',
  fcpMs: 'fcp',
  lcpMs: 'lcp',
  dataReadyMs: 'dataReady',
} as const;

type Device = { viewport: (typeof VIEWPORTS)[number]; touch: boolean; browser: (typeof BROWSERS)[number] };

export interface ParsedBeacon {
  device: Device;
  metrics: { name: string; durationMs: number }[];
  resources: { path: string; durationMs: number; status: number | null }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function duration(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DURATION_MS ? value : null;
}

export function parseBeacon(raw: unknown): ParsedBeacon | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const rawDevice = isRecord(raw.device) ? raw.device : {};
  const device: Device = {
    viewport: VIEWPORTS.find((v) => v === rawDevice.viewport) ?? 'wide',
    touch: rawDevice.touch === true,
    browser: BROWSERS.find((b) => b === rawDevice.browser) ?? 'other',
  };
  const timings = isRecord(raw.timings) ? raw.timings : {};
  const metrics: ParsedBeacon['metrics'] = [];
  for (const [field, name] of Object.entries(PAGE_METRICS)) {
    const value = duration(timings[field]);
    if (value !== null) metrics.push({ name, durationMs: value });
  }
  const resources: ParsedBeacon['resources'] = [];
  if (Array.isArray(raw.resources)) {
    for (const entry of raw.resources.slice(0, MAX_RESOURCES)) {
      if (!isRecord(entry) || typeof entry.path !== 'string') continue;
      const path = entry.path.split(/[?#]/)[0];
      const ms = duration(entry.durationMs);
      if (ms === null || !path.startsWith('/api/') || path.length > MAX_PATH_LENGTH) continue;
      const status =
        typeof entry.status === 'number' && entry.status >= 100 && entry.status <= 599
          ? Math.floor(entry.status)
          : null;
      resources.push({ path, durationMs: ms, status });
    }
  }
  return { device, metrics, resources };
}

export function recordBeacon(
  beacon: ParsedBeacon,
  extensionPrefixes: readonly string[],
  nowMs: number = Date.now(),
): void {
  const variant = `${beacon.device.viewport}/${beacon.device.touch ? 'touch' : 'pointer'}/${beacon.device.browser}`;
  for (const metric of beacon.metrics) {
    recordPerfSample({ kind: 'page', name: metric.name, variant, durationMs: metric.durationMs, nowMs });
  }
  for (const resource of beacon.resources) {
    const template = routeTemplate(resource.path, extensionPrefixes);
    if (template === PERF_BEACON_PATH) continue;
    recordPerfSample({
      kind: 'resource',
      name: template,
      durationMs: resource.durationMs,
      outcome: resource.status === null ? 'unknown' : `${Math.floor(resource.status / 100)}xx`,
      nowMs,
    });
  }
}

export function createBeaconLimiter(limit: number = BEACON_LIMIT_PER_MINUTE) {
  const windows = new Map<string, { minute: number; count: number }>();
  return {
    allow(clientKey: string, nowMs: number = Date.now()): boolean {
      const minute = Math.floor(nowMs / 60_000);
      if (windows.size > 2_000) {
        for (const [key, window] of windows) if (window.minute !== minute) windows.delete(key);
      }
      const window = windows.get(clientKey);
      if (!window || window.minute !== minute) {
        windows.set(clientKey, { minute, count: 1 });
        return true;
      }
      window.count += 1;
      return window.count <= limit;
    },
  };
}

class BodyTooLarge extends Error {}

function readLimitedBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BEACON_BYTES) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

function reply(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'cache-control': 'no-store', ...headers });
  res.end();
}

export interface PerfBeaconDeps {
  limiter: ReturnType<typeof createBeaconLimiter>;
  clientKey: string;
  extensionPrefixes: readonly string[];
}

export async function handlePerfBeacon(req: IncomingMessage, res: ServerResponse, deps: PerfBeaconDeps): Promise<void> {
  if (!deps.limiter.allow(deps.clientKey)) {
    req.resume();
    reply(res, 429, { 'retry-after': '60' });
    return;
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BEACON_BYTES) {
    req.resume();
    reply(res, 413);
    return;
  }
  let body: unknown;
  try {
    body = await readLimitedBody(req);
  } catch (error) {
    if (!res.headersSent) reply(res, error instanceof BodyTooLarge ? 413 : 400);
    return;
  }
  const beacon = parseBeacon(body);
  if (!beacon) {
    reply(res, 400);
    return;
  }
  recordBeacon(beacon, deps.extensionPrefixes);
  reply(res, 204);
}
