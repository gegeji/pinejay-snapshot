import { describe, expect, it } from 'vitest';

import { canonicalJson, canonicalJsonIgnoringUndefined } from './canonical-json.js';

describe('canonical JSON', () => {
  it('is insensitive to key insertion order', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ outer: { z: 1, a: 2 } })).toBe(canonicalJson({ outer: { a: 2, z: 1 } }));
  });

  it('keeps array order, which is semantic', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it('the two undefined policies disagree — which is why they are separate functions', () => {
    const value = { kept: 1, missing: undefined };
    expect(canonicalJson(value)).toBe('{"kept":1,"missing":null}');
    expect(canonicalJsonIgnoringUndefined(value)).toBe('{"kept":1}');
    expect(canonicalJson(value)).not.toBe(canonicalJsonIgnoringUndefined(value));
  });

  it('ignoring-undefined matches what JSON storage does to the same object', () => {
    const live = { caseId: 'c1', note: undefined, tags: ['a'] };
    const roundTripped = JSON.parse(JSON.stringify(live)) as unknown;
    expect(canonicalJsonIgnoringUndefined(live)).toBe(canonicalJsonIgnoringUndefined(roundTripped));
    expect(canonicalJson(live)).not.toBe(canonicalJson(roundTripped));
  });

  it('emits valid JSON text for undefined, null and nested empties', () => {
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson([undefined])).toBe('[null]');
    expect(canonicalJson({})).toBe('{}');
    expect(() => JSON.parse(canonicalJson({ a: [undefined, { b: null }] }))).not.toThrow();
  });

  it('serializes the shapes the two call sites actually pass', () => {
    expect(canonicalJson({ routes: [], places: [{ name: 'x', lat: 1 }] })).toBe(
      '{"places":[{"lat":1,"name":"x"}],"routes":[]}',
    );
    expect(canonicalJsonIgnoringUndefined({ case_id: 'c', revision: { of_case_id: 'p' } })).toBe(
      '{"case_id":"c","revision":{"of_case_id":"p"}}',
    );
  });
});
