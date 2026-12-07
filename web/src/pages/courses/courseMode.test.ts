import { describe, expect, it } from 'vitest';

import { defaultCourseMode, initialCourseMode, readStoredCourseMode, storeCourseMode } from './courseMode';

function memory() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('course page mode', () => {
  it('opens a course in progress as a conversation and the others as a map', () => {
    expect(defaultCourseMode('active')).toBe('class');
    expect(defaultCourseMode('planning')).toBe('map');
    expect(defaultCourseMode('awaiting_start_confirmation')).toBe('map');
    expect(defaultCourseMode('unknown')).toBe('map');
  });

  it('prefers the browser last choice over the course state', () => {
    expect(initialCourseMode('active', 'map')).toBe('map');
    expect(initialCourseMode('planning', 'class')).toBe('class');
    expect(initialCourseMode('active', null)).toBe('class');
  });

  it('remembers the mode and ignores a damaged value', () => {
    const storage = memory();
    expect(readStoredCourseMode(storage)).toBeNull();
    storeCourseMode('map', storage);
    expect(readStoredCourseMode(storage)).toBe('map');
    storage.setItem('pinejay.course-page-mode', 'sideways');
    expect(readStoredCourseMode(storage)).toBeNull();
  });
});
