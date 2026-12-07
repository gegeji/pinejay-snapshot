import type { WeatherAlertGeometry } from './types.js';

export function parseAlertGeometry(value: unknown): WeatherAlertGeometry {
  const geometry = value as WeatherAlertGeometry;
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type))
    throw new Error('Missing official alert polygon');
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  if (
    !Array.isArray(polygons) ||
    !polygons.length ||
    polygons.some(
      (polygon) =>
        !Array.isArray(polygon) ||
        !polygon.length ||
        polygon.some(
          (ring) =>
            !Array.isArray(ring) ||
            ring.length < 4 ||
            ring.some(
              (point) =>
                !Array.isArray(point) || point.length < 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]),
            ),
        ),
    )
  )
    throw new Error('Malformed official alert polygon');
  return geometry;
}

function ringContains(ring: number[][], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i],
      [xj, yj] = ring[j];
    const cross = (x - xi) * (yj - yi) - (y - yi) * (xj - xi);
    if (
      Math.abs(cross) < 1e-10 &&
      x >= Math.min(xi, xj) &&
      x <= Math.max(xi, xj) &&
      y >= Math.min(yi, yj) &&
      y <= Math.max(yi, yj)
    )
      return true;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function alertGeometryContains(
  geometry: WeatherAlertGeometry,
  point: { latitude: number; longitude: number },
): boolean {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  return polygons.some(
    (rings) =>
      ringContains(rings[0], point.longitude, point.latitude) &&
      !rings.slice(1).some((ring) => ringContains(ring, point.longitude, point.latitude)),
  );
}
