import { describe, expect, test } from 'vitest';
import { hasRejectedMapboxToken, resolveMapboxPublicToken } from './mapbox-token.js';

const reader = (values: Record<string, string>) => (key: string) => values[key];

describe('resolveMapboxPublicToken', () => {
  test('prefers the canonical public token and accepts the compatibility key', () => {
    expect(resolveMapboxPublicToken(reader({ MAPBOX_PUBLIC_TOKEN: 'pk.public', MAPBOX_API_KEY: 'pk.file' }))).toBe(
      'pk.public',
    );
    expect(resolveMapboxPublicToken(reader({ MAPBOX_API_KEY: 'pk.compat' }))).toBe('pk.compat');
  });

  test('never exposes secret or malformed tokens to browser HTML', () => {
    expect(resolveMapboxPublicToken(reader({ MAPBOX_API_KEY: 'sk.secret' }))).toBeUndefined();
    expect(resolveMapboxPublicToken(reader({ MAPBOX_PUBLIC_TOKEN: 'not-a-token' }))).toBeUndefined();
  });

  test('reports a configured token that was rejected', () => {
    expect(hasRejectedMapboxToken(reader({ MAPBOX_API_KEY: 'sk.secret' }))).toBe(true);
    expect(hasRejectedMapboxToken(reader({ MAPBOX_PUBLIC_TOKEN: 'pk.public' }))).toBe(false);
    expect(hasRejectedMapboxToken(reader({}))).toBe(false);
  });
});
