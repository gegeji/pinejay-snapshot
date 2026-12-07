import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, Array<() => void>>(),
  layers: [] as Array<{ id: string; type: string }>,
  visibility: new Map<string, string>(),
  resize: vi.fn(),
  setStyle: vi.fn(),
  fitBounds: vi.fn(),
  setPaintProperty: vi.fn(),
}));

vi.mock('mapbox-gl/dist/mapbox-gl.css', () => ({}));
vi.mock('mapbox-gl', () => {
  class FakeMap {
    touchZoomRotate = { disableRotation: () => {} };
    keyboard = { disableRotation: () => {} };
    addControl() {}
    on(event: string, handler: () => void) {
      fake.handlers.set(event, [...(fake.handlers.get(event) ?? []), handler]);
    }
    off() {}
    once(event: string, handler: () => void) {
      this.on(event, handler);
    }
    getBounds() {
      return { getWest: () => 0, getEast: () => 1, getSouth: () => 0, getNorth: () => 1 };
    }
    setMaxBounds() {}
    setMinZoom() {}
    setMaxZoom() {}
    cameraForBounds() {
      return { zoom: 10 };
    }
    fitBounds = fake.fitBounds;
    getZoom() {
      return 8;
    }
    project() {
      return { x: 0, y: 0 };
    }
    getStyle() {
      return { layers: fake.layers };
    }
    getLayoutProperty(id: string) {
      return fake.visibility.get(id);
    }
    setLayoutProperty(id: string, _name: string, value: string) {
      fake.visibility.set(id, value);
    }
    setStyle = fake.setStyle;
    setPaintProperty = fake.setPaintProperty;
    resize = fake.resize;
    remove() {}
  }
  class NavigationControl {}
  class Marker {}
  return { default: { Map: FakeMap, NavigationControl, Marker } };
});

import WeatherMap, {
  MarkerChip,
  NARROW_SIZES,
  NARROW_TOWN_SIZES,
  WIDE_SIZES,
  WIDE_TOWN_SIZES,
  tintLightBasemap,
  type MapPalette,
} from './WeatherMap';
import type { MarkerModel } from './weatherModel';

let observed: (() => void) | null = null;
class FakeObserver {
  constructor(callback: () => void) {
    observed = callback;
  }
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeObserver);
  fake.layers = [
    { id: 'land', type: 'background' },
    { id: 'road-label', type: 'symbol' },
    { id: 'settlement-label', type: 'symbol' },
    { id: 'water', type: 'fill' },
  ];
});

afterEach(() => {
  fake.handlers.clear();
  fake.visibility.clear();
  fake.resize.mockClear();
  fake.setStyle.mockClear();
  fake.fitBounds.mockClear();
  fake.setPaintProperty.mockClear();
  observed = null;
  vi.unstubAllGlobals();
});

function map(
  theme: 'light' | 'dark' = 'light',
  narrow = false,
  focusBounds: [number, number, number, number] = [1, 1, 2, 2],
  overlay = { right: 444, bottom: 300 },
) {
  return (
    <WeatherMap
      token="pk.test"
      theme={theme}
      bounds={[113.9, 22.4, 114.1, 22.6]}
      focusBounds={focusBounds}
      overlay={overlay}
      markers={[]}
      selectedId={null}
      onSelect={() => {}}
      narrow={narrow}
      zoomInLabel="in"
      zoomOutLabel="out"
    />
  );
}

const fire = (event: string) => fake.handlers.get(event)?.forEach((handler) => handler());

const PALETTE: MapPalette = {
  land: '#faf9fb',
  water: '#d5e1ee',
  waterway: '#c2d3e6',
  green: '#e3eadb',
  road: '#ffffff',
  roadCase: '#e8e5ee',
  admin: '#c9c3d4',
  hillshade: '#606a5c',
  hillshadeHighlight: '#ffffff',
};

function styleMap(layers: Array<{ id: string; type: string }>) {
  const paint = new Map<string, unknown>();
  const added: Array<{ layer: { id: string; type: string; source?: string }; before?: string }> = [];
  const sources = new Map<string, unknown>();
  const target = {
    getStyle: () => ({ layers: [...layers, ...added.map((entry) => entry.layer)] }),
    setPaintProperty: (id: string, name: string, value: unknown) => paint.set(`${id} ${name}`, value),
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, source: unknown) => sources.set(id, source),
    addLayer: (layer: { id: string; type: string; source?: string }, before?: string) => added.push({ layer, before }),
  };
  return { target: target as never, paint, added, sources };
}

describe('tintLightBasemap', () => {
  const layers = [
    { id: 'land', type: 'background' },
    { id: 'national-park', type: 'fill' },
    { id: 'landuse', type: 'fill' },
    { id: 'waterway', type: 'line' },
    { id: 'water', type: 'fill' },
    { id: 'road-simple', type: 'line' },
    { id: 'bridge-case-simple', type: 'line' },
    { id: 'admin-0-boundary', type: 'line' },
    { id: 'building', type: 'fill' },
  ];

  it('recolours land, water, roads and borders and greens only the growing land uses', () => {
    const { target, paint } = styleMap(layers);
    tintLightBasemap(target, PALETTE);
    expect(paint.get('land background-color')).toBe('#faf9fb');
    expect(paint.get('water fill-color')).toBe('#d5e1ee');
    expect(paint.get('waterway line-color')).toBe('#c2d3e6');
    expect(paint.get('road-simple line-color')).toBe('#ffffff');
    expect(paint.get('bridge-case-simple line-color')).toBe('#e8e5ee');
    expect(paint.get('admin-0-boundary line-color')).toBe('#c9c3d4');
    for (const id of ['landuse', 'national-park']) {
      expect(paint.get(`${id} fill-color`)).toBe('#e3eadb');
      expect(paint.get(`${id} fill-opacity`)).toEqual([
        'match',
        ['get', 'class'],
        ['park', 'wood', 'national_park', 'pitch', 'cemetery'],
        0.75,
        0,
      ]);
    }
    expect([...paint.keys()].some((key) => key.startsWith('building'))).toBe(false);
  });

  it('adds one hillshade from the terrain tiles under the water, however often the style loads', () => {
    const { target, added, sources } = styleMap(layers);
    tintLightBasemap(target, PALETTE);
    tintLightBasemap(target, PALETTE);
    expect(added).toHaveLength(1);
    expect(added[0]!.before).toBe('water');
    expect(added[0]!.layer).toMatchObject({
      type: 'hillshade',
      paint: {
        'hillshade-shadow-color': '#606a5c',
        'hillshade-highlight-color': '#ffffff',
        'hillshade-exaggeration': 0.2,
        'hillshade-illumination-anchor': 'viewport',
      },
    });
    expect([...sources.values()]).toEqual([
      { type: 'raster-dem', url: 'mapbox://mapbox.mapbox-terrain-dem-v1', tileSize: 512, maxzoom: 14 },
    ]);
  });
});

describe('WeatherMap', () => {
  it('tints the light style from the page tokens and leaves the dark style as Mapbox draws it', () => {
    document.documentElement.style.setProperty('--map-land', '#faf9fb');
    try {
      const light = render(map('light'));
      fire('style.load');
      expect(fake.setPaintProperty).toHaveBeenCalledWith('land', 'background-color', '#faf9fb');
      light.unmount();
      fake.handlers.clear();
      fake.setPaintProperty.mockClear();
      render(map('dark'));
      fire('style.load');
      expect(fake.setPaintProperty).not.toHaveBeenCalled();
    } finally {
      document.documentElement.style.removeProperty('--map-land');
    }
  });

  it('fills its parent with inline sizing that the map stylesheet cannot override', () => {
    const { container } = render(map());
    const element = container.querySelector('[data-weather-map]') as HTMLElement;
    expect(element.style.position).toBe('absolute');
    expect(element.style.width).toBe('100%');
    expect(element.style.height).toBe('100%');
    expect(element.parentElement?.className).toMatch(/\bh-full\b/);
  });

  it('resizes the map when its container changes size', () => {
    render(map('dark', true));
    observed?.();
    expect(fake.resize).toHaveBeenCalledTimes(1);
  });

  it('hides every text layer when the style loads and leaves the others alone', () => {
    render(map());
    fire('style.load');
    expect([...fake.visibility]).toEqual([
      ['road-label', 'none'],
      ['settlement-label', 'none'],
    ]);
  });

  it('hides the text layers again after the style is replaced', () => {
    render(map());
    fire('style.load');
    fake.visibility.clear();
    fake.layers = [...fake.layers, { id: 'poi-label', type: 'symbol' }];
    fire('styledata');
    expect(fake.visibility.get('road-label')).toBe('none');
    expect(fake.visibility.get('poi-label')).toBe('none');
  });

  it('switches style by theme without a diff, so the new style loads whole', () => {
    const { rerender } = render(map('light'));
    act(() => fire('load'));
    rerender(map('dark'));
    expect(fake.setStyle).toHaveBeenLastCalledWith('mapbox://styles/mapbox/dark-v11', { diff: false });
  });

  it('keeps the logo clear of the panels and shows no attribution bar', () => {
    const { container } = render(map());
    expect(container.querySelector('style')?.textContent).toMatch(
      /mapboxgl-ctrl-bottom-right \{ bottom: 300px; right: 444px; \}/,
    );
  });

  it('starts on the selected place, without moving there, in the part the panels leave free', () => {
    render(map());
    fake.fitBounds.mockClear();
    act(() => fire('load'));
    expect(fake.fitBounds).toHaveBeenCalledTimes(1);
    expect(fake.fitBounds).toHaveBeenCalledWith([1, 1, 2, 2], {
      padding: { top: 56, left: 56, right: 500, bottom: 356 },
      animate: false,
    });
  });

  it('frames the place again when the panels no longer cover the map', () => {
    const { rerender } = render(map());
    act(() => fire('load'));
    fake.fitBounds.mockClear();
    rerender(map('light', true, [1, 1, 2, 2], { right: 0, bottom: 0 }));
    expect(fake.fitBounds).toHaveBeenCalledWith(
      [1, 1, 2, 2],
      expect.objectContaining({ padding: { top: 56, left: 56, right: 56, bottom: 56 } }),
    );
  });

  it('moves to a newly selected place and stays put otherwise', () => {
    const { rerender } = render(map());
    act(() => fire('load'));
    fake.fitBounds.mockClear();
    rerender(map());
    expect(fake.fitBounds).not.toHaveBeenCalled();
    rerender(map('light', false, [3, 3, 4, 4]));
    expect(fake.fitBounds).toHaveBeenCalledWith([3, 3, 4, 4], expect.objectContaining({ duration: 700 }));
  });
});

const marker = (focus: boolean, over: Partial<MarkerModel> = {}): MarkerModel => ({
  id: 'p',
  name: '东涌镇',
  latitude: 1,
  longitude: 2,
  focus,
  temperatureC: 30.4,
  chance: 43,
  kind: 'clear-day',
  riskLabel: null,
  badges: [],
  ...over,
});

describe('MarkerChip', () => {
  const chip = (m: MarkerModel, sizes = m.focus ? WIDE_SIZES : WIDE_TOWN_SIZES) =>
    render(<MarkerChip marker={m} sizes={sizes} selected={false} onSelect={() => {}} />).container
      .firstElementChild as HTMLElement;

  it('sets the panel font itself, because the map stylesheet sets its own on everything inside it', () => {
    expect(chip(marker(true)).style.fontFamily).toBe('var(--font-sans)');
    expect(chip(marker(false)).style.fontFamily).toBe('var(--font-sans)');
  });

  it('gives every marker the same ground and follows the theme through tokens, not fixed colors', () => {
    const focus = chip(marker(true));
    const town = chip(marker(false));
    expect(focus.style.background).toBe('var(--map-marker)');
    expect(town.style.background).toBe('var(--map-marker)');
    expect(focus.style.borderColor).toBe('var(--map-marker-edge-focus)');
    expect(town.style.borderColor).toBe('var(--map-marker-edge)');
    expect(focus.style.borderWidth).toBe('1.5px');
    expect(focus.style.color).toBe('var(--text)');
  });

  it('draws the registered place larger than a town, in both sizes of screen', () => {
    expect(WIDE_SIZES.temp).toBeGreaterThan(WIDE_TOWN_SIZES.temp);
    expect(WIDE_SIZES.name).toBeGreaterThan(WIDE_TOWN_SIZES.name);
    expect(NARROW_SIZES.name).toBeGreaterThan(NARROW_TOWN_SIZES.name);
  });

  it('shows the chance of rain on a registered place and not on a town', () => {
    expect(chip(marker(true)).querySelector('[data-marker-chance]')?.textContent).toBe('43%');
    expect(chip(marker(false)).querySelector('[data-marker-chance]')).toBeNull();
  });
});
