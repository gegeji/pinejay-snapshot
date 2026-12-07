import { describe, it, expect } from 'vitest';

import { formatResponse } from './format.js';
import type { ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';

describe('formatResponse', () => {
  describe('json mode', () => {
    it('pretty-prints the whole response frame regardless of ok/error', () => {
      const res: ResponseFrame = { id: '1', ok: true, data: { a: 1 } };
      expect(formatResponse(res, 'json')).toBe(JSON.stringify(res, null, 2) + '\n');
    });

    it('includes the error shape on failure', () => {
      const res: ResponseFrame = { id: '1', ok: false, error: { code: 'not-found', message: 'nope' } };
      expect(formatResponse(res, 'json')).toBe(JSON.stringify(res, null, 2) + '\n');
    });
  });

  describe('human mode — errors', () => {
    it('renders "error (code): message"', () => {
      const res: ResponseFrame = { id: '1', ok: false, error: { code: 'forbidden', message: 'no access' } };
      expect(formatResponse(res, 'human')).toBe('error (forbidden): no access\n');
    });
  });

  describe('human mode — success', () => {
    it('renders null/undefined data as an empty line', () => {
      expect(formatResponse({ id: '1', ok: true, data: null }, 'human')).toBe('\n');
      expect(formatResponse({ id: '1', ok: true, data: undefined }, 'human')).toBe('\n');
    });

    it('renders string data verbatim', () => {
      expect(formatResponse({ id: '1', ok: true, data: 'hello' }, 'human')).toBe('hello\n');
    });

    it('renders a non-array object as pretty JSON', () => {
      const data = { agent_group_id: 'g1', model: 'opus' };
      expect(formatResponse({ id: '1', ok: true, data }, 'human')).toBe(JSON.stringify(data, null, 2) + '\n');
    });

    it('renders an empty array as "(no rows)"', () => {
      expect(formatResponse({ id: '1', ok: true, data: [] }, 'human')).toBe('(no rows)\n');
    });

    it('renders an array of flat records as a padded table', () => {
      const data = [
        { id: 'g1', name: 'alpha' },
        { id: 'g2', name: 'beta-long-name' },
      ];
      const out = formatResponse({ id: '1', ok: true, data }, 'human');
      const lines = out.trimEnd().split('\n');

      expect(lines).toHaveLength(4);
      expect(lines[0]).toBe('id  name          ');
      expect(lines[1]).toBe('──  ──────────────');
      expect(lines[2]).toBe('g1  alpha         ');
      expect(lines[3]).toBe('g2  beta-long-name');
    });

    it('renders null/undefined cell values as blank rather than the literal string', () => {
      const data = [
        { id: 'g1', note: null },
        { id: 'g2', note: 'x' },
      ];
      const out = formatResponse({ id: '1', ok: true, data }, 'human');
      expect(out).not.toContain('null');
      expect(out).not.toContain('undefined');
    });

    it('falls back to JSON when any array element is not a flat record (nested object/array)', () => {
      const data = [{ id: 'g1', tags: ['a', 'b'] }];
      const out = formatResponse({ id: '1', ok: true, data }, 'human');
      expect(out).toBe(JSON.stringify(data, null, 2) + '\n');
    });

    it('falls back to JSON when the array is mixed (some rows flat, some not)', () => {
      const data = [{ id: 'g1' }, { id: 'g2', nested: { x: 1 } }];
      const out = formatResponse({ id: '1', ok: true, data }, 'human');
      expect(out).toBe(JSON.stringify(data, null, 2) + '\n');
    });
  });
});
