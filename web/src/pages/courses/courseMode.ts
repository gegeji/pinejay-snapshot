import type { CourseCurrentPosition } from '../../hooks/useCourses';

export type CourseMode = 'map' | 'class';

const STORAGE_KEY = 'pinejay.course-page-mode';

export function defaultCourseMode(state: CourseCurrentPosition['state']): CourseMode {
  return state === 'active' ? 'class' : 'map';
}

export function readStoredCourseMode(storage: Pick<Storage, 'getItem'> | null = browserStorage()): CourseMode | null {
  try {
    const value = storage?.getItem(STORAGE_KEY);
    return value === 'map' || value === 'class' ? value : null;
  } catch {
    return null;
  }
}

export function storeCourseMode(mode: CourseMode, storage: Pick<Storage, 'setItem'> | null = browserStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {}
}

export function initialCourseMode(state: CourseCurrentPosition['state'], stored: CourseMode | null): CourseMode {
  return stored ?? defaultCourseMode(state);
}

function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}
