import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { migration031CreateWidgets } from './031-widgets.js';
import { migration065CreateWidgetVisualReviews } from './065-widget-visual-reviews.js';
import { migration069AddWidgetStyleReviewVerdicts } from './069-widget-style-review-verdicts.js';

describe('migration069AddWidgetStyleReviewVerdicts widget style review verdicts', () => {
  test('adds explicit kind and anti-Alma evidence columns', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration065CreateWidgetVisualReviews.up(db);
    migration069AddWidgetStyleReviewVerdicts.up(db);

    const columns = db.prepare('PRAGMA table_info(widget_visual_reviews)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'observed_kind',
        'kind_matches_declared',
        'kind_justification',
        'style_status',
        'alma_like_composition',
        'style_justification',
      ]),
    );
    db.close();
  });
});
