import type { Migration } from '../../../shared/db/migrations/index.js';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';
import { migration056AddWidgetSoftDelete } from './056-widget-soft-delete.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';
import { migration065CreateWidgetVisualReviews } from './065-widget-visual-reviews.js';
import { migration066CreateWidgetRouteVerifications } from './066-widget-route-verifications.js';
import { migration067AddWidgetMapReviewViews } from './067-widget-map-review-views.js';
import { migration069AddWidgetStyleReviewVerdicts } from './069-widget-style-review-verdicts.js';
import { migration109MoveWidgetPngCacheToFiles } from './109-widget-png-file-cache.js';
import { migration110AddWidgetPublicationsAndStatus } from './110-widget-publications.js';
import { migration111AddWidgetOriginAndDeleteOrphanHostWidgets } from './111-widget-origin.js';
import { migration112CreateWidgetPromptRequests } from './112-widget-prompt-requests.js';
import { migration113AddWidgetArtifactKind } from './113-widget-artifact-kind.js';
import { migration114AddWidgetHtmlUpdatedAt } from './114-widget-html-updated-at.js';
import { migration120AddWidgetVisualDirections } from './120-widget-visual-directions.js';
import { migration126AddWidgetCopyReviewVerdicts } from './126-widget-copy-review-verdicts.js';
import { migration127CreateWidgetReviewTrail } from './127-widget-review-trail.js';
import { migration128CreateWidgetDirectionDraws } from './128-widget-direction-draws.js';
import { migration135AddWidgetReviewModels } from './135-widget-review-models.js';
import { migration136ReplaceWidgetDirectionsWithStyleSets } from './136-widget-style-sets.js';
import { migration142AddWidgetReplacementLinks } from './142-widget-replacements.js';

export const centralMigrations: readonly Migration[] = Object.freeze([
  migration031CreateWidgets,
  migration034AddWidgetPngCache,
  migration056AddWidgetSoftDelete,
  migration064AddWidgetMarkerVerifications,
  migration065CreateWidgetVisualReviews,
  migration066CreateWidgetRouteVerifications,
  migration067AddWidgetMapReviewViews,
  migration069AddWidgetStyleReviewVerdicts,
  migration109MoveWidgetPngCacheToFiles,
  migration110AddWidgetPublicationsAndStatus,
  migration111AddWidgetOriginAndDeleteOrphanHostWidgets,
  migration112CreateWidgetPromptRequests,
  migration113AddWidgetArtifactKind,
  migration114AddWidgetHtmlUpdatedAt,
  migration120AddWidgetVisualDirections,
  migration126AddWidgetCopyReviewVerdicts,
  migration127CreateWidgetReviewTrail,
  migration128CreateWidgetDirectionDraws,
  migration135AddWidgetReviewModels,
  migration136ReplaceWidgetDirectionsWithStyleSets,
  migration142AddWidgetReplacementLinks,
]);
