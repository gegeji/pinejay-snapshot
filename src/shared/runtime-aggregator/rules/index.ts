import type { AggregatorRule } from '../rule.js';
import { silentStreakRule } from './silent-streak.js';
import { errorStreakRule } from './error-streak.js';

export const allRules: AggregatorRule[] = [silentStreakRule, errorStreakRule];
