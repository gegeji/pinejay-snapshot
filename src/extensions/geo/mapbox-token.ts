export function resolveMapboxPublicToken(read: (key: string) => string | undefined): string | undefined {
  const token = read('MAPBOX_PUBLIC_TOKEN') || read('MAPBOX_API_KEY');
  return token?.startsWith('pk.') ? token : undefined;
}

export function hasRejectedMapboxToken(read: (key: string) => string | undefined): boolean {
  const configured = read('MAPBOX_PUBLIC_TOKEN') || read('MAPBOX_API_KEY');
  return !!configured && !resolveMapboxPublicToken(read);
}
