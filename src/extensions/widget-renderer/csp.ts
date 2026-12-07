const CDN_WHITELIST = [
  'https://cdnjs.cloudflare.com',
  'https://esm.sh',
  'https://cdn.jsdelivr.net',
  'https://unpkg.com',
];

export interface WidgetCspOptions {
  mapbox?: boolean;
}

export function buildCspMeta(options: WidgetCspOptions = {}): string {
  const mapbox = options.mapbox === true;
  const directives = [
    `default-src 'none'`,
    `script-src 'self' 'unsafe-inline' 'unsafe-eval'${mapbox ? " 'wasm-unsafe-eval' https://api.mapbox.com" : ''} ${CDN_WHITELIST.join(' ')}`,
    `style-src 'self' 'unsafe-inline'${mapbox ? ' https://api.mapbox.com' : ''}`,
    `img-src 'self' data:${mapbox ? ' blob:' : ''} https:`,
    `font-src 'self' data: https:`,
    mapbox
      ? `connect-src https://api.mapbox.com https://events.mapbox.com https://*.tiles.mapbox.com`
      : `connect-src 'none'`,
    ...(mapbox ? [`worker-src blob:`, `child-src blob:`] : []),
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join('; ');
  return `<meta http-equiv="Content-Security-Policy" content="${directives}">`;
}
