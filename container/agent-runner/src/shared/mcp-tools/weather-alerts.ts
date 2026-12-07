import { deriveHostUrl } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';
import { defineTool, err, ok } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sendFile, sendFileBatch } from './core.js';

const DEFAULT_HOST_WEATHER_URL = 'http://host.docker.internal:3001/weather-alerts';

function weatherBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_WEATHER_URL', DEFAULT_HOST_WEATHER_URL, (url) => {
    url.pathname = '/weather-alerts';
    url.search = '';
    url.hash = '';
  });
}

async function request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const bearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
  if (!bearer) throw new Error('Host weather settings bearer is unavailable');
  const response = await fetch(`${weatherBaseUrl().replace(/\/$/, '')}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok || body.ok !== true) {
    throw new Error(
      typeof body.error === 'string' ? body.error : `Host weather endpoint returned HTTP ${response.status}`,
    );
  }
  return body;
}

const listWeatherAreas = defineTool({
  name: 'list_weather_areas',
  description:
    'List the Host-owned weather monitor settings, registered locations, providers, and whether each location has official alerts or forecast-only coverage.',
  input: z.object({}),
  async handler() {
    try {
      const body = await request('/settings');
      return ok(JSON.stringify(body.settings, null, 2));
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
  },
});

const addWeatherArea = defineTool({
  name: 'add_weather_area',
  description:
    'Register one exact official administrative area for Host polling. Resolve its 9-digit China Weather station code before calling. Optional coordinates enable labelled nearby severe-warning coverage without periodic temperature pushes. The Host polls every 15 minutes.',
  input: z.object({
    area_name: z.string().describe('Exact official full name, e.g. 广东省广州市南沙区'),
    station_code: z.string().describe('9-digit China Weather station code, e.g. 101280112'),
    latitude: z.number().optional().describe('Representative district latitude for nearby-warning coverage'),
    longitude: z.number().optional().describe('Representative district longitude for nearby-warning coverage'),
    nearby_radius_km: z
      .number()
      .optional()
      .describe('Nearby severe-warning radius from 1 to 100 km; defaults to 35 when coordinates are present'),
  }),
  async handler(input) {
    try {
      const body = await request('/areas/add', {
        method: 'POST',
        body: JSON.stringify({
          areaName: input.area_name,
          stationCode: input.station_code,
          latitude: input.latitude,
          longitude: input.longitude,
          nearbyRadiusKm: input.nearby_radius_km,
        }),
      });
      return ok(JSON.stringify({ settings: body.settings }, null, 2));
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
  },
});

const addWeatherLocation = defineTool({
  name: 'add_weather_location',
  description:
    'Register an overseas weather location. Providers: nws (US coordinates); met-malaysia (official location id such as St003 plus Penang/Pulau Pinang match terms); jma (six-digit forecast-office id and optional forecast area code); kma-web (Korean area term plus coordinates); meteoalarm (European country feed slug plus coordinates, optional geocode/match terms); msc (Canada official polygon alerts, coordinates); mss (Singapore official heavy-rain warnings, coordinates); open-meteo (global coordinate forecast only, no official warnings). The Host validates upstream data before saving.',
  input: z.object({
    location_name: z.string().describe('Clear registered label, e.g. 美国马萨诸塞州波士顿 Waterfront/Seaport'),
    provider: z
      .enum(['nws', 'met-malaysia', 'jma', 'kma-web', 'meteoalarm', 'msc', 'mss', 'open-meteo'])
      .describe('Weather source provider'),
    source_location_id: z
      .string()
      .optional()
      .describe(
        'Provider canonical id: Malaysia location id, JMA office code, Korean area term, or MeteoAlarm country slug',
      ),
    latitude: z.number().describe('Representative latitude when the provider uses coordinates'),
    longitude: z.number().describe('Representative longitude when the provider uses coordinates'),
    match_terms: z
      .array(z.string())
      .optional()
      .describe('Official area-name terms used to narrow a national/country warning list'),
    forecast_area_code: z.string().optional().describe('Optional JMA forecast area code within the forecast office'),
    geocode: z.string().optional().describe('Optional MeteoAlarm EMMA_ID geocode'),
  }),
  async handler(input) {
    try {
      const body = await request('/areas/add', {
        method: 'POST',
        body: JSON.stringify({
          areaName: input.location_name,
          provider: input.provider,
          sourceLocationId: input.source_location_id,
          latitude: input.latitude,
          longitude: input.longitude,
          matchTerms: input.match_terms,
          forecastAreaCode: input.forecast_area_code,
          geocode: input.geocode,
        }),
      });
      return ok(JSON.stringify({ settings: body.settings }, null, 2));
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
  },
});

const removeWeatherArea = defineTool({
  name: 'remove_weather_area',
  description: 'Remove one exact registered area or overseas location from the Host-owned weather-warning monitor.',
  input: z.object({
    area_name: z.string().describe('Exact registered full administrative-area name'),
  }),
  async handler(input) {
    try {
      const body = await request('/areas/remove', {
        method: 'POST',
        body: JSON.stringify({ areaName: input.area_name }),
      });
      return ok(JSON.stringify(body.settings, null, 2));
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
  },
});

export const renderWeatherMapTool = defineTool({
  name: 'render_weather_map',
  description:
    'Render and send fixed weather maps for this group. Use exact registered names from list_weather_areas; omit area_names for all locations. mode current (default) shows current official warnings and temperature; mode daily shows the local day and night periods of the forecast provider, with forecast icons and temperature ranges in each chip; dailyPeriods in the result gives, for each location by areaName, the start and end time of each period drawn. No HTML authoring or widget review is needed. Do not add advice, inspection status, clearance explanations, or a duplicate text summary.',
  input: z.strictObject({
    area_names: z.array(z.string()).optional().describe('Exact registered location names, up to eight'),
    to: z.string().optional().describe('Existing named reply destination; normally omit'),
    mode: z
      .enum(['current', 'daily'])
      .optional()
      .describe('Current warnings/temperature or daily day/night period forecast'),
    locale: z
      .enum(['zh-CN', 'en', 'zh-HK', 'ja'])
      .optional()
      .describe('Image display language; defaults to zh-CN. Source location names and warning text are preserved.'),
  }),
  async handler(input) {
    try {
      const body = await request('/render-map', {
        method: 'POST',
        body: JSON.stringify({ areaNames: input.area_names, mode: input.mode, locale: input.locale }),
      });
      const images = body.images as Array<{
        areaName?: string;
        filename: string;
        pngBase64: string;
        cacheKey: string;
        daily?: unknown;
      }>;
      if (!Array.isArray(images) || images.length === 0) return err('Weather renderer returned no images');
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-map-'));
      try {
        const receipts = [];
        const files: Array<{ path: string; filename: string }> = [];
        for (const image of images) {
          if (!/^weather-[a-f0-9]{12}\.png$/.test(image.filename) || typeof image.pngBase64 !== 'string')
            throw new Error('Invalid weather image response');
          const target = path.join(directory, image.filename);
          fs.writeFileSync(target, Buffer.from(image.pngBase64, 'base64'));
          if (!files.some((file) => file.filename === image.filename))
            files.push({ path: target, filename: image.filename });
          receipts.push(image.cacheKey);
        }
        const sent =
          files.length === 1
            ? await sendFile.handler({ ...files[0], to: input.to })
            : await sendFileBatch({ files, to: input.to });
        if (sent.isError) return sent;
        const dailyPeriods = images.flatMap((image) =>
          image.daily && typeof image.daily === 'object' ? [{ areaName: image.areaName ?? null, ...image.daily }] : [],
        );
        return ok(
          JSON.stringify({
            sent: images.length,
            images: receipts,
            ...(dailyPeriods.length ? { dailyPeriods } : {}),
            message: 'Weather images sent. Do not append commentary or explanations.',
          }),
        );
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
  },
});

registerModuleTools('weather-alerts', 'weather-alerts', [
  listWeatherAreas,
  addWeatherArea,
  addWeatherLocation,
  removeWeatherArea,
  renderWeatherMapTool,
]);
