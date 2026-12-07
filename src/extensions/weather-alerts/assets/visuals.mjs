import weatherMapResources from '../../../shared/i18n/weather-map-resources.json' with { type: 'json' };
const defaultWeatherCopy = weatherMapResources['zh-CN'].translation.weatherMap;
export const severityScale = Object.freeze([
  { rank: 1, label: defaultWeatherCopy.notice, color: 'transparent', ink: '#777C87', notifyNearby: false },
  { rank: 2, label: defaultWeatherCopy.yellow, color: '#F4D35E', ink: '#473A0D', notifyNearby: false },
  { rank: 3, label: defaultWeatherCopy.orange, color: '#F39A47', ink: '#47240E', notifyNearby: true },
  { rank: 4, label: defaultWeatherCopy.red, color: '#D94B45', ink: '#FFFFFF', notifyNearby: true },
]);

export function selectWeatherMarkers(markers, budget, project) {
  const selected = markers.filter(({ p }) => p.focus);
  const remaining = markers.filter((marker) => !selected.includes(marker));
  const keys = ({ p }) => p.alerts.map((a) => a.identifier || a.file);
  const uncovered = new Set(markers.flatMap(keys));
  for (const marker of selected) for (const key of keys(marker)) uncovered.delete(key);
  const spread = ({ p }) => {
    const a = project(p);
    return selected.length
      ? Math.min(
          ...selected.map(({ p: other }) => {
            const b = project(other);
            return (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
          }),
        )
      : 1;
  };
  while (uncovered.size && remaining.length) {
    let best = -1,
      covered = 0,
      distance = -1;
    for (let i = 0; i < remaining.length; i++) {
      const count = new Set(keys(remaining[i]).filter((key) => uncovered.has(key))).size;
      const separation = spread(remaining[i]);
      if (count > covered || (count === covered && count > 0 && separation > distance)) {
        best = i;
        covered = count;
        distance = separation;
      }
    }
    if (best < 0) break;
    const chosen = remaining.splice(best, 1)[0];
    selected.push(chosen);
    for (const key of keys(chosen)) uncovered.delete(key);
  }
  while (selected.length < budget && remaining.length) {
    let best = 0,
      score = -1;
    for (let i = 0; i < remaining.length; i++) {
      const distance = spread(remaining[i]);
      if (distance > score) {
        score = distance;
        best = i;
      }
    }
    selected.push(remaining.splice(best, 1)[0]);
  }
  return selected;
}

export function hasWeatherReading(place) {
  return Number.isFinite(place.weather?.temperatureC);
}

export function weatherCoverageZoom(places, zoom, project) {
  const scales = new Map();
  for (const place of places) {
    const point = project(place);
    const scale = Math.max(Math.abs(point.x - 450) / 350, Math.abs(point.y - 560) / 350, 1);
    for (const alert of place.alerts) {
      const key = alert.identifier || alert.file;
      scales.set(key, Math.min(scales.get(key) ?? Infinity, scale));
    }
  }
  return zoom - Math.log2(Math.max(1, ...scales.values()));
}

export function weatherDisplayPlaces(places, daily) {
  return daily ? places : places.filter((place) => place.focus || place.alerts.length || hasWeatherReading(place));
}
const unknown = Object.freeze({
  rank: null,
  label: defaultWeatherCopy.unknownSeverity,
  color: '#D9DCE2',
  ink: '#50555F',
  state: 'unknown',
  notifyNearby: false,
});
const notice = Object.freeze({ ...severityScale[0], state: 'notice' });

export function warningSeverity({ provider, level, type }, copy = defaultWeatherCopy) {
  let rank;
  if (provider === 'nws' || provider === 'meteoalarm') {
    rank = { Minor: 1, Moderate: 2, Severe: 3, Extreme: 4 }[level];
  } else if (provider === 'china-weather') {
    if (level === '白色' && type === '台风') return { ...notice, label: copy.notice };
    rank = { 蓝色: 1, 黄色: 2, 橙色: 3, 红色: 4 }[level];
  } else if (provider === 'jma') {
    rank = { レベル1: 1, レベル2: 1, 注意報: 1, レベル3: 2, 警報: 2, レベル4: 3, 危険警報: 3, レベル5: 4, 特別警報: 4 }[
      level
    ];
  } else if (provider === 'kma-web') {
    rank = { 주의보: 2, 경보: 3, 중대경보: 4 }[level];
  } else if (provider === 'met-malaysia') {
    rank = { WASPADA: 2, BURUK: 3, BAHAYA: 4 }[level];
  } else if (provider === 'msc') {
    rank = { yellow: 2, orange: 3, red: 4 }[level?.toLowerCase()];
  }
  const value = rank === 1 ? notice : rank ? { ...severityScale[rank - 1], state: 'ranked' } : unknown;
  return { ...value, label: rank ? copy[['notice', 'yellow', 'orange', 'red'][rank - 1]] : copy.unknownSeverity };
}

export function warningBadgeStyle(severity, darkBackground = false) {
  const attention = severity.state === 'notice';
  return {
    background: attention && darkBackground ? '#FFFFFF' : severity.color,
    color: severity.ink,
    border: attention && !darkBackground ? '1px solid ' + severity.ink : 'none',
  };
}

const airBadgeColors = Object.freeze({
  good: { background: '#8FD09E', color: '#17351F' },
  moderate: { background: severityScale[1].color, color: severityScale[1].ink },
  sensitive: { background: severityScale[2].color, color: severityScale[2].ink },
  unhealthy: { background: severityScale[3].color, color: severityScale[3].ink },
});

export function airBadgeStyle(band) {
  return { ...(airBadgeColors[band] ?? airBadgeColors.good) };
}

export const iconCatalog = Object.freeze(
  Object.entries(defaultWeatherCopy.conditions).filter(([kind]) => !['lightning', 'dust', 'haze'].includes(kind)),
);

export function weatherKindFromWmo(code, isDay) {
  if (code === 0 || code === 1) return isDay ? 'clear-day' : 'clear-night';
  if (code === 2) return isDay ? 'partly-cloudy-day' : 'partly-cloudy-night';
  if (code === 3) return 'overcast';
  if ([45, 48].includes(code)) return 'fog';
  if ([51, 53, 55].includes(code)) return 'drizzle';
  if ([56, 57, 66, 67].includes(code)) return 'freezing-rain';
  if ([61, 63].includes(code)) return 'rain';
  if (code === 65) return 'heavy-rain';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'snow';
  if ([80, 81, 82].includes(code)) return 'showers';
  if (code === 95) return 'thunderstorm';
  if ([96, 99].includes(code)) return 'thunder-hail';
  return 'unknown';
}

export function weatherKindFromQWeather(code, isDay) {
  if (['100', '150'].includes(code)) return isDay ? 'clear-day' : 'clear-night';
  if (['101', '102', '103', '151', '152', '153'].includes(code))
    return isDay ? 'partly-cloudy-day' : 'partly-cloudy-night';
  if (code === '104') return 'overcast';
  if (['300', '301', '350', '351'].includes(code)) return 'showers';
  if (['302', '303'].includes(code)) return 'thunderstorm';
  if (code === '304') return 'thunder-hail';
  if (code === '309') return 'drizzle';
  if (['305', '306', '314', '399'].includes(code)) return 'rain';
  if (['307', '308', '310', '311', '312', '315', '316', '317', '318'].includes(code)) return 'heavy-rain';
  if (code === '313') return 'freezing-rain';
  if (['404', '405', '406', '456'].includes(code)) return 'sleet';
  if (['400', '401', '402', '403', '407', '408', '409', '410', '457', '499'].includes(code)) return 'snow';
  if (['500', '501', '509', '510', '514', '515'].includes(code)) return 'fog';
  return 'unknown';
}

const warningKindRules = Object.freeze([
  ['wind', /飓风级|暴风级|hurricane force|storm force/i],
  [
    'typhoon',
    /台风|颱風|台風|태풍|热带气旋|熱帶氣旋|热带风暴|热带低气压|飓风|typhoon|hurricane|tropical (cyclone|storm|depression)/i,
  ],
  ['tornado', /龙卷|龍捲|竜巻|tornado|waterspout/i],
  ['volcano', /火山|灰烬|volcan|\bash(fall)?\b/i],
  [
    'geohazard',
    /地质|地質|滑坡|泥石流|崩塌|塌陷|地裂缝|沉降|山泥倾泻|土砂|산사태|地震|landslide|debris flow|mudslide|earthquake/i,
  ],
  ['avalanche', /雪崩|なだれ|눈사태|avalanche/i],
  ['fire', /火险|火險|火灾|火災|野火|红旗|산불|fire|red flag/i],
  ['flood', /洪|涝|澇|淹水|水浸|水文|高水位|险情|凌汛|汛|融雪|flood|hydrologic|high water/i],
  [
    'marine',
    /海啸|海嘯|津波|지진해일|风暴潮|高潮|폭풍해일|潮汐|海浪|波浪|风浪|涌浪|大浪|풍랑|海况|海岸|沿海活动|海滩|激流|渔业|海上风险|海洋|海域|小型船只|冰山|海面结冰|冷冻喷雾|tsunami|storm surge|surf|rip current|swell|sea state|hazardous seas|beach|coastal event|marine|small craft|iceberg|freezing spray/i,
  ],
  ['haze', /霾|污染|臭氧|空气质量|空气不易扩散|浓烟|smoke|air quality|air stagnation|haze|smog|ozone/i],
  ['dust', /沙尘|扬尘|浮尘|黄尘|浮沉|粉尘|황사|dust|\bsand/i],
  ['thunder-hail', /冰雹|hail/i],
  ['freezing-rain', /冻雨|冻毛毛雨|冰风暴|freezing (rain|drizzle)|ice storm/i],
  ['fog', /雾|霧|能见度|안개|fog|visibility|mist/i],
  ['ice', /结冰|結冰|积冰|凝冻|冰冻|道路冰雪|着氷|着雪|\bic(e|ing)\b/i],
  ['thunderstorm', /雷雨|雷暴|强对流|thunder/i],
  ['lightning', /雷|번개|낙뢰|lightning/i],
  ['heat', /高温|热浪|炎热|过热|中暑|干热风|폭염|heat|high.?temperature/i],
  ['cold', /风寒|寒|冷|低温|霜|降温|暴露风险|牧羊人|한파|chill|cold|frost|freeze|arctic outflow|low.?temperature/i],
  ['snow', /雪|冬季|대설|snow|blizzard|winter/i],
  ['wind', /风(?!险)|風|飑|下击暴流|강풍|wind|gale|squall|downburst|\bstorm\b/i],
  ['drought', /旱|枯水|缺水|干燥|乾燥|건조|低湿度|饮水困难|低水位|drought|\bdry|low humidity|low water/i],
  ['heavy-rain', /暴雨|大雨|强降雨|强降水|短时强降|豪雨|호우|heavy rain|rainfall|torrential/i],
  ['rain', /雨|降水|rain|drizzle/i],
  ['health', /医疗|一氧化碳|感冒|呼吸道|腹泻|肠道|心脑血管|脑卒中/i],
  [
    'general',
    /其他|天气预警|一般天气|灾害风险|恶劣天气|特殊天气|危险天气|空间天气|农业|停课|停工|气温预警|other|special weather|hazardous weather|severe weather|weather advisory|short term forecast|administrative|emergency|civil|evacuation|shelter|blue alert|child abduction|telephone|law enforcement|hazardous materials|radiological|nuclear|\btest\b/i,
  ],
]);

export function warningKind(type = '') {
  for (const [kind, pattern] of warningKindRules) if (pattern.test(type)) return kind;
  return 'unknown';
}

const currentWeatherRisks = Object.freeze([
  'tornado',
  'typhoon',
  'thunder-hail',
  'thunderstorm',
  'heavy-rain',
  'lightning',
  'freezing-rain',
  'snow',
  'wind',
  'rain',
  'fog',
  'dust',
  'haze',
  'heat',
  'cold',
]);

const precipitationRiskUpgrades = Object.freeze({
  drizzle: ['rain', 'heavy-rain', 'thunderstorm', 'thunder-hail'],
  rain: ['heavy-rain', 'thunderstorm', 'thunder-hail'],
  showers: ['heavy-rain', 'thunderstorm', 'thunder-hail'],
  'heavy-rain': ['thunderstorm', 'thunder-hail'],
  thunderstorm: ['thunder-hail'],
  'thunder-hail': [],
  snow: [],
  sleet: [],
  'freezing-rain': [],
});

export function currentWeatherPresentation({ weather, alerts, provider, partial = false }, copy = defaultWeatherCopy) {
  const condition = weatherKindFromWmo(weather?.code, weather?.isDay);
  const candidates = alerts
    .flatMap((alert) => {
      const kind = warningKind(alert.type || '');
      const order = currentWeatherRisks.findIndex((candidate) => candidate === kind);
      if (order < 0) return [];
      const source = alert.sourceProvider || provider;
      const severity = warningSeverity({
        provider: source === 'qweather' ? 'china-weather' : source,
        type: alert.type,
        level: alert.level,
      });
      return [
        {
          kind,
          order,
          rank: severity.rank ?? 0,
          partial: alert.partial ?? partial,
        },
      ];
    })
    .sort((a, b) => b.rank - a.rank || a.order - b.order);
  const warning = candidates[0];
  if (!warning) return { kind: condition, label: null };
  const upgrades = precipitationRiskUpgrades[condition];
  const kind = !upgrades || upgrades.includes(warning.kind) ? warning.kind : condition;
  return {
    kind,
    label: (warning.partial ? copy.partialRisks : copy.risks)[currentWeatherRisks[warning.order]],
  };
}

export function weatherSvg(kind, mono = false) {
  const stroke = mono ? 'currentColor' : '#768495';
  const fill = mono ? 'none' : '#D3DAE2';
  const rain = mono ? 'currentColor' : '#679BBC';
  const sun = mono ? 'currentColor' : '#D4AF55';
  const path = (d, color = stroke, width = 2.2, extra = '') =>
    `<path d="${d}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" ${extra}/>`;
  const circle = (cx, cy, r, color, extra = '') => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" ${extra}/>`;
  const cloud = `<path d="M12 29C5 29 3 20 9 17C9 7 24 5 29 14C40 11 46 26 36 29Z" fill="${fill}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>`;
  const smallSun = circle(32, 11, 8, mono ? 'none' : '#EAC96F', `stroke="${sun}" stroke-width="2"`);
  const moon = `<path d="M32 4A14 14 0 1 0 39 29A16 16 0 0 1 32 4Z" fill="${mono ? 'none' : '#DAC583'}" stroke="${sun}" stroke-width="2"/>`;
  const flake = (x, y, s = 1) =>
    `<g transform="translate(${x} ${y}) scale(${s})">${path('M0 -5V5M-4.3 -2.5L4.3 2.5M-4.3 2.5L4.3 -2.5', rain, 1.8)}</g>`;
  const bolt = (d, width = 2.2) =>
    `<path d="${d}" fill="${mono ? 'none' : '#EAC96F'}" stroke="${sun}" stroke-width="${width}" stroke-linejoin="round"/>`;
  const thermometer = path('M28 24V9A5 5 0 0 1 38 9V24A9 9 0 1 1 28 24Z', stroke);
  const drops = path('M14 33L11 39M24 33L21 39M34 33L31 39', rain, 2.4);
  let body;
  switch (kind) {
    case 'clear-day':
      body =
        circle(24, 21, 9, mono ? 'none' : '#EAC96F', `stroke="${sun}" stroke-width="2"`) +
        path('M24 3V6M24 36V39M6 21H9M39 21H42M11 8L14 11M34 31L37 34M11 34L14 31M34 11L37 8', sun);
      break;
    case 'clear-night':
      body = moon + path('M38 5V11M35 8H41', sun, 1.7);
      break;
    case 'partly-cloudy-day':
      body = smallSun + `<g transform="translate(-2 5) scale(.93)">${cloud}</g>`;
      break;
    case 'partly-cloudy-night':
      body =
        `<g transform="translate(11 0) scale(.78)">${moon}</g>` +
        `<g transform="translate(-2 5) scale(.93)">${cloud}</g>`;
      break;
    case 'overcast':
      body =
        `<g transform="translate(10 -3) scale(.78)" opacity=".65">${cloud}</g>` +
        `<g transform="translate(-2 6) scale(.95)">${cloud}</g>`;
      break;
    case 'clearing':
      body =
        `<g transform="translate(0 6) scale(.7)">${cloud}</g>` +
        circle(38, 10, 6, mono ? 'none' : '#EAC96F', `stroke="${sun}" stroke-width="2"`) +
        path('M28 30H42M37 25L42 30L37 35', stroke, 2);
      break;
    case 'drizzle':
      body = `<g transform="translate(0 -3)">${cloud}</g>` + path('M15 32L13 36M30 32L28 36', rain);
      break;
    case 'rain':
      body = `<g transform="translate(0 -3)">${cloud}</g>` + drops;
      break;
    case 'heavy-rain':
      body =
        `<g transform="translate(0 -4)">${cloud}</g>` +
        path('M11 29L8 34M20 29L17 34M29 29L26 34M38 29L35 34M14 37L12 41M29 37L27 41', rain, 2.5);
      break;
    case 'showers':
      body =
        `<g transform="translate(7 0) scale(.8)">${smallSun}</g><g transform="translate(0 -2)">${cloud}</g>` + drops;
      break;
    case 'lightning':
      body = bolt('M27 4L12 24H22L19 40L36 18H26L30 4Z') + path('M37 8L41 5M40 13H44M8 30L4 32M9 36L6 39', sun, 1.8);
      break;
    case 'thunderstorm':
      body =
        `<g transform="translate(0 -5)">${cloud}</g>` +
        bolt('M24 28L18 36H23L21 42L31 32H26L29 28Z', 1.8) +
        path('M11 31L9 36M37 31L35 36', rain);
      break;
    case 'thunder-hail':
      body =
        `<g transform="translate(0 -5)">${cloud}</g>` +
        bolt('M23 28L18 35H23L21 42L30 31H25L28 28Z', 1.8) +
        circle(10, 34, 2.6, mono ? 'none' : '#AAC2D2', `stroke="${rain}" stroke-width="1.8"`) +
        circle(37, 35, 2.6, mono ? 'none' : '#AAC2D2', `stroke="${rain}" stroke-width="1.8"`);
      break;
    case 'snow':
      body = `<g transform="translate(0 -5)">${cloud}</g>` + flake(14, 35, 0.85) + flake(32, 35, 0.85);
      break;
    case 'sleet':
      body = `<g transform="translate(0 -5)">${cloud}</g>` + flake(31, 35, 0.85) + path('M14 30L11 38', rain, 2.5);
      break;
    case 'freezing-rain':
      body =
        `<g transform="translate(0 -5)">${cloud}</g>` +
        path('M11 29L8 35M21 29L18 35', rain) +
        `<path d="M33 29L38 35L33 41L28 35Z" fill="${mono ? 'none' : '#DCE9F2'}" stroke="${rain}" stroke-width="1.8"/>`;
      break;
    case 'fog':
      body = `<g transform="translate(0 -5)">${cloud}</g>` + path('M6 27H35M13 33H43M6 39H33', stroke, 2.4);
      break;
    case 'wind':
      body = path('M5 14H29C39 14 36 3 30 6M4 22H36C47 22 44 11 39 14M8 30H25C35 30 32 42 25 37', stroke, 2.8);
      break;
    case 'typhoon':
      body = `<path d="M14.64 20.35C14.3 9 25 2.5 40.5 7.5C34 5.5 28.5 8 26.46 12.82A9.5 9.5 0 0 1 33.36 23.65C33.7 35 23 41.5 7.5 36.5C14 38.5 19.5 36 21.54 31.18A9.5 9.5 0 0 1 14.64 20.35ZM27.5 22A3.5 3.5 0 1 0 20.5 22A3.5 3.5 0 1 0 27.5 22Z" fill="${fill}" fill-rule="evenodd" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>`;
      break;
    case 'tornado':
      body =
        `<path d="M6 8C6 3.5 42 3.5 42 8C42 13 35 17 33 23C31 29 33 34 28.5 39.5C27.5 40.5 26 40 26 38.5C26.5 33 23 29 21.5 24C19.5 17 6 13 6 8Z" fill="${fill}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>` +
        path('M18 13.5C22 15.8 29 15.8 33 12.8M23.5 19C25.6 20.2 28.4 20.2 30.5 18.7', stroke, 1.8);
      break;
    case 'heat':
      body =
        circle(13, 13, 3.8, mono ? 'none' : '#EAC96F', `stroke="${sun}" stroke-width="2"`) +
        path(
          'M19 13H21M17.2 17.2L18.7 18.7M13 19V21M8.8 17.2L7.3 18.7M7 13H5M8.8 8.8L7.3 7.3M13 7V5M17.2 8.8L18.7 7.3',
          sun,
          1.8,
        ) +
        thermometer +
        path('M33 14V31', mono ? 'currentColor' : '#CE8265', 3.5) +
        circle(33, 32, 3.5, mono ? 'currentColor' : '#CE8265');
      break;
    case 'cold':
      body = flake(13, 13, 1.4) + thermometer + path('M33 22V31', rain, 3.5) + circle(33, 32, 3.5, rain);
      break;
    case 'fire':
      body =
        `<path d="M24 3C26 11 36 15 36 27A12 12 0 0 1 12 27C12 21 15 17 18 13C19 18 21 20 23 20C21 14 21 8 24 3Z" fill="${mono ? 'none' : '#E68A4E'}" stroke="${mono ? 'currentColor' : '#C25E35'}" stroke-width="2.2" stroke-linejoin="round"/>` +
        `<path d="M24 23C27 26 29 28 29 31A5 5 0 0 1 19 31C19 28 21 26 24 23Z" fill="${mono ? 'none' : '#F2C45E'}" stroke="${mono ? 'currentColor' : 'none'}" stroke-width="1.8"/>` +
        path('M8 41H40', stroke, 2.2);
      break;
    case 'drought':
      body =
        `<g transform="translate(-12 2) scale(.8)">${smallSun}</g>` +
        path('M5 29H43', stroke, 2.4) +
        path('M12 29L15 34L12 40M25 29L22 34L26 40M36 29L38 35L35 40', mono ? 'currentColor' : '#B28356', 2);
      break;
    case 'haze':
      body =
        circle(
          24,
          16,
          8,
          'none',
          `stroke="${mono ? 'currentColor' : '#B0A98A'}" stroke-width="2" stroke-dasharray="3 3"`,
        ) + path('M6 29H42M10 35H38M6 41H42', stroke, 2.2, 'stroke-dasharray="1 5"');
      break;
    case 'dust':
      body =
        path('M5 14H28C37 14 35 4 29 7M5 23H36C45 23 43 13 37 16', mono ? 'currentColor' : '#B28356', 2.6) +
        circle(10, 32, 1.8, mono ? 'currentColor' : '#C49A6C') +
        circle(20, 35, 1.8, mono ? 'currentColor' : '#C49A6C') +
        circle(30, 31, 1.8, mono ? 'currentColor' : '#C49A6C') +
        circle(38, 37, 1.8, mono ? 'currentColor' : '#C49A6C') +
        circle(15, 40, 1.8, mono ? 'currentColor' : '#C49A6C');
      break;
    case 'ice':
      body = flake(24, 10, 1.2) + path('M9 41L18 22M39 41L30 22', stroke, 2.4) + path('M24 26V29M24 34V38', rain, 2.4);
      break;
    case 'flood':
      body =
        path('M13 24V14L24 5L35 14V24', stroke, 2.2) +
        path(
          'M4 29C8 26 12 26 16 29C20 32 24 32 28 29C32 26 36 26 40 29M4 37C8 34 12 34 16 37C20 40 24 40 28 37C32 34 36 34 40 37',
          rain,
          2.4,
        );
      break;
    case 'geohazard':
      body =
        `<path d="M4 40L19 11L27 24L32 17L44 40Z" fill="${fill}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>` +
        path('M19 11L22 22L17 30L21 40', stroke, 1.8) +
        circle(35, 9, 2.4, mono ? 'none' : '#B28356', `stroke="${stroke}" stroke-width="1.6"`) +
        circle(40, 15, 1.8, mono ? 'none' : '#B28356', `stroke="${stroke}" stroke-width="1.6"`);
      break;
    case 'marine':
      body =
        path('M4 31C11 31 12 12 25 12C33 12 35 21 29 23C25 24 23 19 27 18', rain, 2.6) +
        path('M4 39C9 36 14 36 19 39C24 42 29 42 34 39C38 37 41 37 44 38', rain, 2.4);
      break;
    case 'avalanche':
      body =
        `<path d="M4 40L20 9L36 40Z" fill="${fill}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>` +
        path('M14 21L20 9L26 21L22 19L18 22Z', stroke, 1.8) +
        flake(37, 17, 0.75) +
        flake(42, 28, 0.6);
      break;
    case 'volcano':
      body =
        `<path d="M5 41L17 20H31L43 41Z" fill="${fill}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>` +
        path('M21 20L24 26L27 20', mono ? 'currentColor' : '#D9644A', 2.2) +
        path('M20 14C16 12 17 6 22 7C23 3 29 3 29 8C33 8 34 13 29 14', stroke, 2);
      break;
    case 'health':
      body =
        circle(24, 22, 17, 'none', `stroke="${stroke}" stroke-width="2"`) +
        `<path d="M20 11H28V18H35V26H28V33H20V26H13V18H20Z" fill="${mono ? 'none' : '#D9644A'}" stroke="${mono ? 'currentColor' : 'none'}" stroke-width="2" stroke-linejoin="round"/>`;
      break;
    case 'general':
      body =
        `<path d="M24 4L44 39H4Z" fill="${mono ? 'none' : '#F2D275'}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>` +
        path('M24 16V27', stroke, 3) +
        circle(24, 33, 1.8, stroke);
      break;
    default:
      body =
        circle(24, 22, 16, 'none', `stroke="${stroke}" stroke-width="2"`) +
        path('M19 17C19 10 31 10 30 17C30 22 24 22 24 27', stroke) +
        circle(24, 33, 1.4, stroke);
  }
  return `<svg viewBox="0 0 48 44" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${body}</svg>`;
}
