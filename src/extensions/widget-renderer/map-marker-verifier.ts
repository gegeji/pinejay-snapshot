import {
  gcj02Coord,
  gcj02ToWgs84,
  haversineMetres,
  wgs84Coord,
  type Gcj02Coord,
  type Wgs84Coord,
} from '../geo/coordinates.js';

const DEFAULT_TOLERANCE_M = 100;
const MAX_SOURCE_POINT_PLAUSIBILITY_M = 5_000;
const AMAP_CONVERT_URL = 'https://restapi.amap.com/v3/assistant/coordinate/convert';
const AMAP_GEOCODE_URL = 'https://restapi.amap.com/v3/geocode/geo';
const AMAP_REVERSE_URL = 'https://restapi.amap.com/v3/geocode/regeo';
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse';
const USER_AGENT = 'NanoClaw-map-marker-verifier/1.0';

export interface MarkerClaim {
  placeId: string;
  intendedName: string;
  aliases?: string[];
  longitude: number;
  latitude: number;
  crs: 'WGS-84';
  countryCode: string;
  sourceUrl: string;
  sourceLongitude?: number;
  sourceLatitude?: number;
  sourceCrs?: 'WGS-84';
  sourceAccuracyM?: number;
  locationToleranceM?: number;
  expectedReferentClass?: 'land' | 'coastal' | 'marine';
}

export type MarkerVerdict = 'pass' | 'fail' | 'cannot-determine';

export interface MarkerCheck {
  placeId: string;
  intendedName: string;
  verdict: MarkerVerdict;
  reason:
    | 'verified'
    | 'distance-exceeded'
    | 'name-mismatch'
    | 'open-ocean'
    | 'provider-unavailable'
    | 'provider-no-result'
    | 'invalid-claim'
    | 'independent-control-unavailable';
  provider: 'amap' | 'nominatim' | null;
  providerCrs: 'GCJ-02' | 'WGS-84' | null;
  markerWgs84: { longitude: number; latitude: number };
  resolvedWgs84: { longitude: number; latitude: number } | null;
  observedName: string | null;
  distanceM: number | null;
  toleranceM: number;
  nameMatch: boolean | null;
  landWaterFlag: 'land' | 'water' | 'unresolved';
  conversionPath: Array<'wgs84-to-gcj02:amap-v3' | 'gcj02-to-wgs84:nanoclaw-iterative-v1'>;
  checkedAt: string;
  evidence: string[];
}

export interface MarkerVerificationReceipt {
  schema: 'nanoclaw.widget-marker-verification.v1';
  status: MarkerVerdict;
  checks: MarkerCheck[];
  checkedAt: string;
}

export interface MarkerVerifierOptions {
  amapApiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  nominatimMinIntervalMs?: number;
}

function wgs84FromClaim(claim: MarkerClaim): Wgs84Coord {
  if (
    claim.crs !== 'WGS-84' ||
    !Number.isFinite(claim.longitude) ||
    !Number.isFinite(claim.latitude) ||
    claim.longitude < -180 ||
    claim.longitude > 180 ||
    claim.latitude < -90 ||
    claim.latitude > 90
  ) {
    throw new Error('invalid WGS-84 marker coordinate');
  }
  return { longitude: claim.longitude, latitude: claim.latitude } as Wgs84Coord;
}

function gcj02FromAmapResponse(longitude: number, latitude: number): Gcj02Coord {
  return gcj02Coord(longitude, latitude, 'Amap GCJ-02');
}

function wgs84FromProvider(longitude: number, latitude: number): Wgs84Coord {
  return wgs84Coord(longitude, latitude, 'provider WGS-84');
}

function normalizeName(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

function acceptedNames(claim: MarkerClaim): string[] {
  return [claim.intendedName, ...(claim.aliases ?? [])].map(normalizeName).filter(Boolean);
}

function matchesName(claim: MarkerClaim, candidate: string): boolean {
  const normalized = normalizeName(candidate);
  return acceptedNames(claim).some((name) => normalized === name || normalized.includes(name));
}

function nameMatchTier(claim: MarkerClaim, candidate: string): 'exact' | 'substring' | 'none' {
  const normalized = normalizeName(candidate);
  const accepted = acceptedNames(claim);
  if (accepted.some((name) => normalized === name)) return 'exact';
  if (accepted.some((name) => normalized.includes(name))) return 'substring';
  return 'none';
}

function resolveSearchHit(claim: MarkerClaim, search: any[], marker: Wgs84Coord): any | null {
  const scored = search
    .map((item) => ({ item, tier: nameMatchTier(claim, String(item?.name ?? item?.display_name ?? '')) }))
    .filter((entry) => entry.tier !== 'none');
  if (scored.length === 0) return null;
  const bestTier = scored.some((entry) => entry.tier === 'exact') ? 'exact' : 'substring';
  const bestMatches = scored.filter((entry) => entry.tier === bestTier);
  if (bestMatches.length === 1) return bestMatches[0]!.item;

  const nearby = bestMatches
    .map((entry) => {
      const lon = Number(entry.item?.lon);
      const lat = Number(entry.item?.lat);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
      return { item: entry.item, distanceM: haversineMetres(marker, wgs84FromProvider(lon, lat)) };
    })
    .filter((candidate): candidate is { item: any; distanceM: number } => candidate !== null)
    .filter((candidate) => candidate.distanceM <= toleranceFor(claim, false))
    .sort((a, b) => a.distanceM - b.distanceM);
  return nearby[0]?.item ?? null;
}

function toleranceFor(claim: MarkerClaim, comparedAgainstPreciseSourcePoint: boolean): number {
  const value =
    (comparedAgainstPreciseSourcePoint ? claim.sourceAccuracyM : undefined) ??
    claim.locationToleranceM ??
    DEFAULT_TOLERANCE_M;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TOLERANCE_M;
}

function preciseSourcePoint(claim: MarkerClaim): Wgs84Coord | null {
  const supplied =
    claim.sourceLongitude !== undefined || claim.sourceLatitude !== undefined || claim.sourceCrs !== undefined;
  if (!supplied) return null;
  if (
    claim.sourceCrs !== 'WGS-84' ||
    !Number.isFinite(claim.sourceLongitude) ||
    !Number.isFinite(claim.sourceLatitude)
  ) {
    throw new Error('precise source coordinate must be a complete WGS-84 point');
  }
  return wgs84FromProvider(claim.sourceLongitude!, claim.sourceLatitude!);
}

function overallStatus(checks: MarkerCheck[]): MarkerVerdict {
  if (checks.some((check) => check.verdict === 'fail')) return 'fail';
  if (checks.some((check) => check.verdict === 'cannot-determine')) return 'cannot-determine';
  return 'pass';
}

async function fetchJson(fetchImpl: typeof fetch, url: URL): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`provider returned HTTP ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

function createNominatimFetcher(fetchImpl: typeof fetch, minIntervalMs: number): (url: URL) => Promise<any> {
  let lastRequestAt = 0;
  return async (url: URL) => {
    const waitMs = Math.max(0, lastRequestAt + minIntervalMs - Date.now());
    if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    lastRequestAt = Date.now();
    return fetchJson(fetchImpl, url);
  };
}

function unavailableCheck(claim: MarkerClaim, checkedAt: string, reason: MarkerCheck['reason']): MarkerCheck {
  return {
    placeId: claim.placeId,
    intendedName: claim.intendedName,
    verdict: 'cannot-determine',
    reason,
    provider: null,
    providerCrs: null,
    markerWgs84: { longitude: claim.longitude, latitude: claim.latitude },
    resolvedWgs84: null,
    observedName: null,
    distanceM: null,
    toleranceM: toleranceFor(claim, false),
    nameMatch: null,
    landWaterFlag: 'unresolved',
    conversionPath: [],
    checkedAt,
    evidence: [],
  };
}

async function verifyGlobal(
  claim: MarkerClaim,
  marker: Wgs84Coord,
  nominatimFetch: (url: URL) => Promise<any>,
  checkedAt: string,
): Promise<MarkerCheck> {
  const searchUrl = new URL(NOMINATIM_SEARCH_URL);
  searchUrl.searchParams.set('format', 'jsonv2');
  searchUrl.searchParams.set('limit', '8');
  searchUrl.searchParams.set('addressdetails', '1');
  searchUrl.searchParams.set('q', `${claim.intendedName}, ${claim.countryCode}`);
  const reverseUrl = new URL(NOMINATIM_REVERSE_URL);
  reverseUrl.searchParams.set('format', 'jsonv2');
  reverseUrl.searchParams.set('zoom', '18');
  reverseUrl.searchParams.set('lat', String(marker.latitude));
  reverseUrl.searchParams.set('lon', String(marker.longitude));

  let search: unknown;
  let reverse: any;
  try {
    search = await nominatimFetch(searchUrl);
    reverse = await nominatimFetch(reverseUrl);
  } catch {
    return unavailableCheck(claim, checkedAt, 'provider-unavailable');
  }
  if (!Array.isArray(search)) return unavailableCheck(claim, checkedAt, 'provider-unavailable');
  const resolved = resolveSearchHit(claim, search, marker);
  if (!resolved) return unavailableCheck(claim, checkedAt, 'provider-no-result');
  let resolvedWgs84: Wgs84Coord;
  let comparedAgainstPreciseSourcePoint: boolean;
  try {
    const precise = preciseSourcePoint(claim);
    const providerCentroid = wgs84FromProvider(Number(resolved.lon), Number(resolved.lat));
    if (precise && haversineMetres(precise, providerCentroid) > MAX_SOURCE_POINT_PLAUSIBILITY_M) {
      return unavailableCheck(claim, checkedAt, 'invalid-claim');
    }
    comparedAgainstPreciseSourcePoint = precise != null;
    resolvedWgs84 = precise ?? providerCentroid;
  } catch {
    return unavailableCheck(claim, checkedAt, 'invalid-claim');
  }
  const observedName = String(resolved.name ?? resolved.display_name ?? claim.intendedName);
  const distanceM = haversineMetres(marker, resolvedWgs84);
  const toleranceM = toleranceFor(claim, comparedAgainstPreciseSourcePoint);
  const water = !!reverse?.error || (!reverse?.display_name && !reverse?.name);
  const openOcean = water && claim.expectedReferentClass === 'land';
  const verdict: MarkerVerdict = openOcean || distanceM > toleranceM ? 'fail' : 'pass';
  const reason: MarkerCheck['reason'] = openOcean
    ? 'open-ocean'
    : distanceM > toleranceM
      ? 'distance-exceeded'
      : 'verified';
  return {
    placeId: claim.placeId,
    intendedName: claim.intendedName,
    verdict,
    reason,
    provider: 'nominatim',
    providerCrs: 'WGS-84',
    markerWgs84: marker,
    resolvedWgs84,
    observedName: observedName || null,
    distanceM,
    toleranceM,
    nameMatch: true,
    landWaterFlag: water ? 'water' : 'land',
    conversionPath: [],
    checkedAt,
    evidence: [claim.sourceUrl, 'provider:nominatim:forward', 'provider:nominatim:reverse'],
  };
}

function parseAmapLocation(value: unknown): Gcj02Coord {
  const [longitude, latitude] = String(value ?? '')
    .split(',')
    .map(Number);
  return gcj02FromAmapResponse(longitude, latitude);
}

async function verifyMainlandChina(
  claim: MarkerClaim,
  marker: Wgs84Coord,
  fetchImpl: typeof fetch,
  nominatimFetch: (url: URL) => Promise<any>,
  amapApiKey: string | undefined,
  checkedAt: string,
): Promise<MarkerCheck> {
  if (!amapApiKey) return unavailableCheck(claim, checkedAt, 'provider-unavailable');
  const convertUrl = new URL(AMAP_CONVERT_URL);
  convertUrl.searchParams.set('key', amapApiKey);
  convertUrl.searchParams.set('locations', `${marker.longitude.toFixed(6)},${marker.latitude.toFixed(6)}`);
  convertUrl.searchParams.set('coordsys', 'gps');
  convertUrl.searchParams.set('output', 'JSON');
  const forwardUrl = new URL(AMAP_GEOCODE_URL);
  forwardUrl.searchParams.set('key', amapApiKey);
  forwardUrl.searchParams.set('address', claim.intendedName);
  forwardUrl.searchParams.set('output', 'JSON');

  let converted: any;
  let forward: any;
  try {
    [converted, forward] = await Promise.all([fetchJson(fetchImpl, convertUrl), fetchJson(fetchImpl, forwardUrl)]);
  } catch {
    return unavailableCheck(claim, checkedAt, 'provider-unavailable');
  }
  if (String(converted?.status) !== '1' || String(forward?.status) !== '1' || !forward?.geocodes?.length) {
    return unavailableCheck(claim, checkedAt, 'provider-no-result');
  }
  const markerGcj02 = parseAmapLocation(converted.locations);
  const resolvedGcj02 = parseAmapLocation(forward.geocodes[0].location);
  const resolvedWgs84 = gcj02ToWgs84(resolvedGcj02);
  const reverseUrl = new URL(AMAP_REVERSE_URL);
  reverseUrl.searchParams.set('key', amapApiKey);
  reverseUrl.searchParams.set('location', `${markerGcj02.longitude.toFixed(6)},${markerGcj02.latitude.toFixed(6)}`);
  reverseUrl.searchParams.set('extensions', 'all');
  reverseUrl.searchParams.set('radius', String(Math.min(3000, Math.ceil(toleranceFor(claim, false)))));
  reverseUrl.searchParams.set('output', 'JSON');

  let reverse: any;
  try {
    reverse = await fetchJson(fetchImpl, reverseUrl);
  } catch {
    return unavailableCheck(claim, checkedAt, 'provider-unavailable');
  }
  if (String(reverse?.status) !== '1') return unavailableCheck(claim, checkedAt, 'provider-no-result');
  const candidates = [
    ...(Array.isArray(reverse?.regeocode?.pois) ? reverse.regeocode.pois.map((poi: any) => poi?.name) : []),
    reverse?.regeocode?.formatted_address,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  const observedName = candidates.find((candidate) => matchesName(claim, candidate)) ?? candidates[0] ?? null;
  const nameMatch = candidates.some((candidate) => matchesName(claim, candidate));
  const distanceM = haversineMetres(marker, resolvedWgs84);
  const toleranceM = toleranceFor(claim, false);
  const seaArea = reverse?.regeocode?.addressComponent?.seaArea;
  const water = typeof seaArea === 'string' && seaArea.length > 0;
  const openOcean = water && claim.expectedReferentClass === 'land';

  const controlUrl = new URL(NOMINATIM_REVERSE_URL);
  controlUrl.searchParams.set('format', 'jsonv2');
  controlUrl.searchParams.set('zoom', '18');
  controlUrl.searchParams.set('lat', String(marker.latitude));
  controlUrl.searchParams.set('lon', String(marker.longitude));
  let control: any;
  try {
    control = await nominatimFetch(controlUrl);
  } catch {
    return {
      ...unavailableCheck(claim, checkedAt, 'independent-control-unavailable'),
      provider: 'amap',
      providerCrs: 'GCJ-02',
      conversionPath: ['wgs84-to-gcj02:amap-v3', 'gcj02-to-wgs84:nanoclaw-iterative-v1'],
    };
  }
  if (!control?.display_name && !control?.name) {
    return {
      ...unavailableCheck(claim, checkedAt, 'independent-control-unavailable'),
      provider: 'amap',
      providerCrs: 'GCJ-02',
      conversionPath: ['wgs84-to-gcj02:amap-v3', 'gcj02-to-wgs84:nanoclaw-iterative-v1'],
    };
  }

  const verdict: MarkerVerdict = openOcean || !nameMatch || distanceM > toleranceM ? 'fail' : 'pass';
  const reason: MarkerCheck['reason'] = openOcean
    ? 'open-ocean'
    : !nameMatch
      ? 'name-mismatch'
      : distanceM > toleranceM
        ? 'distance-exceeded'
        : 'verified';
  return {
    placeId: claim.placeId,
    intendedName: claim.intendedName,
    verdict,
    reason,
    provider: 'amap',
    providerCrs: 'GCJ-02',
    markerWgs84: marker,
    resolvedWgs84,
    observedName,
    distanceM,
    toleranceM,
    nameMatch,
    landWaterFlag: water ? 'water' : 'land',
    conversionPath: ['wgs84-to-gcj02:amap-v3', 'gcj02-to-wgs84:nanoclaw-iterative-v1'],
    checkedAt,
    evidence: [
      claim.sourceUrl,
      'provider:amap:coordinate-convert',
      'provider:amap:forward',
      'provider:amap:reverse',
      'control:nominatim:wgs84-reverse',
    ],
  };
}

export async function verifyMapMarkers(
  claims: MarkerClaim[],
  options: MarkerVerifierOptions = {},
): Promise<MarkerVerificationReceipt> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nominatimFetch = createNominatimFetcher(fetchImpl, options.nominatimMinIntervalMs ?? 1_100);
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const checks: MarkerCheck[] = [];
  for (const claim of claims) {
    if (!claim.placeId || !claim.intendedName || !claim.sourceUrl || !/^[A-Z]{2}$/i.test(claim.countryCode)) {
      checks.push(unavailableCheck(claim, checkedAt, 'invalid-claim'));
      continue;
    }
    let marker: Wgs84Coord;
    try {
      marker = wgs84FromClaim(claim);
    } catch {
      checks.push(unavailableCheck(claim, checkedAt, 'invalid-claim'));
      continue;
    }
    checks.push(
      claim.countryCode.toUpperCase() === 'CN'
        ? await verifyMainlandChina(claim, marker, fetchImpl, nominatimFetch, options.amapApiKey, checkedAt)
        : await verifyGlobal(claim, marker, nominatimFetch, checkedAt),
    );
  }
  return {
    schema: 'nanoclaw.widget-marker-verification.v1',
    status: overallStatus(checks),
    checks,
    checkedAt,
  };
}
