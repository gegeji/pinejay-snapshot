import type { Migration } from '../../../shared/db/migrations/index.js';
import { migration121CreateHermesReviewItemsAndDropSoulDestination } from './121-hermes-review-items.js';
import { migration125CreateHermesReviewTrail } from './125-hermes-review-trail.js';

export const centralMigrations: readonly Migration[] = Object.freeze([
  migration121CreateHermesReviewItemsAndDropSoulDestination,
  migration125CreateHermesReviewTrail,
]);
