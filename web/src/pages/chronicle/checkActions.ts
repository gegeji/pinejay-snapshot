import { apiFetch } from '../../lib/apiFetch';

export class CheckActionError extends Error {
  constructor(
    public status: number,
    message: string,
    public retry?: 'same-operation' | 'new-operation',
  ) {
    super(message);
  }
}
export async function postCheckAction(
  path: string,
  body: Record<string, unknown>,
  opId: string,
): Promise<Record<string, unknown> & { runId?: number }> {
  const res = await apiFetch(`/api/chronicle/check-actions/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, opId }),
  });
  const result = await res.json();
  if (!res.ok || result.ok !== true)
    throw new CheckActionError(res.status, result.error ?? `HTTP ${res.status}`, result.retry);
  return result;
}
