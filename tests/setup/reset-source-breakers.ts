import { beforeEach } from 'vitest';

import { resetSourceBreakers } from '../../src/shared/runtime-board/source-breaker.js';
import { resetSwrCache } from '../../src/shared/util/swr-cache.js';

beforeEach(() => {
  resetSourceBreakers();
  resetSwrCache();
});
