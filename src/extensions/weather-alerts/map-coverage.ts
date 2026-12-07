import type { NormalizedWeatherAlert } from './types.js';
import type { WeatherMapPlace, WeatherNeighborhood } from './map-types.js';
import { alertGeometryContains } from './alert-geometry.js';

export type PlaceCoverage = 'covered' | 'excluded' | 'unknown';

function withIssuingArea(alert: NormalizedWeatherAlert): NormalizedWeatherAlert {
  if (alert.sourceProvider !== 'qweather') return alert;
  const issuer = alert.headline.match(/^([^：:【】]+?(?:省|市|区|县))气象台/)?.[1];
  if (!issuer) return alert;
  const index = alert.areaName.indexOf(issuer);
  if (index < 0) return alert;
  return { ...alert, areaName: alert.areaName.slice(0, index + issuer.length) };
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function precedingAreaList(prefix: string): string | null {
  const pattern = /(?:过去[^，,]*[，,]|预计)([^。；\n]*?)(?:已出现|未来\d|\d+小时)/g;
  let result: string | null = null;
  for (const match of prefix.matchAll(pattern)) {
    const candidate = match[1].trim();
    if (/[区县市镇湾口]|街道/.test(candidate) && !/预警|气象台|预计|提醒/.test(candidate)) result = candidate;
  }
  return result;
}

function scopesOf(alert: NormalizedWeatherAlert): string[] {
  if (!alert.content || !alert.detailAvailable || !alert.type || !alert.level) return [];
  const type = escapePattern(alert.type),
    level = escapePattern(alert.level);
  const signal = `${type}${level}预警(?:信号)?`;
  const scopes: string[] = [];
  for (const sentence of alert.content
    .replace(/【[^】]*】/g, '')
    .replace(/[“”"']/g, '')
    .split(/[。；;\n]/)) {
    const upgrades = new RegExp(
      `将((?:(?!预警|将).)*?)${type}(?:白色|蓝色|黄色|橙色|红色)?预警(?:信号)?(?:升级|提升)(?:为|至)(?:${type})?${level}`,
      'g',
    );
    for (const match of sentence.matchAll(upgrades)) scopes.push(match[1].trim());
    const expansions = new RegExp(`${signal}扩展(?:至|到)([^，,]*)`, 'g');
    for (const match of sentence.matchAll(expansions)) {
      const scope = match[1].trim();
      const resolved = /^(?:上述区域|上述地区)$/.test(scope)
        ? precedingAreaList(sentence.slice(0, match.index))
        : scope;
      if (resolved) scopes.push(resolved);
    }
    const anyLevel = '(?:白色|蓝色|黄色|橙色|红色)';
    const publishing = new RegExp(
      `(?:继续发布|发布|维持|生效范围为|发布范围为)((?:(?!预警|发布|维持).)*?${type}${anyLevel})预警(?:信号)?`,
      'g',
    );
    for (const match of sentence.matchAll(publishing)) {
      const prefix = sentence.slice(0, match.index);
      for (const part of match[1].split(new RegExp(`(?<=${type}${anyLevel})[和、]`))) {
        const scope = part.match(new RegExp(`^(.*?)${type}${level}$`))?.[1].trim();
        if (scope === undefined) continue;
        const resolved = !scope && /在上述(?:区域|地区)$/.test(prefix) ? precedingAreaList(prefix) : scope;
        if (resolved) scopes.push(resolved);
      }
    }
    const continuing = /(?:^|，|,)([^，,]*?预警(?:信号)?)继续生效/g;
    for (const match of sentence.matchAll(continuing)) {
      for (const part of match[1].split(/预警(?:信号)?[、和]/)) {
        const scope = part.match(new RegExp(`^(.*?)${type}${level}(?:预警(?:信号)?)?$`))?.[1].trim();
        if (scope) scopes.push(scope);
      }
    }
  }
  return scopes;
}

export function weatherWarningVariants(alert: NormalizedWeatherAlert): NormalizedWeatherAlert[] {
  const levels = ['白色', '蓝色', '黄色', '橙色', '红色'];
  if (!levels.includes(alert.level ?? '')) return [alert];
  const variants = levels
    .map((level) => ({ ...alert, level }))
    .filter((variant) => scopesOf(withIssuingArea(variant)).length > 0);
  if (!variants.length) return [alert];
  return variants.map((variant) => (variant.level === alert.level ? alert : variant));
}

function isWholeAreaPhrase(scope: string): boolean {
  return /^(?:(?:全市|全区|全县|全境|我市|我区|本市|本区|辖区)(?:(?:各|所有)(?:区县|镇街|乡镇|街道|区|县|镇|乡))?|各镇|所有镇)$/.test(
    scope,
  );
}

function isAreaWideScope(alert: NormalizedWeatherAlert, scope: string): boolean {
  return isWholeAreaPhrase(scope) || [alert.areaName, shortWeatherPlaceName(alert.areaName)].includes(scope);
}

export function hasAreaWideScope(alert: NormalizedWeatherAlert): boolean {
  alert = withIssuingArea(alert);
  return scopesOf(alert).some((scope) => isAreaWideScope(alert, scope));
}

export function warningNamedPlaceQueries(alert: NormalizedWeatherAlert, name: string): string[] {
  alert = withIssuingArea(alert);
  const queries = new Set<string>();
  for (const scope of scopesOf(alert)) {
    const rest = scope.replace(
      /([^、，,和及与（）()]+?(?:区|县|市))[（(]([^）)]+)[）)]/g,
      (_all, parent: string, children: string) => {
        if (namesPlace(children, name))
          queries.add((alert.areaName.endsWith(parent) ? alert.areaName : alert.areaName + parent) + name);
        return '';
      },
    );
    if (namesPlace(rest, name)) queries.add(alert.areaName + name);
  }
  return [...queries];
}

function namesPlace(scope: string, name: string): boolean {
  const bare = name.replace(/街道$|镇$/, '');
  return new RegExp(`${escapePattern(bare)}(?:镇|街道)?(?=[、，,。；;及和与\\s]|$)`).test(scope);
}

function scopeCoversPlace(scope: string, place: WeatherMapPlace): PlaceCoverage {
  let restricted = false;
  let covered = false;
  const rest = scope.replace(
    /([^、，,和及与（）()]+?(?:区|县|市))[（(]([^）)]+)[）)]/g,
    (_all, parent: string, children: string) => {
      if (place.fullName.includes(parent)) {
        restricted = true;
        if (isWholeAreaPhrase(children) || namesPlace(children, place.name) || place.name === parent) covered = true;
      }
      return '';
    },
  );
  if (covered || [place.name, place.district].some((name) => name && namesPlace(rest, name))) return 'covered';
  if (restricted) return 'excluded';
  return /[、，]|镇|街道|区各|县各|[区县市]$/.test(scope) ? 'excluded' : 'unknown';
}

export function coversWeatherPlace(alert: NormalizedWeatherAlert, place: WeatherMapPlace): PlaceCoverage {
  alert = withIssuingArea(alert);
  if (alert.geometry) return alertGeometryContains(alert.geometry, place) ? 'covered' : 'excluded';
  const belongs = place.fullName.startsWith(alert.areaName);
  if (!belongs) return 'excluded';
  const scopes = scopesOf(alert);
  if (!scopes.length) return 'unknown';
  if (hasAreaWideScope(alert)) return 'covered';
  const results = scopes.map((scope) => scopeCoversPlace(scope, place));
  return results.includes('covered') ? 'covered' : results.includes('excluded') ? 'excluded' : 'unknown';
}

export function matchedWeatherPlaces(alert: NormalizedWeatherAlert, neighborhood: WeatherNeighborhood): string[] {
  return neighborhood.places.filter((place) => coversWeatherPlace(alert, place) === 'covered').map((place) => place.id);
}

export type RegisteredAreaWarningCoverage = 'full' | 'partial' | 'excluded' | 'unknown';

export function registeredAreaWarningCoverage(
  alert: NormalizedWeatherAlert,
  registeredName: string,
): RegisteredAreaWarningCoverage {
  alert = withIssuingArea(alert);
  if (!registeredName.startsWith(alert.areaName)) return 'excluded';
  const scopes = scopesOf(alert);
  if (!scopes.length) return 'unknown';
  if (hasAreaWideScope(alert)) return 'full';
  const name = registeredName.slice(alert.areaName.length);
  const shortName = shortWeatherPlaceName(registeredName);
  for (const scope of scopes) {
    for (const match of scope.matchAll(/([^、，,和及与（）()]+?(?:区|县|市))[（(]([^）)]+)[）)]/g)) {
      if ((match[1] === shortName || match[1] === registeredName) && isWholeAreaPhrase(match[2])) return 'full';
    }
  }
  if (
    scopes.some((scope) =>
      namesPlace(scope.replace(/[^、，,和及与（）()]+?(?:区|县|市)[（(][^）)]+[）)]/g, ''), name || shortName),
    )
  )
    return 'full';
  if (registeredName === alert.areaName) return 'partial';
  if (scopes.some((scope) => scope.includes(`${shortName}（`) || scope.includes(`${shortName}(`))) return 'partial';
  const coverage = coversWeatherPlace(alert, {
    id: registeredName,
    fullName: registeredName,
    name,
    latitude: 0,
    longitude: 0,
    source: 'registered administrative name',
  });
  return coverage === 'covered' ? 'full' : coverage;
}

export function warningCoversRegisteredArea(alert: NormalizedWeatherAlert, registeredName: string): boolean {
  const coverage = registeredAreaWarningCoverage(alert, registeredName);
  return coverage === 'full' || coverage === 'partial' || (coverage === 'unknown' && alert.areaName === registeredName);
}

export function shortWeatherPlaceName(fullName: string): string {
  return fullName.match(/([^省市区县]{1,12}(?:区|县|市|镇|街道))$/)?.[1] ?? fullName;
}
