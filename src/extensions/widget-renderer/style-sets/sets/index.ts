import type { StyleSet } from '../types.js';
import { artworkStyleSet } from './artwork.js';
import { blueprintStyleSet } from './blueprint.js';
import { economistStyleSet } from './economist.js';
import { ftStyleSet } from './ft.js';
import { isotypeStyleSet } from './isotype.js';
import { journalStyleSet } from './journal.js';
import { nikkeiStyleSet } from './nikkei.js';
import { swissStyleSet } from './swiss.js';
import { thepaperStyleSet } from './thepaper.js';
import { twreporterStyleSet } from './twreporter.js';

export const WIDGET_STYLE_SETS: readonly StyleSet[] = [
  economistStyleSet,
  nikkeiStyleSet,
  swissStyleSet,
  journalStyleSet,
  blueprintStyleSet,
  ftStyleSet,
  isotypeStyleSet,
  artworkStyleSet,
  twreporterStyleSet,
  thepaperStyleSet,
];
