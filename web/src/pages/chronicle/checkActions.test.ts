import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '../../lib/apiFetch';
import { postCheckAction } from './checkActions';

vi.mock('../../lib/apiFetch', () => ({ apiFetch: vi.fn() }));
afterEach(() => vi.resetAllMocks());
describe('check action retry contract', () => {
  it.each(['same-operation', 'new-operation'] as const)('preserves the Host retry classification %s', async (retry) => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: 'queue unavailable', retry }), { status: 500 }),
    );
    await expect(
      postCheckAction('deep', { entityId: 3, question: '核查时间线' }, 'operation-123'),
    ).rejects.toMatchObject({
      status: 500,
      message: 'queue unavailable',
      retry,
    });
  });
  it('does not infer a safe new identity from a generic server error', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ error: 'gateway unavailable' }), { status: 502 }),
    );
    await expect(
      postCheckAction('deep', { entityId: 3, question: '核查时间线' }, 'operation-123'),
    ).rejects.toMatchObject({
      status: 502,
      retry: undefined,
    });
  });
});
