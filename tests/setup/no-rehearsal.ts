import { beforeEach } from 'vitest';

import { _testOnly_setRehearsalRoots } from '../../src/shared/runtime/rehearsal-mode.js';

beforeEach(() => {
  _testOnly_setRehearsalRoots(null);
});
