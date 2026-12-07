import type { Migration } from './index.js';

export const migration033NoOp: Migration = {
  version: 33,
  name: 'codex-cpa-outlet',
  up: () => {},
};
