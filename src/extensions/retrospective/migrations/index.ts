import type { Migration } from '../../../shared/db/migrations/index.js';
import { migration117CreateReviewSuggestions } from './117-review-suggestions.js';
import { migration118AddReviewRunReport } from './118-review-run-report.js';
import { migration119DropRetiredReviewSwitches } from './119-drop-retired-review-switches.js';

export const centralMigrations: readonly Migration[] = Object.freeze([
  migration117CreateReviewSuggestions,
  migration118AddReviewRunReport,
  migration119DropRetiredReviewSwitches,
]);
