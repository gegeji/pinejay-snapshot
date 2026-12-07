import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, test } from 'vitest';
import { weatherMapHtml } from './map-renderer.js';
import type { WeatherMapSnapshot } from './map-types.js';
import { weatherMapLocales } from '../../shared/i18n/weather-map-copy.js';

const mapboxStub = `window.mapboxgl = { AttributionControl: class {}, Map: class {
 constructor(options) { this.options = options; this.zoom = options.zoom; this.listeners = {}; setTimeout(() => this.listeners.load?.(), 10); }
 on(name, fn) { this.listeners[name] = fn; } once(name, fn) { if (name === 'idle') setTimeout(fn, 10); }
 project([x,y]) { return {x: 450 + (x-this.options.center[0])*1400, y:560-(y-this.options.center[1])*1400}; }
 getZoom() {return this.zoom;} setZoom(z) {this.zoom=z;} getStyle() {return {layers:[]};}
 addControl() {} setLayoutProperty() {} setPaintProperty() {}
}};`;
test.runIf(process.env.RUN_WEATHER_MAP_BROWSER_TESTS === '1')(
  'renders current and daily PNG in four languages with a controlled basemap',
  async () => {
    const artifactRoot = process.env.WEATHER_MAP_ARTIFACT_ROOT ?? '/tmp/pinejay-weather-map-four-png';
    await fs.mkdir(artifactRoot, { recursive: true });
    const template = await fs.readFile(new URL('./assets/map.html', import.meta.url), 'utf8');
    const visuals = await fs.readFile(new URL('./assets/visuals.mjs', import.meta.url), 'utf8');
    const browser = await chromium.launch({ headless: true });
    const reports = [];
    try {
      for (const mode of ['current', 'daily'] as const)
        for (const locale of weatherMapLocales) {
          const focus = {
            id: 'fixture-town',
            name: 'Fixture Town',
            fullName: 'Fixture Town',
            focus: true,
            latitude: 12,
            longitude: 34,
            source: 'https://example.test/geography',
          };
          const alert = {
            identifier: 'fixture-warning',
            file: 'fixture-warning',
            type: '雷雨',
            level: '黄色',
            areaName: 'Fixture Town',
            headline: 'SOURCE HEADLINE',
            content: 'SOURCE CONTENT',
            sourceUrl: 'https://example.test/warning',
          };
          const periods = [
            {
              key: 'day',
              label: '日间',
              startAt: '2026-10-15T08:00:00Z',
              endAt: '2026-10-15T20:00:00Z',
              lowC: 21,
              highC: 28,
              conditionCode: '302',
              conditionText: 'SOURCE CONDITION',
              hours: 12,
            },
            {
              key: 'night',
              label: '夜间',
              startAt: '2026-10-15T20:00:00Z',
              endAt: '2026-10-16T08:00:00Z',
              lowC: 18,
              highC: 21,
              conditionCode: '99999',
              conditionText: 'UNKNOWN SOURCE',
              hours: 12,
            },
          ];
          const snapshot = {
            schemaVersion: 1,
            templateVersion: 'fixture',
            mode,
            provider: 'china-weather',
            alertCapability: 'official',
            focus,
            radiusKm: 35,
            observedAt: '2026-10-15T08:00:00Z',
            timeZone: 'UTC',
            forecastDate: '2026-10-15',
            alerts: [alert, { ...alert, identifier: 'west-warning', file: 'west-warning', areaName: 'Fixture West' }],
            unresolved: [],
            places: [
              {
                ...focus,
                alerts: [alert],
                weatherAlerts: [{ ...alert, partial: true }],
                weather: { temperatureC: 25, code: 2, isDay: true, time: '2026-10-15T08:00:00Z' },
                periods,
              },
              {
                ...focus,
                id: 'fixture-east',
                name: 'Fixture East',
                focus: false,
                latitude: 12.2,
                longitude: 34.2,
                alerts: [],
                weather: { temperatureC: 24, code: 0, isDay: true, time: '2026-10-15T08:00:00Z' },
                periods,
              },
              {
                ...focus,
                id: 'fixture-west',
                name: 'Fixture West',
                focus: false,
                latitude: 11.8,
                longitude: 33.8,
                alerts: [{ ...alert, identifier: 'west-warning', file: 'west-warning', areaName: 'Fixture West' }],
                weather: { temperatureC: 23, code: 61, isDay: true, time: '2026-10-15T08:00:00Z' },
                periods,
              },
            ],
          } as unknown as WeatherMapSnapshot;
          const page = await browser.newPage({ viewport: { width: 900, height: 1120 }, deviceScaleFactor: 1 });
          await page.route('**/*', (route) =>
            route.fulfill({
              status: 200,
              contentType: route.request().url().endsWith('.js') ? 'application/javascript' : 'text/css',
              body: route.request().url().endsWith('mapbox-gl.js') ? mapboxStub : '',
            }),
          );
          await page.setContent(weatherMapHtml(template, visuals, snapshot, 'pk.synthetic', locale));
          await page.waitForFunction(
            "document.documentElement.dataset.widgetReady === 'true' || !!document.documentElement.dataset.widgetRenderError",
          );
          const report = await page.evaluate<{
            text: string;
            lang: string;
            error?: string;
            checks: { allPlaced: boolean; overlaps: unknown[] };
          }>(
            '({text:document.body.innerText,lang:document.documentElement.lang,error:document.documentElement.dataset.widgetRenderError,checks:window.weatherChecks})',
          );
          expect(report.error).toBeUndefined();
          expect(report.lang).toBe(locale);
          expect(report.checks.allPlaced).toBe(true);
          expect(report.checks.overlaps).toEqual([]);
          expect(report.text).toContain('Fixture Town');
          if (mode === 'daily') {
            expect(report.text).toContain('UNKNOWN SOURCE');
            expect(report.text).not.toContain('SOURCE CONDITION');
          }
          if (locale === 'en') expect(report.text).not.toMatch(/日间|夜间|周边|部分地区|和风天气/);
          await page.screenshot({ path: path.join(artifactRoot, `${mode}-${locale}.png`), fullPage: true });
          reports.push({ mode, locale, ...report });
          await page.close();
        }
    } finally {
      await browser.close();
    }
    await fs.writeFile(path.join(artifactRoot, 'render-report.json'), JSON.stringify(reports, null, 2));
  },
  30_000,
);
