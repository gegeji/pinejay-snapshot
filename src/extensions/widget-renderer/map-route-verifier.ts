const OVERPASS_URLS = [
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
] as const;
const OSM_API_BASE = 'https://api.openstreetmap.org/api/0.6/relation/';
const OSM_RELATION_URL = 'https://www.openstreetmap.org/relation/';
const USER_AGENT = 'NanoClaw-map-route-verifier/1.0';
const EARTH_RADIUS_M = 6_371_008.8;
const DEFAULT_MAX_DEVIATION_M = 250;
const MIN_MAX_DEVIATION_M = 50;
const MAX_MAX_DEVIATION_M = 300;
const DEVIATION_SAMPLE_SPACING_M = 25;
const DEFAULT_SIMPLIFY_TOLERANCE_M = 15;
const MAX_DEVIATION_CHECK_POINTS = 2000;

export type Position = [number, number];
export type RouteGeometry =
  { type: 'LineString'; coordinates: Position[] } | { type: 'MultiLineString'; coordinates: Position[][] };

export interface RouteClaim {
  routeId: string;
  intendedName: string;
  aliases?: string[];
  geometry: RouteGeometry;
  crs: 'WGS-84';
  countryCode: string;
  sourceKind: 'osm-relation';
  sourceId: number;
  sourceUrl: string;
  maxDeviationM?: number;
}

export type RouteVerdict = 'pass' | 'fail' | 'cannot-determine';
export type RouteWarning = 'geometry-sparse' | 'length-difference' | 'source-coverage-partial';

export interface RouteCheck {
  routeId: string;
  intendedName: string;
  verdict: RouteVerdict;
  reason:
    | 'verified'
    | 'invalid-claim'
    | 'source-unavailable'
    | 'source-no-geometry'
    | 'source-metadata-mismatch'
    | 'name-mismatch'
    | 'geometry-too-sparse'
    | 'length-mismatch'
    | 'geometry-deviation-exceeded';
  sourceId: number;
  sourceUrl: string;
  sourceName: string | null;
  authoredPointCount: number;
  sourcePointCount: number;
  authoredLengthM: number | null;
  sourceLengthM: number | null;
  lengthRatio: number | null;
  authoredToSourceMaxM: number | null;
  sourceToAuthoredMaxM: number | null;
  maxDeviationM: number;
  checkedAt: string;
  warnings: RouteWarning[];
  evidence: string[];
}

export interface RouteVerificationReceipt {
  schema: 'nanoclaw.widget-route-verification.v1';
  status: RouteVerdict;
  checks: RouteCheck[];
  checkedAt: string;
}

export interface ResolvedOsmRoute {
  schema: 'nanoclaw.osm-route-geometry.v1';
  sourceKind: 'osm-relation';
  sourceId: number;
  sourceUrl: string;
  sourceTags: Record<string, string>;
  geometry: RouteGeometry;
  sourcePointCount: number;
  renderedPointCount: number;
  sourceLengthM: number;
  fetchedAt: string;
}

export interface RouteVerifierOptions {
  fetchImpl?: typeof fetch;
  overpassUrl?: string;
  now?: () => Date;
  simplifyToleranceM?: number;
}

interface OverpassElement {
  type?: string;
  id?: number;
  tags?: Record<string, string>;
  lon?: number;
  lat?: number;
  nodes?: number[];
  members?: Array<{
    type?: string;
    ref?: number;
    role?: string;
    geometry?: Array<{ lon?: number; lat?: number }>;
  }>;
}

interface OverpassPayload {
  elements?: OverpassElement[];
}

function hydrateRelation(payload: OverpassPayload, sourceId: number): OverpassElement | null {
  const relation = payload.elements?.find((element) => element.type === 'relation' && element.id === sourceId);
  if (!relation) return null;
  if (relation.members?.some((member) => Array.isArray(member.geometry))) return relation;
  const nodes = new Map(
    (payload.elements ?? [])
      .filter((element) => element.type === 'node' && Number.isFinite(element.id))
      .map((element) => [element.id!, { lon: element.lon, lat: element.lat }]),
  );
  const ways = new Map(
    (payload.elements ?? [])
      .filter((element) => element.type === 'way' && Number.isFinite(element.id))
      .map((element) => [element.id!, element]),
  );
  return {
    ...relation,
    members: (relation.members ?? []).map((member) => {
      if (member.type !== 'way' || !Number.isFinite(member.ref)) return member;
      const way = ways.get(member.ref!);
      return {
        ...member,
        geometry: (way?.nodes ?? [])
          .map((nodeId) => nodes.get(nodeId) ?? null)
          .filter(
            (node): node is { lon: number; lat: number } =>
              node !== null && Number.isFinite(node.lon) && Number.isFinite(node.lat),
          ),
      };
    }),
  };
}

function normalizeName(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

function validPosition(position: unknown): position is Position {
  return (
    Array.isArray(position) &&
    position.length >= 2 &&
    Number.isFinite(position[0]) &&
    Number.isFinite(position[1]) &&
    position[0] >= -180 &&
    position[0] <= 180 &&
    position[1] >= -90 &&
    position[1] <= 90
  );
}

function lines(geometry: RouteGeometry): Position[][] {
  return geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
}

function validGeometry(geometry: unknown): geometry is RouteGeometry {
  if (!geometry || typeof geometry !== 'object') return false;
  const candidate = geometry as RouteGeometry;
  const routeLines =
    candidate.type === 'LineString'
      ? [candidate.coordinates]
      : candidate.type === 'MultiLineString'
        ? candidate.coordinates
        : [];
  return (
    routeLines.length > 0 &&
    routeLines.every((line) => Array.isArray(line) && line.length >= 2 && line.every(validPosition))
  );
}

function haversineMetres(a: Position, b: Position): number {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function geometryLengthM(geometry: RouteGeometry): number {
  return lines(geometry).reduce(
    (total, line) => total + line.slice(1).reduce((sum, point, index) => sum + haversineMetres(line[index], point), 0),
    0,
  );
}

function pointCount(geometry: RouteGeometry): number {
  return lines(geometry).reduce((total, line) => total + line.length, 0);
}

function projected(point: Position, referenceLat: number): [number, number] {
  const rad = Math.PI / 180;
  return [EARTH_RADIUS_M * point[0] * rad * Math.cos(referenceLat * rad), EARTH_RADIUS_M * point[1] * rad];
}

function pointToSegmentMetres(point: Position, start: Position, end: Position): number {
  const refLat = (point[1] + start[1] + end[1]) / 3;
  const p = projected(point, refLat);
  const a = projected(start, refLat);
  const b = projected(end, refLat);
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const denominator = dx * dx + dy * dy;
  const t = denominator === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / denominator));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function pointToGeometryMetres(point: Position, geometry: RouteGeometry): number {
  let minimum = Number.POSITIVE_INFINITY;
  for (const line of lines(geometry)) {
    for (let index = 1; index < line.length; index += 1) {
      minimum = Math.min(minimum, pointToSegmentMetres(point, line[index - 1], line[index]));
    }
  }
  return minimum;
}

function downsampleUniform(points: Position[], maxPoints: number): Position[] {
  if (points.length <= maxPoints) return points;
  const stride = Math.ceil(points.length / maxPoints);
  const sampled: Position[] = [];
  for (let index = 0; index < points.length; index += stride) sampled.push(points[index]!);
  const last = points[points.length - 1]!;
  if (sampled[sampled.length - 1] !== last) sampled.push(last);
  return sampled;
}

function boundedForDeviationCheck(geometry: RouteGeometry): RouteGeometry {
  const boundedLines = lines(geometry).map((line) => downsampleUniform(line, MAX_DEVIATION_CHECK_POINTS));
  return boundedLines.length === 1
    ? { type: 'LineString', coordinates: boundedLines[0]! }
    : { type: 'MultiLineString', coordinates: boundedLines };
}

function maxSampledDeviationM(from: RouteGeometry, to: RouteGeometry): number {
  let maximum = 0;
  for (const line of lines(from)) {
    for (let index = 1; index < line.length; index += 1) {
      const start = line[index - 1];
      const end = line[index];
      const segmentLengthM = haversineMetres(start, end);
      const sampleCount = Math.max(1, Math.ceil(segmentLengthM / DEVIATION_SAMPLE_SPACING_M));
      for (let sample = 0; sample < sampleCount; sample += 1) {
        const progress = sample / sampleCount;
        const point: Position = [start[0] + (end[0] - start[0]) * progress, start[1] + (end[1] - start[1]) * progress];
        maximum = Math.max(maximum, pointToGeometryMetres(point, to));
      }
    }
    maximum = Math.max(maximum, pointToGeometryMetres(line[line.length - 1], to));
  }
  return maximum;
}

function perpendicularDistanceM(point: Position, start: Position, end: Position): number {
  return pointToSegmentMetres(point, start, end);
}

function simplifyLine(points: Position[], toleranceM: number): Position[] {
  if (points.length <= 2 || toleranceM <= 0) return points;
  let furthest = 0;
  let index = 0;
  for (let cursor = 1; cursor < points.length - 1; cursor += 1) {
    const distance = perpendicularDistanceM(points[cursor], points[0], points[points.length - 1]);
    if (distance > furthest) {
      furthest = distance;
      index = cursor;
    }
  }
  if (furthest <= toleranceM) return [points[0], points[points.length - 1]];
  const left = simplifyLine(points.slice(0, index + 1), toleranceM);
  const right = simplifyLine(points.slice(index), toleranceM);
  return [...left.slice(0, -1), ...right];
}

function geometryFromElement(element: OverpassElement): RouteGeometry | null {
  const routeLines = (element.members ?? [])
    .filter((member) => member.type === 'way' && Array.isArray(member.geometry))
    .map((member) =>
      (member.geometry ?? []).map((point) => [point.lon, point.lat] as unknown as Position).filter(validPosition),
    )
    .filter((line) => line.length >= 2);
  if (routeLines.length === 0) return null;
  return routeLines.length === 1
    ? { type: 'LineString', coordinates: routeLines[0] }
    : { type: 'MultiLineString', coordinates: routeLines };
}

async function fetchRelation(sourceId: number, options: RouteVerifierOptions): Promise<OverpassElement | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const errors: string[] = [];
  if (!options.overpassUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const endpoint = `${OSM_API_BASE}${sourceId}/full.json`;
    try {
      const response = await fetchImpl(endpoint, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return hydrateRelation((await response.json()) as OverpassPayload, sourceId);
    } catch (error) {
      errors.push(`${endpoint}: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  const endpoints = options.overpassUrl ? [options.overpassUrl] : [...OVERPASS_URLS];
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const query = `[out:json][timeout:30];relation(${sourceId});out body geom;`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'user-agent': USER_AGENT,
        },
        body: new URLSearchParams({ data: query }).toString(),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = (await response.json()) as OverpassPayload;
      return hydrateRelation(payload, sourceId);
    } catch (error) {
      errors.push(`${endpoint}: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Overpass unavailable (${errors.join('; ')})`);
}

export async function resolveOsmRouteGeometry(
  sourceId: number,
  options: RouteVerifierOptions = {},
): Promise<ResolvedOsmRoute> {
  if (!Number.isInteger(sourceId) || sourceId <= 0) throw new Error('sourceId must be a positive OSM relation id');
  const element = await fetchRelation(sourceId, options);
  if (!element) throw new Error(`OSM relation ${sourceId} was not found`);
  const sourceGeometry = geometryFromElement(element);
  if (!sourceGeometry) throw new Error(`OSM relation ${sourceId} contains no route geometry`);
  const tolerance = Number.isFinite(options.simplifyToleranceM)
    ? Math.max(0, Math.min(50, options.simplifyToleranceM!))
    : DEFAULT_SIMPLIFY_TOLERANCE_M;
  const simplifiedLines = lines(sourceGeometry).map((line) => simplifyLine(line, tolerance));
  const geometry: RouteGeometry =
    simplifiedLines.length === 1
      ? { type: 'LineString', coordinates: simplifiedLines[0] }
      : { type: 'MultiLineString', coordinates: simplifiedLines };
  return {
    schema: 'nanoclaw.osm-route-geometry.v1',
    sourceKind: 'osm-relation',
    sourceId,
    sourceUrl: `${OSM_RELATION_URL}${sourceId}`,
    sourceTags: element.tags ?? {},
    geometry,
    sourcePointCount: pointCount(sourceGeometry),
    renderedPointCount: pointCount(geometry),
    sourceLengthM: geometryLengthM(sourceGeometry),
    fetchedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
}

function overallStatus(checks: RouteCheck[]): RouteVerdict {
  if (checks.some((check) => check.verdict === 'fail')) return 'fail';
  if (checks.some((check) => check.verdict === 'cannot-determine')) return 'cannot-determine';
  return 'pass';
}

function emptyCheck(
  claim: RouteClaim,
  checkedAt: string,
  verdict: RouteVerdict,
  reason: RouteCheck['reason'],
  evidence: string[],
): RouteCheck {
  return {
    routeId: String(claim?.routeId ?? ''),
    intendedName: String(claim?.intendedName ?? ''),
    verdict,
    reason,
    sourceId: Number(claim?.sourceId ?? 0),
    sourceUrl: String(claim?.sourceUrl ?? ''),
    sourceName: null,
    authoredPointCount: validGeometry(claim?.geometry) ? pointCount(claim.geometry) : 0,
    sourcePointCount: 0,
    authoredLengthM: validGeometry(claim?.geometry) ? geometryLengthM(claim.geometry) : null,
    sourceLengthM: null,
    lengthRatio: null,
    authoredToSourceMaxM: null,
    sourceToAuthoredMaxM: null,
    maxDeviationM: DEFAULT_MAX_DEVIATION_M,
    checkedAt,
    warnings: [],
    evidence,
  };
}

export async function verifyMapRoutes(
  claims: RouteClaim[],
  options: RouteVerifierOptions = {},
): Promise<RouteVerificationReceipt> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const checks: RouteCheck[] = [];
  for (const claim of claims) {
    const sourceUrl = `${OSM_RELATION_URL}${claim?.sourceId}`;
    if (
      !claim ||
      !claim.routeId?.trim() ||
      !claim.intendedName?.trim() ||
      claim.crs !== 'WGS-84' ||
      claim.sourceKind !== 'osm-relation' ||
      !Number.isInteger(claim.sourceId) ||
      claim.sourceId <= 0 ||
      claim.sourceUrl !== sourceUrl ||
      !validGeometry(claim.geometry)
    ) {
      checks.push(
        emptyCheck(claim, checkedAt, 'fail', 'invalid-claim', [
          'Canonical WGS-84 geometry and exact OSM relation metadata are required.',
        ]),
      );
      continue;
    }
    let element: OverpassElement | null;
    try {
      element = await fetchRelation(claim.sourceId, options);
    } catch (error) {
      checks.push(
        emptyCheck(claim, checkedAt, 'cannot-determine', 'source-unavailable', [String((error as Error).message)]),
      );
      continue;
    }
    const sourceGeometry = element ? geometryFromElement(element) : null;
    if (!element || !sourceGeometry) {
      checks.push(
        emptyCheck(claim, checkedAt, 'cannot-determine', 'source-no-geometry', [
          `OSM relation ${claim.sourceId} returned no usable way geometry.`,
        ]),
      );
      continue;
    }
    const sourceNames = [
      element.tags?.name,
      element.tags?.['name:en'],
      element.tags?.['name:ko'],
      element.tags?.ref,
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    const accepted = [claim.intendedName, ...(claim.aliases ?? [])].map(normalizeName).filter(Boolean);
    const nameMatch = sourceNames.some((name) => {
      const normalized = normalizeName(name);
      return accepted.some((candidate) => normalized === candidate || normalized.includes(candidate));
    });
    const authoredPointCount = pointCount(claim.geometry);
    const sourcePointCount = pointCount(sourceGeometry);
    const minimumPoints = Math.min(50, Math.max(6, Math.ceil(sourcePointCount / 20)));
    const authoredLengthM = geometryLengthM(claim.geometry);
    const sourceLengthM = geometryLengthM(sourceGeometry);
    const lengthRatio = sourceLengthM > 0 ? authoredLengthM / sourceLengthM : 0;
    const boundedSourceGeometry = boundedForDeviationCheck(sourceGeometry);
    const boundedAuthoredGeometry = boundedForDeviationCheck(claim.geometry);
    const authoredToSourceMaxM = maxSampledDeviationM(boundedAuthoredGeometry, boundedSourceGeometry);
    const sourceToAuthoredMaxM = maxSampledDeviationM(boundedSourceGeometry, boundedAuthoredGeometry);
    const maxDeviationM = Number.isFinite(claim.maxDeviationM)
      ? Math.max(MIN_MAX_DEVIATION_M, Math.min(MAX_MAX_DEVIATION_M, claim.maxDeviationM!))
      : DEFAULT_MAX_DEVIATION_M;
    let verdict: RouteVerdict = 'pass';
    let reason: RouteCheck['reason'] = 'verified';
    const warnings: RouteWarning[] = [];
    const evidence: string[] = [
      `OSM relation ${claim.sourceId}: ${sourceNames.join(' / ') || '(unnamed)'}`,
      `points authored/source=${authoredPointCount}/${sourcePointCount}; length ratio=${lengthRatio.toFixed(4)}`,
      `bidirectional max deviation=${authoredToSourceMaxM.toFixed(1)}m/${sourceToAuthoredMaxM.toFixed(1)}m`,
    ];
    if (authoredPointCount < minimumPoints) warnings.push('geometry-sparse');
    if (lengthRatio < 0.65 || lengthRatio > 1.5) warnings.push('length-difference');
    if (sourceToAuthoredMaxM > Math.max(500, maxDeviationM * 2)) warnings.push('source-coverage-partial');
    if (!nameMatch) {
      verdict = 'fail';
      reason = 'name-mismatch';
    } else if (authoredToSourceMaxM > maxDeviationM) {
      verdict = 'fail';
      reason = 'geometry-deviation-exceeded';
    }
    if (warnings.length > 0) {
      evidence.push(`non-blocking fidelity warnings=${warnings.join(', ')}`);
    }
    if (verdict === 'fail' && reason === 'geometry-deviation-exceeded') {
      evidence.push(
        `Authored segment samples must remain within ${maxDeviationM.toFixed(0)}m of the trusted source corridor.`,
      );
    }
    checks.push({
      routeId: claim.routeId,
      intendedName: claim.intendedName,
      verdict,
      reason,
      sourceId: claim.sourceId,
      sourceUrl: claim.sourceUrl,
      sourceName: sourceNames[0] ?? null,
      authoredPointCount,
      sourcePointCount,
      authoredLengthM,
      sourceLengthM,
      lengthRatio,
      authoredToSourceMaxM,
      sourceToAuthoredMaxM,
      maxDeviationM,
      checkedAt,
      warnings,
      evidence,
    });
  }
  return { schema: 'nanoclaw.widget-route-verification.v1', status: overallStatus(checks), checks, checkedAt };
}
