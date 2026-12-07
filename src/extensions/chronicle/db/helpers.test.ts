import { describe, it, expect } from 'vitest';

import {
  assertBooleanFlagValue,
  deriveEventSourceType,
  parseSourceFlagsCsv,
  parseStringArray,
  requireJsonText,
  type SourceFlags,
} from './helpers.js';

describe('parseStringArray', () => {
  it('parses a JSON string array', () => {
    expect(parseStringArray('["a","b","c"]')).toEqual(['a', 'b', 'c']);
  });

  it('coerces numeric elements to strings (clarification_requests.related_entity_ids holds numbers)', () => {
    expect(parseStringArray('[84,104]')).toEqual(['84', '104']);
  });

  it('drops null/undefined elements rather than turning them into the literal "null"', () => {
    expect(parseStringArray('["a",null,"b"]')).toEqual(['a', 'b']);
  });

  it('returns [] for empty / whitespace / non-string / non-array / malformed JSON', () => {
    expect(parseStringArray('')).toEqual([]);
    expect(parseStringArray('   ')).toEqual([]);
    expect(parseStringArray(null)).toEqual([]);
    expect(parseStringArray(undefined)).toEqual([]);
    expect(parseStringArray(42)).toEqual([]);
    expect(parseStringArray('{"a":1}')).toEqual([]);
    expect(parseStringArray('not json')).toEqual([]);
  });
});

describe('requireJsonText', () => {
  it('passes empty / null / undefined / the literal "null" through as null', () => {
    for (const empty of ['', null, undefined, 'null']) {
      expect(requireJsonText('created_request_ids', empty, 'array')).toBeNull();
    }
  });

  it('returns the raw text verbatim for valid JSON (columns store TEXT, not re-serialized JSON)', () => {
    expect(requireJsonText('created_request_ids', '[1, 2]', 'array')).toBe('[1, 2]');
    expect(requireJsonText('material_ref', '{"entities":[100]}')).toBe('{"entities":[100]}');
  });

  it('rejects the argv-shift shapes that corrupted auditor_runs #1363', () => {
    expect(() => requireJsonText('created_request_ids', '--reasoning', 'array')).toThrow(/must be valid JSON/);
    expect(() => requireJsonText('material_ref', '事件关系原文复核➟租约过期未写入')).toThrow(/must be valid JSON/);
    expect(() => requireJsonText('created_request_ids', '--reasoning', 'array')).toThrow(/created_request_ids slot/);
  });

  it("rejects valid JSON of the wrong type when the column's contract is an array", () => {
    expect(() => requireJsonText('created_request_ids', '{"a":1}', 'array')).toThrow(/must be a JSON array/);
    expect(() => requireJsonText('created_request_ids', '42', 'array')).toThrow(/must be a JSON array/);
    expect(() => requireJsonText('created_request_ids', '"[1]"', 'array')).toThrow(/must be a JSON array/);
    expect(requireJsonText('material_ref', '{"a":1}')).toBe('{"a":1}');
  });

  it('carries the "must be" wording dispatch.classifyError maps to CHRONICLE_INVALID_INPUT', () => {
    expect(() => requireJsonText('queries', 'not json', 'array')).toThrow(/must be/);
  });
});

describe('parseSourceFlagsCsv', () => {
  it('defaults to isSelf=true on empty/undefined/null (byte-parity with the old ?? "self" default)', () => {
    for (const empty of [undefined, null, '']) {
      expect(parseSourceFlagsCsv(empty)).toEqual({
        isSelf: true,
        isHearsay: false,
        isArchival: false,
        isAiGenerated: false,
      });
    }
  });

  it('parses a single legacy-compatible value', () => {
    expect(parseSourceFlagsCsv('hearsay')).toEqual({
      isSelf: false,
      isHearsay: true,
      isArchival: false,
      isAiGenerated: false,
    });
  });

  it('parses a comma-separated multi-flag list, including whitespace around commas', () => {
    expect(parseSourceFlagsCsv('self, hearsay')).toEqual({
      isSelf: true,
      isHearsay: true,
      isArchival: false,
      isAiGenerated: false,
    });
  });

  it('tolerates duplicate tokens', () => {
    expect(parseSourceFlagsCsv('self,self')).toEqual({
      isSelf: true,
      isHearsay: false,
      isArchival: false,
      isAiGenerated: false,
    });
  });

  it('rejects a topic word or any token outside the 4 flag names', () => {
    for (const bad of ['food', 'phd', 'social', 'conversation', 'self,food']) {
      expect(() => parseSourceFlagsCsv(bad)).toThrow(/must be/);
    }
  });

  it('rejects an empty token from a stray comma', () => {
    expect(() => parseSourceFlagsCsv('self,,hearsay')).toThrow(/must be/);
    expect(() => parseSourceFlagsCsv('self,')).toThrow(/must be/);
  });
});

describe('assertBooleanFlagValue', () => {
  it('accepts 0/1/true/false case-insensitively and normalizes to 0/1', () => {
    expect(assertBooleanFlagValue('is_hearsay', '1')).toBe('1');
    expect(assertBooleanFlagValue('is_hearsay', 'true')).toBe('1');
    expect(assertBooleanFlagValue('is_hearsay', 'TRUE')).toBe('1');
    expect(assertBooleanFlagValue('is_hearsay', '0')).toBe('0');
    expect(assertBooleanFlagValue('is_hearsay', 'false')).toBe('0');
    expect(assertBooleanFlagValue('is_hearsay', 'FALSE')).toBe('0');
  });

  it('rejects a topic word (incident-class regression)', () => {
    for (const bad of ['food', 'phd', 'social', '']) {
      expect(() => assertBooleanFlagValue('is_hearsay', bad)).toThrow(/must be/);
    }
  });
});

describe('deriveEventSourceType', () => {
  const flags = (over: Partial<SourceFlags> = {}): SourceFlags => ({
    isSelf: false,
    isHearsay: false,
    isArchival: false,
    isAiGenerated: false,
    ...over,
  });

  it('all-false falls back to self', () => {
    expect(deriveEventSourceType(flags())).toBe('self');
  });

  it('single-flag cases map 1:1', () => {
    expect(deriveEventSourceType(flags({ isSelf: true }))).toBe('self');
    expect(deriveEventSourceType(flags({ isHearsay: true }))).toBe('hearsay');
    expect(deriveEventSourceType(flags({ isArchival: true }))).toBe('archival');
    expect(deriveEventSourceType(flags({ isAiGenerated: true }))).toBe('ai_generated');
  });

  it('priority order is ai_generated > hearsay > archival > self, exhaustively over every combination', () => {
    for (let mask = 0; mask < 16; mask++) {
      const f = flags({
        isSelf: !!(mask & 1),
        isHearsay: !!(mask & 2),
        isArchival: !!(mask & 4),
        isAiGenerated: !!(mask & 8),
      });
      const expected = f.isAiGenerated ? 'ai_generated' : f.isHearsay ? 'hearsay' : f.isArchival ? 'archival' : 'self';
      expect(deriveEventSourceType(f)).toBe(expected);
    }
  });
});
