export const STREAM_DEBOUNCE_MS = 150;
export const RUN_SCRIPTS_DELAY_MS = 50;
export const POLL_INTERVAL_MS = 150;

export const IFRAME_MIN_HEIGHT = 50;
export const IFRAME_MAX_HEIGHT = 4000;

export const WIDGET_VIEWPORT_WIDTH = 900;
export const IFRAME_MAX_WIDTH = 2000;

export const RESIZE_INTERVAL_MS = 300;
export const RESIZE_TIMEOUT_MS = 15_000;

export const SEND_PROMPT_COOLDOWN_MS = 1500;

export const DEFAULT_WIDGET_PORT = 3200;
export const DEFAULT_WIDGET_HOSTNAME = '127.0.0.1';

export const STALE_STREAMING_WIDGET_TTL_MS = 24 * 60 * 60 * 1000;
export const STALE_DRAFT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export const WIDGET_THEMES = ['light', 'dark'] as const;
export type WidgetTheme = (typeof WIDGET_THEMES)[number];
export const DEFAULT_WIDGET_THEME: WidgetTheme = 'light';
export const WIDGET_THEME_STORAGE_KEY = 'nanoclaw-widget-theme';
export const WIDGET_THEME_LABELS: Record<WidgetTheme, string> = {
  light: '浅色',
  dark: '深色',
};
export const LEGACY_WIDGET_THEMES: Readonly<Record<string, WidgetTheme>> = {
  latte: 'light',
  frappe: 'dark',
  macchiato: 'dark',
  mocha: 'dark',
};

export function normalizeWidgetTheme(value: unknown): WidgetTheme | null {
  if (typeof value !== 'string') return null;
  if ((WIDGET_THEMES as readonly string[]).includes(value)) return value as WidgetTheme;
  return Object.hasOwn(LEGACY_WIDGET_THEMES, value) ? LEGACY_WIDGET_THEMES[value]! : null;
}

export function widgetThemeNames(theme: WidgetTheme): string[] {
  return [theme, ...Object.keys(LEGACY_WIDGET_THEMES).filter((name) => LEGACY_WIDGET_THEMES[name] === theme)];
}
