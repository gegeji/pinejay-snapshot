import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Droplet } from 'lucide-react';

import type { MarkerModel } from './weatherModel';
import { WeatherIcon } from './WeatherIcon';

const STYLES = { light: 'mapbox://styles/mapbox/light-v11', dark: 'mapbox://styles/mapbox/dark-v11' } as const;
const FIT_PADDING = 56;
const DRAG_MARGIN = 1;
/** How long the map takes to move to a newly selected place; Mapbox skips it under reduced motion. */
const FOCUS_MS = 700;
const EXTRA_ZOOM = 3;
const SPACING = 6;

export interface MapSizes {
  name: number;
  temp: number;
  icon: number;
  badge: number;
  radius: number;
  padX: number;
  padY: number;
  chance: number;
}

export const WIDE_SIZES: MapSizes = {
  name: 15,
  temp: 28,
  icon: 26,
  badge: 20,
  radius: 14,
  padX: 10,
  padY: 8,
  chance: 12,
};
export const NARROW_SIZES: MapSizes = {
  name: 13,
  temp: 22,
  icon: 20,
  badge: 16,
  radius: 10,
  padX: 8,
  padY: 6,
  chance: 11,
};
export const WIDE_TOWN_SIZES: MapSizes = {
  name: 12,
  temp: 13,
  icon: 16,
  badge: 16,
  radius: 9,
  padX: 8,
  padY: 3,
  chance: 11,
};
export const NARROW_TOWN_SIZES: MapSizes = {
  name: 11,
  temp: 12,
  icon: 14,
  badge: 14,
  radius: 8,
  padX: 6,
  padY: 2,
  chance: 10,
};

function temperatureText(value: number | null): string {
  return value === null ? '–' : `${Math.round(value)}°`;
}

export function MarkerChip({
  marker,
  sizes,
  selected,
  onSelect,
}: {
  marker: MarkerModel;
  sizes: MapSizes;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const style: CSSProperties = {
    fontFamily: 'var(--font-sans)',
    fontSynthesis: 'none',
    lineHeight: 1.15,
    color: 'var(--text)',
    background: 'var(--map-marker)',
    borderRadius: sizes.radius,
    padding: `${sizes.padY}px ${sizes.padX}px`,
    borderStyle: 'solid',
    borderWidth: marker.focus ? 1.5 : 1,
    borderColor: marker.focus ? 'var(--map-marker-edge-focus)' : 'var(--map-marker-edge)',
    boxShadow: 'var(--shadow-e1)',
    outline: selected ? '2px solid var(--color-accent)' : undefined,
    outlineOffset: 1,
  };
  const badges =
    marker.badges.length > 0 ? (
      <span className="flex gap-[3px]">
        {marker.badges.map((badge) => (
          <span
            key={badge.key}
            title={badge.title}
            aria-label={badge.title}
            className="inline-flex items-center justify-center"
            style={{
              width: sizes.badge,
              height: sizes.badge,
              borderRadius: Math.round(sizes.badge * 0.38),
              ...badge.style,
            }}
          >
            <WeatherIcon kind={badge.kind} mono size={Math.round(sizes.badge * 0.8)} />
          </span>
        ))}
      </span>
    ) : null;
  if (!marker.focus)
    return (
      <div data-marker={marker.id} style={style} className="flex select-none items-center gap-[5px] whitespace-nowrap">
        <span style={{ fontSize: sizes.name }}>{marker.name}</span>
        {badges}
        <WeatherIcon kind={marker.kind} size={sizes.icon} />
        <span className="font-semibold tabular-nums" style={{ fontSize: sizes.temp }}>
          {temperatureText(marker.temperatureC)}
        </span>
      </div>
    );
  return (
    <div
      data-marker={marker.id}
      data-focus=""
      onClick={() => onSelect(marker.id)}
      style={style}
      className="flex min-w-[64px] cursor-pointer select-none flex-col gap-[2px]"
    >
      <div className="flex items-center gap-[6px]">
        <span className="whitespace-nowrap font-semibold" style={{ fontSize: sizes.name }}>
          {marker.name}
        </span>
        {badges}
      </div>
      <div className="flex items-center gap-[5px]">
        <WeatherIcon kind={marker.kind} size={sizes.icon} />
        <span className="font-semibold tabular-nums" style={{ fontSize: sizes.temp }}>
          {temperatureText(marker.temperatureC)}
        </span>
      </div>
      {marker.riskLabel ? (
        <span className="whitespace-nowrap font-semibold" style={{ fontSize: Math.max(11, sizes.name - 3) }}>
          {marker.riskLabel}
        </span>
      ) : null}
      {marker.chance !== null ? (
        <span
          data-marker-chance
          className="flex items-center gap-[4px] font-semibold tabular-nums"
          style={{ fontSize: sizes.chance }}
        >
          <Droplet size={sizes.chance} aria-hidden className="shrink-0 text-chart-1" strokeWidth={2.2} />
          {`${Math.round(marker.chance)}%`}
        </span>
      ) : null}
    </div>
  );
}

function expandBounds(bounds: mapboxgl.LngLatBounds, share: number): mapboxgl.LngLatBoundsLike {
  const west = bounds.getWest();
  const east = bounds.getEast();
  const south = bounds.getSouth();
  const north = bounds.getNorth();
  const dx = (east - west) * share;
  const dy = (north - south) * share;
  return [
    [west - dx, Math.max(-85, south - dy)],
    [east + dx, Math.min(85, north + dy)],
  ];
}

export function hideSymbolLayers(map: mapboxgl.Map): void {
  for (const layer of map.getStyle()?.layers ?? [])
    if (layer.type === 'symbol' && map.getLayoutProperty(layer.id, 'visibility') !== 'none')
      map.setLayoutProperty(layer.id, 'visibility', 'none');
}

export interface MapPalette {
  land: string;
  water: string;
  waterway: string;
  green: string;
  road: string;
  roadCase: string;
  admin: string;
  hillshade: string;
  hillshadeHighlight: string;
}

export function readMapPalette(element: Element): MapPalette {
  const style = getComputedStyle(element);
  const token = (name: string) => style.getPropertyValue(`--map-${name}`).trim();
  return {
    land: token('land'),
    water: token('water'),
    waterway: token('waterway'),
    green: token('green'),
    road: token('road'),
    roadCase: token('road-case'),
    admin: token('admin'),
    hillshade: token('hillshade'),
    hillshadeHighlight: token('hillshade-highlight'),
  };
}

const GREEN_CLASSES = ['park', 'wood', 'national_park', 'pitch', 'cemetery'];
const TERRAIN_SOURCE = 'pinejay-terrain';
const HILLSHADE_LAYER = 'pinejay-hillshade';

export function tintLightBasemap(map: mapboxgl.Map, palette: MapPalette): void {
  const paint = (id: string, property: string, value: unknown) => {
    if (value !== '') map.setPaintProperty(id, property as never, value as never);
  };
  const layers = map.getStyle()?.layers ?? [];
  for (const layer of layers) {
    const { id, type } = layer;
    if (type === 'background') paint(id, 'background-color', palette.land);
    else if (id.startsWith('land-structure') && type === 'fill') paint(id, 'fill-color', palette.land);
    else if (id.startsWith('land-structure') && type === 'line') paint(id, 'line-color', palette.land);
    else if ((id === 'water' || id === 'water-shadow') && type === 'fill') paint(id, 'fill-color', palette.water);
    else if (id === 'waterway' && type === 'line') paint(id, 'line-color', palette.waterway);
    else if ((id === 'landuse' || id === 'national-park') && type === 'fill' && palette.green !== '') {
      paint(id, 'fill-color', palette.green);
      paint(id, 'fill-opacity', ['match', ['get', 'class'], GREEN_CLASSES, 0.75, 0]);
    } else if (/^(road|bridge|tunnel)-/.test(id) && type === 'line')
      paint(id, 'line-color', id.includes('case') ? palette.roadCase : palette.road);
    else if (id.startsWith('admin') && type === 'line') paint(id, 'line-color', palette.admin);
  }
  if (palette.hillshade === '' || layers.some((layer) => layer.id === HILLSHADE_LAYER)) return;
  if (!map.getSource(TERRAIN_SOURCE))
    map.addSource(TERRAIN_SOURCE, {
      type: 'raster-dem',
      url: 'mapbox://mapbox.mapbox-terrain-dem-v1',
      tileSize: 512,
      maxzoom: 14,
    });
  map.addLayer(
    {
      id: HILLSHADE_LAYER,
      type: 'hillshade',
      source: TERRAIN_SOURCE,
      paint: {
        'hillshade-shadow-color': palette.hillshade,
        'hillshade-accent-color': palette.hillshade,
        'hillshade-highlight-color': palette.hillshadeHighlight || palette.land,
        'hillshade-exaggeration': 0.2,
        'hillshade-illumination-anchor': 'viewport',
      },
    },
    layers.some((layer) => layer.id === 'water') ? 'water' : undefined,
  );
}

export interface MapOverlay {
  right: number;
  bottom: number;
}

function controlOffsetCss(overlay: MapOverlay): string {
  return `
[data-weather-map] .mapboxgl-ctrl-bottom-left { bottom: ${overlay.bottom}px; }
[data-weather-map] .mapboxgl-ctrl-bottom-right { bottom: ${overlay.bottom}px; right: ${overlay.right}px; }`;
}

export default function WeatherMap({
  token,
  theme,
  bounds,
  focusBounds,
  overlay,
  markers,
  selectedId,
  onSelect,
  narrow,
  zoomInLabel,
  zoomOutLabel,
}: {
  token: string;
  theme: 'light' | 'dark';
  bounds: [number, number, number, number];
  focusBounds: [number, number, number, number];
  overlay: MapOverlay;
  markers: readonly MarkerModel[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  narrow: boolean;
  zoomInLabel: string;
  zoomOutLabel: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const markerObjects = useRef(new Map<string, { marker: mapboxgl.Marker; element: HTMLDivElement }>());
  const themeRef = useRef(theme);
  const [ready, setReady] = useState(false);
  const [elements, setElements] = useState<ReadonlyMap<string, HTMLDivElement>>(new Map());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const sizesFor = (focus: boolean) =>
    narrow ? (focus ? NARROW_SIZES : NARROW_TOWN_SIZES) : focus ? WIDE_SIZES : WIDE_TOWN_SIZES;
  const boundsKey = bounds.join(',');
  const focusKey = `${focusBounds.join(',')}|${overlay.right},${overlay.bottom}`;
  const padding = {
    top: FIT_PADDING,
    left: FIT_PADDING,
    right: FIT_PADDING + overlay.right,
    bottom: FIT_PADDING + overlay.bottom,
  };
  const framing = useRef({ focusBounds, padding, key: focusKey, shownKey: focusKey });
  framing.current = { ...framing.current, focusBounds, padding, key: focusKey };

  useEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    const map = new mapboxgl.Map({
      container: element,
      accessToken: token,
      style: STYLES[themeRef.current],
      bounds,
      fitBoundsOptions: { padding, animate: false },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      renderWorldCopies: false,
      attributionControl: false,
      locale: { 'NavigationControl.ZoomIn': zoomInLabel, 'NavigationControl.ZoomOut': zoomOutLabel },
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(
      new mapboxgl.NavigationControl({ showCompass: false, showZoom: true, visualizePitch: false }),
      'top-left',
    );
    const hideLabels = () => hideSymbolLayers(map);
    map.on('style.load', hideLabels);
    map.on('styledata', hideLabels);
    map.on('style.load', () => {
      if (themeRef.current === 'light') tintLightBasemap(map, readMapPalette(element));
    });
    map.once('load', () => {
      const fitted = map.getBounds();
      if (fitted) map.setMaxBounds(expandBounds(fitted, DRAG_MARGIN));
      const groupZoom = map.getZoom();
      map.setMinZoom(groupZoom);
      const { focusBounds: focus, padding: inset } = framing.current;
      const focusZoom = map.cameraForBounds(focus, { padding: inset })?.zoom ?? groupZoom;
      map.setMaxZoom(Math.max(groupZoom, focusZoom) + EXTRA_ZOOM);
      map.fitBounds(focus, { padding: inset, animate: false });
      framing.current.shownKey = framing.current.key;
      setReady(true);
    });
    const resize = new ResizeObserver(() => map.resize());
    resize.observe(element);
    mapRef.current = map;
    return () => {
      resize.disconnect();
      for (const { marker } of markerObjects.current.values()) marker.remove();
      markerObjects.current.clear();
      setElements(new Map());
      setReady(false);
      map.remove();
      mapRef.current = null;
    };
  }, [token, boundsKey]);

  useEffect(() => {
    themeRef.current = theme;
    const map = mapRef.current;
    if (map && ready) map.setStyle(STYLES[theme], { diff: false } as Parameters<mapboxgl.Map['setStyle']>[1]);
  }, [theme, ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || framing.current.shownKey === focusKey) return;
    framing.current.shownKey = focusKey;
    map.fitBounds(framing.current.focusBounds, { padding: framing.current.padding, duration: FOCUS_MS });
  }, [focusKey, ready]);

  const placeKey = markers.map((m) => `${m.id}@${m.latitude},${m.longitude}`).join('|');
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const objects = markerObjects.current;
    const wanted = new Map(markers.map((m) => [m.id, m]));
    for (const [id, { marker }] of objects)
      if (!wanted.has(id)) {
        marker.remove();
        objects.delete(id);
      }
    for (const m of markers) {
      if (objects.has(m.id)) continue;
      const element = document.createElement('div');
      const marker = new mapboxgl.Marker({ element, anchor: 'center' }).setLngLat([m.longitude, m.latitude]).addTo(map);
      objects.set(m.id, { marker, element });
    }
    setElements(new Map([...objects].map(([id, { element }]) => [id, element])));
  }, [placeKey, ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return undefined;
    const layout = () => {
      const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
      const next = new Set<string>();
      const ordered = [...markers].sort((a, b) => Number(b.focus) - Number(a.focus));
      for (const m of ordered) {
        const entry = markerObjects.current.get(m.id);
        if (!entry) continue;
        const rect = entry.element.firstElementChild?.getBoundingClientRect();
        const w = rect && rect.width > 0 ? rect.width : narrow ? 70 : 118;
        const h = rect && rect.height > 0 ? rect.height : narrow ? 42 : 70;
        const point = map.project([m.longitude, m.latitude]);
        const box = { x: point.x - w / 2, y: point.y - h / 2, w, h };
        const clear = placed.every(
          (other) =>
            box.x >= other.x + other.w + SPACING ||
            other.x >= box.x + box.w + SPACING ||
            box.y >= other.y + other.h + SPACING ||
            other.y >= box.y + box.h + SPACING,
        );
        if (m.focus || clear) {
          placed.push(box);
        } else next.add(m.id);
      }
      setHidden((prior) => (prior.size === next.size && [...next].every((id) => prior.has(id)) ? prior : next));
    };
    layout();
    map.on('moveend', layout);
    map.on('resize', layout);
    return () => {
      map.off('moveend', layout);
      map.off('resize', layout);
    };
  }, [markers, ready, narrow, elements]);

  const byId = useMemo(() => new Map(markers.map((m) => [m.id, m])), [markers]);
  return (
    <div className="relative h-full w-full overflow-hidden bg-inset">
      <style>{controlOffsetCss(overlay)}</style>
      {/* Inline: the map stylesheet sets `.mapboxgl-map { position: relative }`, which would otherwise collapse an absolutely sized container to no height. */}
      <div
        ref={container}
        data-weather-map
        style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' }}
      />
      {[...elements].map(([id, element]) => {
        const marker = byId.get(id);
        if (!marker) return null;
        element.style.visibility = hidden.has(id) ? 'hidden' : 'visible';
        element.style.zIndex = marker.focus ? '2' : '1';
        return createPortal(
          <MarkerChip
            marker={marker}
            sizes={sizesFor(marker.focus)}
            selected={id === selectedId}
            onSelect={onSelect}
          />,
          element,
          id,
        );
      })}
    </div>
  );
}
