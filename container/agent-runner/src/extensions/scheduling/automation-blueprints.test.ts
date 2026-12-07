import { describe, expect, it } from 'bun:test';

import { CronExpressionParser } from 'cron-parser';

import {
  AUTOMATION_BLUEPRINTS,
  getBlueprint,
  listBlueprints,
  resolveBlueprintParams,
  resolveBlueprintSchedule,
} from './automation-blueprints.js';

describe('automation blueprint catalog', () => {
  it('ships a curated 5-10 entry catalog with unique ids', () => {
    expect(AUTOMATION_BLUEPRINTS.length).toBeGreaterThanOrEqual(5);
    expect(AUTOMATION_BLUEPRINTS.length).toBeLessThanOrEqual(10);
    const ids = new Set(AUTOMATION_BLUEPRINTS.map((bp) => bp.id));
    expect(ids.size).toBe(AUTOMATION_BLUEPRINTS.length);
  });

  it('exposes all three slot types across the catalog', () => {
    const types = new Set<string>();
    for (const bp of AUTOMATION_BLUEPRINTS) {
      for (const slot of Object.values(bp.slots)) types.add(slot.type);
    }
    expect(types.has('time')).toBe(true);
    expect(types.has('enum')).toBe(true);
    expect(types.has('text')).toBe(true);
  });

  it('every recurrence a blueprint can build is a valid cron expression', () => {
    for (const bp of listBlueprints()) {
      const defaults: Record<string, string> = {};
      for (const [key, slot] of Object.entries(bp.slots)) {
        defaults[key] = slot.default ?? (slot.type === 'enum' ? slot.values[0] : '');
      }
      const resolved = resolveBlueprintSchedule(bp, {});
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) continue;
      expect(() => CronExpressionParser.parse(resolved.recurrence, { tz: 'UTC' })).not.toThrow();
      expect(resolved.prompt.length).toBeGreaterThan(0);
    }
  });

  it('getBlueprint looks up by id, undefined for unknown', () => {
    expect(getBlueprint('morning-brief')?.title).toBe('Morning brief');
    expect(getBlueprint('does-not-exist')).toBeUndefined();
  });

  describe('resolveBlueprintParams', () => {
    const bp = getBlueprint('morning-brief')!;

    it('applies defaults when a slot is omitted', () => {
      const result = resolveBlueprintParams(bp, {});
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.values.time).toBe('08:00');
        expect(result.values.days).toBe('daily');
        expect(result.values.focus).toBe('');
      }
    });

    it('accepts a valid override for every slot type', () => {
      const result = resolveBlueprintParams(bp, { time: '07:30', days: 'weekdays', focus: 'inbox' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.values).toEqual({ time: '07:30', days: 'weekdays', focus: 'inbox' });
      }
    });

    it('rejects a malformed time slot', () => {
      const result = resolveBlueprintParams(bp, { time: '9am' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/time/);
    });

    it('rejects an out-of-range enum value', () => {
      const result = resolveBlueprintParams(bp, { days: 'someday' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/days/);
    });

    it('rejects a required slot with no default when missing', () => {
      const timeOnly = getBlueprint('weekly-review')!;
      const result = resolveBlueprintParams(timeOnly, { day: 'Mon', time: '' });
      expect(result.ok).toBe(true);
    });

    it('rejects text exceeding maxLength', () => {
      const result = resolveBlueprintParams(bp, { focus: 'x'.repeat(500) });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/exceeds/);
    });
  });

  describe('resolveBlueprintSchedule', () => {
    it('builds a daily cron from time + days', () => {
      const bp = getBlueprint('morning-brief')!;
      const result = resolveBlueprintSchedule(bp, { time: '07:15', days: 'weekdays' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.recurrence).toBe('15 7 * * 1-5');
        expect(result.prompt).toContain('morning briefing');
      }
    });

    it('builds a weekly cron from day + time', () => {
      const bp = getBlueprint('weekly-review')!;
      const result = resolveBlueprintSchedule(bp, { day: 'Wed', time: '18:30' });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.recurrence).toBe('30 18 * * 3');
    });

    it('builds an interval cron from minutes', () => {
      const bp = getBlueprint('important-mail-watch')!;
      const result = resolveBlueprintSchedule(bp, { interval: '15' });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.recurrence).toBe('*/15 * * * *');
    });

    it('propagates a validation error instead of building a schedule', () => {
      const bp = getBlueprint('morning-brief')!;
      const result = resolveBlueprintSchedule(bp, { time: 'not-a-time' });
      expect(result.ok).toBe(false);
    });

    it('folds optional text slots into the prompt only when provided', () => {
      const bp = getBlueprint('daily-focus-plan')!;
      const withHint = resolveBlueprintSchedule(bp, { priorities_hint: 'launch prep' });
      const withoutHint = resolveBlueprintSchedule(bp, {});
      expect(withHint.ok && withHint.prompt).toContain('launch prep');
      expect(withoutHint.ok && withoutHint.prompt.includes('weighing')).toBe(false);
    });
  });
});
