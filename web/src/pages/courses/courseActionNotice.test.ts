import { describe, expect, it } from 'vitest';

import type { CourseActionResult } from '../../hooks/useCourseLive';
import { actionNotice } from './courseActionNotice';

const result = (patch: Partial<CourseActionResult>): CourseActionResult => ({
  httpStatus: 200,
  status: 'accepted',
  selectedLabel: null,
  selectedVia: null,
  error: null,
  ...patch,
});

describe('actionNotice', () => {
  it('says nothing for a selection that went through', () => {
    expect(actionNotice(result({ selectedLabel: '懂了，下一讲' }))).toBeNull();
  });

  it('names the other entry and the choice when it was made first', () => {
    expect(actionNotice(result({ status: 'duplicate', selectedLabel: '继续下一讲', selectedVia: 'telegram' }))).toEqual(
      {
        key: 'courses.live.alreadyChosenTelegram',
        params: { label: '继续下一讲' },
      },
    );
    expect(actionNotice(result({ status: 'duplicate', selectedLabel: '举个例子', selectedVia: 'web' }))).toEqual({
      key: 'courses.live.alreadyChosenWeb',
      params: { label: '举个例子' },
    });
  });

  it('shows the same line for a stale token whose card was already answered', () => {
    expect(
      actionNotice(result({ httpStatus: 409, status: 'stale', selectedLabel: '练一下', selectedVia: 'telegram' }))?.key,
    ).toBe('courses.live.alreadyChosenTelegram');
    expect(actionNotice(result({ httpStatus: 409, status: 'stale' }))?.key).toBe('courses.live.actionStale');
  });

  it('explains an unknown token and a read-only course', () => {
    expect(actionNotice(result({ httpStatus: 404, status: 'unknown' }))?.key).toBe('courses.live.actionUnknown');
    expect(actionNotice(result({ httpStatus: 403, status: 'error', error: 'course_read_only' }))?.key).toBe(
      'courses.live.actionReadOnly',
    );
    expect(actionNotice(result({ httpStatus: 0, status: 'error', error: 'network' }))?.key).toBe(
      'courses.live.actionFailed',
    );
  });
});
