import { describe, expect, test } from 'vitest';

import { gcj02Coord, gcj02ToWgs84, haversineMetres, wgs84Coord, wgs84ToGcj02Local } from './coordinates.js';

describe('coordinates', () => {
  test('rejects non-finite coordinates with the caller-named source', () => {
    expect(() => wgs84Coord(Number.NaN, 1, 'provider WGS-84')).toThrow('invalid provider WGS-84 coordinate');
    expect(() => gcj02Coord(1, Number.POSITIVE_INFINITY)).toThrow('invalid GCJ-02 coordinate');
  });

  test('measures great-circle distance in metres', () => {
    const a = wgs84Coord(0, 0);
    expect(haversineMetres(a, a)).toBe(0);
    expect(haversineMetres(a, wgs84Coord(0, 1))).toBeCloseTo(111_195, -1);
  });

  test('mainland GCJ-02 round trip stays within the two-metre transform budget', () => {
    for (const [longitude, latitude] of [
      [113.27, 23.13],
      [116.4, 39.9],
      [110.3617, 21.27],
      [87.6, 43.8],
    ]) {
      const original = wgs84Coord(longitude, latitude);
      const shifted = wgs84ToGcj02Local(original);
      expect(haversineMetres(original, wgs84Coord(shifted.longitude, shifted.latitude))).toBeGreaterThan(100);
      expect(haversineMetres(original, gcj02ToWgs84(shifted))).toBeLessThan(2);
    }
  });
});
