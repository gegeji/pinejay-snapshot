import { describe, expect, it, vi } from 'vitest';

const eligible = vi.hoisted(() => ({ value: true }));
vi.mock('../preview/preview-eligibility.js', () => ({ sessionGetsPreview: () => eligible.value }));

import { withPreviewEnv } from './spawn-config.js';

const session = { messaging_group_id: 'mg', thread_id: null };

describe('withPreviewEnv', () => {
  it('sets NANOCLAW_PREVIEW_STATE only for a session whose chat can show a preview', () => {
    eligible.value = true;
    expect(withPreviewEnv({ env: { A: '1' } }, session).env).toEqual({ A: '1', NANOCLAW_PREVIEW_STATE: '1' });
    expect(withPreviewEnv({}, session).env).toEqual({ NANOCLAW_PREVIEW_STATE: '1' });
    eligible.value = false;
    const untouched = { env: { A: '1' } };
    expect(withPreviewEnv(untouched, session)).toBe(untouched);
  });
});
