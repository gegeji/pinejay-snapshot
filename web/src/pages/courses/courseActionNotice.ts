import { message as productMessage } from '../../../../src/shared/i18n/messages';
import type { CourseActionResult } from '../../hooks/useCourseLive';

export function actionNotice(result: CourseActionResult) {
  switch (result.status) {
    case 'accepted':
      return null;
    case 'duplicate':
    case 'stale':
      if (result.selectedLabel) {
        return result.selectedVia === 'web'
          ? productMessage('courses.live.alreadyChosenWeb', { label: result.selectedLabel })
          : productMessage('courses.live.alreadyChosenTelegram', { label: result.selectedLabel });
      }
      return productMessage('courses.live.actionStale', {});
    case 'unknown':
      return productMessage('courses.live.actionUnknown', {});
    default:
      return result.error === 'course_read_only'
        ? productMessage('courses.live.actionReadOnly', {})
        : productMessage('courses.live.actionFailed', {});
  }
}
