const EARTH_RADIUS_M = 6_371_008.8;

declare const wgs84Brand: unique symbol;
declare const gcj02Brand: unique symbol;

export type Wgs84Coord = Readonly<{ longitude: number; latitude: number; readonly [wgs84Brand]: true }>;
export type Gcj02Coord = Readonly<{ longitude: number; latitude: number; readonly [gcj02Brand]: true }>;

export function wgs84Coord(longitude: number, latitude: number, label = 'WGS-84'): Wgs84Coord {
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new Error(`invalid ${label} coordinate`);
  return { longitude, latitude } as Wgs84Coord;
}

export function gcj02Coord(longitude: number, latitude: number, label = 'GCJ-02'): Gcj02Coord {
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new Error(`invalid ${label} coordinate`);
  return { longitude, latitude } as Gcj02Coord;
}

export function haversineMetres(a: Wgs84Coord, b: Wgs84Coord): number {
  const toRad = (v: number) => (v * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function transformLatitude(x: number, y: number): number {
  let result = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  result += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  result += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  result += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return result;
}

function transformLongitude(x: number, y: number): number {
  let result = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  result += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  result += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  result += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return result;
}

export function wgs84ToGcj02Local(coord: Wgs84Coord): Gcj02Coord {
  const a = 6_378_245;
  const ee = 0.006693421622965943;
  const x = coord.longitude - 105;
  const y = coord.latitude - 35;
  let dLat = transformLatitude(x, y);
  let dLon = transformLongitude(x, y);
  const radLat = (coord.latitude / 180) * Math.PI;
  const magic = 1 - ee * Math.sin(radLat) ** 2;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLon = (dLon * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return gcj02Coord(coord.longitude + dLon, coord.latitude + dLat);
}

export function gcj02ToWgs84(coord: Gcj02Coord): Wgs84Coord {
  let estimate = wgs84Coord(coord.longitude, coord.latitude);
  for (let i = 0; i < 8; i += 1) {
    const projected = wgs84ToGcj02Local(estimate);
    estimate = wgs84Coord(
      estimate.longitude - (projected.longitude - coord.longitude),
      estimate.latitude - (projected.latitude - coord.latitude),
    );
  }
  return estimate;
}
