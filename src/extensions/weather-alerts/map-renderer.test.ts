import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { selectWeatherMapCandidates, weatherMapHtml } from './map-renderer.js';
import type { WeatherMapSnapshot } from './map-types.js';
import * as visuals from './assets/visuals.mjs';
describe('fixed weather renderer', () => {
  it('renders an attention badge outlined on every marker, which all have a white ground', () => {
    const html = fs.readFileSync(new URL('./assets/map.html', import.meta.url), 'utf8');
    const anchor = "badge.className = 'warning';";
    const start = html.indexOf(anchor) + anchor.length;
    const end = html.indexOf('badge.title =', start);
    expect(start).toBeGreaterThan(anchor.length);
    expect(end).toBeGreaterThan(start);
    const renderStyle = (focus: boolean, level: string) => {
      const badge = { style: {} as Record<string, string> };
      runInNewContext(html.slice(start, end), {
        ...visuals,
        badge,
        p: { focus },
        severity: visuals.warningSeverity({ provider: 'china-weather', type: '台风', level }),
      });
      return badge.style;
    };
    for (const focus of [true, false])
      expect(renderStyle(focus, '蓝色')).toMatchObject({
        background: 'transparent',
        color: '#777C87',
        border: '1px solid #777C87',
      });
    expect(renderStyle(true, '黄色').background).toBe('#F4D35E');
  });
  it('bounds ordinary coordinate-weather requests while retaining every warning and the focus', () => {
    const places = Array.from({ length: 120 }, (_, i) => ({
      id: String(i),
      name: `Town ${i}`,
      fullName: `Town ${i}`,
      latitude: 49 + i / 1000,
      longitude: -123,
      source: 'fixture',
      focus: i === 0,
    }));
    const selected = selectWeatherMapCandidates(places, new Set(['47', '89']));
    expect(selected).toHaveLength(60);
    expect(selected.map((p) => p.id)).toEqual(expect.arrayContaining(['0', '47', '89']));
    expect(selectWeatherMapCandidates(places, new Set(places.map((p) => p.id)))).toHaveLength(120);
  });
  it('escapes source text before inserting it into executable HTML', () => {
    const input = { focus: { name: '</script><script>bad()</script>$&' }, places: [] } as unknown as WeatherMapSnapshot;
    const html = weatherMapHtml(
      'const s=WEATHER_SNAPSHOT;const t=WEATHER_MAPBOX_TOKEN;/* WEATHER_VISUALS */',
      'export const x=1;',
      input,
      'pk.public',
    );
    expect(html).not.toContain('</script>');
    expect(html).toContain('\\u003c/script>');
    expect(html).toContain('$&');
    expect(html).toContain('const x=1');
  });
  it('keeps template-slot names inside source facts as literal content', () => {
    const input = {
      focus: { name: 'WEATHER_BADGES WEATHER_COPY WEATHER_MAPBOX_TOKEN' },
      places: [],
      alerts: [],
    } as unknown as WeatherMapSnapshot;
    const html = weatherMapHtml(
      'const c=WEATHER_COPY; const s=WEATHER_SNAPSHOT; const b=WEATHER_BADGES; const t=WEATHER_MAPBOX_TOKEN;',
      '',
      input,
      'pk.fixture',
      'en',
    );
    expect(html).toContain('Around WEATHER_BADGES WEATHER_COPY WEATHER_MAPBOX_TOKEN');
    const values = runInNewContext(html + '[c,s,b,t]');
    expect(values[1].focus.name).toBe(input.focus.name);
    expect(values[3]).toBe('pk.fixture');
  });
  it('ships the approved first-row badge and fail-closed render checks', () => {
    const html = fs.readFileSync(new URL('./assets/map.html', import.meta.url), 'utf8');
    expect(html).toContain('top.append(warnings)');
    expect(html).not.toContain('conditions.append(warnings)');
    expect(html).toContain('coveredAnchors');
    expect(html).toContain('widgetRenderError');
  });
});
