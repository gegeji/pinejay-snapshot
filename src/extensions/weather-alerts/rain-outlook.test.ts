import { describe, expect, it } from 'vitest';
import { dayRain, reminderDecision, reminderWindows, type PlaceRainForecast } from './rain-outlook.js';

const TZ = 'Asia/Shanghai';
const HOUR = 3_600_000;
const NOW = Date.parse('2026-09-14T03:10:00Z');
const BASE = Date.parse('2026-09-14T03:00:00Z');

function forecast(rain: Record<number, [number, number]>): PlaceRainForecast {
  const hours = Array.from({ length: 77 }, (_, i) => new Date(BASE + i * HOUR).toISOString());
  const value = (i: number, at: 0 | 1) => (i < 40 ? (rain[11 + i]?.[at] ?? 0) : 0);
  return { hours, mm: hours.map((_, i) => value(i, 0)), probability: hours.map((_, i) => value(i, 1)) };
}

describe('dayRain', () => {
  it('describes the wettest window but totals the whole rest of the day', () => {
    const rain = dayRain(forecast({ 14: [1, 40], 15: [4, 80], 20: [2, 50] }), 'today', NOW, TZ);
    expect(rain).toMatchObject({ from: 13, to: 15, totalMm: 7, maxProbability: 80, peakMm: 4 });
  });
  it('reads a dry day as dry, even with a high probability', () => {
    expect(dayRain(forecast({ 15: [0, 90] }), 'today', NOW, TZ)).toEqual({ kind: 'dry' });
  });
});

describe('reminderWindows', () => {
  it('takes rain starting within three hours when one hour passes both thresholds', () => {
    const windows = reminderWindows(forecast({ 14: [2, 60], 15: [1, 30] }), NOW, TZ);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ from: 13, to: 15, mm: 3, peakMm: 2, maxProbability: 60 });
  });
  it('requires both thresholds in the same hour', () => {
    expect(reminderWindows(forecast({ 14: [5, 40], 15: [1, 80] }), NOW, TZ)).toEqual([]);
  });
  it('leaves rain further than three hours away for a later read', () => {
    expect(reminderWindows(forecast({ 16: [5, 90] }), NOW, TZ)).toEqual([]);
    expect(reminderWindows(forecast({ 15: [5, 90] }), NOW, TZ)).toHaveLength(1);
  });
});

describe('reminderDecision', () => {
  const at = (hour: number) => BASE + (hour - 11) * HOUR;
  const window = (from: number, to: number, peakMm = 3) => ({
    startAt: at(from),
    endAt: at(to),
    from,
    to,
    mm: 6,
    peakMm,
    maxProbability: 80,
  });
  const notice = (kind: 'digest' | 'reminder', from: number, to: number, peakMm = 3) => ({
    kind,
    startAt: at(from),
    endAt: at(to),
    peakMm,
  });

  it('announces rain nobody mentioned', () => {
    expect(reminderDecision(window(14, 17), [])).toBe('first');
    expect(reminderDecision(window(20, 22), [notice('digest', 13, 15)])).toBe('first');
  });
  it('stays quiet for rain the digest already announced', () => {
    expect(reminderDecision(window(14, 17), [notice('digest', 14, 20)])).toBeNull();
    expect(reminderDecision(window(13, 16), [notice('digest', 14, 20)])).toBeNull();
  });
  it('speaks when the rain comes two hours earlier than the digest said', () => {
    expect(reminderDecision(window(12, 15), [notice('digest', 14, 20)])).toBe('first');
  });
  it('speaks when the rain reaches ten millimetres the digest did not have', () => {
    expect(reminderDecision(window(14, 17, 12), [notice('digest', 14, 20, 4)])).toBe('heavier');
    expect(reminderDecision(window(14, 17, 12), [notice('digest', 14, 20, 11)])).toBeNull();
  });
  it('reminds of the same rain once, and once more only when it becomes heavy', () => {
    expect(reminderDecision(window(15, 18), [notice('reminder', 14, 17)])).toBeNull();
    expect(reminderDecision(window(15, 18, 12), [notice('reminder', 14, 17)])).toBe('heavier');
    expect(
      reminderDecision(window(15, 18, 12), [notice('reminder', 14, 17), notice('reminder', 15, 18, 12)]),
    ).toBeNull();
  });
  it('treats a start moved by up to two hours as the same rain', () => {
    expect(reminderDecision(window(19, 20), [notice('reminder', 17, 18)])).toBeNull();
    expect(reminderDecision(window(20, 21), [notice('reminder', 17, 18)])).toBe('first');
  });
});
