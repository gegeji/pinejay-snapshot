import { parseProductFailure, productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';

export class ApiError extends Error {
  constructor(
    readonly status: number | null,
    readonly failure: ProductFailure,
    readonly legacyText?: string,
    options?: ErrorOptions,
  ) {
    super(
      status === null ? (legacyText ?? failure.code) : `HTTP ${status}${legacyText ? `: ${legacyText}` : ''}`,
      options,
    );
    this.name = 'ApiError';
  }
}

export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

export async function readApiBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    return null;
  }
}

export function apiErrorFromBody(response: Pick<Response, 'status'>, body: unknown): ApiError {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const legacyText = typeof record.error === 'string' ? record.error.trim() : undefined;
  const failure = parseProductFailure({ code: record.errorCode, message: record.errorMessage });
  return new ApiError(
    response.status,
    failure ?? productFailure('http_error', { status: response.status }),
    legacyText,
  );
}

export async function httpError(response: Response): Promise<ApiError> {
  return apiErrorFromBody(response, await readApiBody(response));
}

export function assertApiSuccess(response: Response, body: unknown): void {
  if (
    !response.ok ||
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    ('ok' in body && body.ok === false)
  ) {
    throw apiErrorFromBody(response, body);
  }
}

export function requestFailure(error: unknown): ProductFailure {
  if (isAbortError(error)) throw error;
  return error instanceof ApiError ? error.failure : productFailure('request_failed', {});
}

export function nmemFailure(
  error: unknown,
  fallback: ProductFailure = productFailure('nmem_unavailable', {}),
): ProductFailure {
  if (error instanceof ApiError) return error.failure;
  if (error instanceof SyntaxError) return productFailure('nmem_invalid_json', {});
  if (typeof error === 'object' && error !== null) {
    const wire = error as { failure?: unknown; code?: unknown };
    const parsed = parseProductFailure(wire.failure);
    if (parsed) return parsed;
    if (wire.code === 'invalid_query') return productFailure('nmem_query_required', {});
    if (wire.code === 'nmem_timeout') return productFailure('nmem_timeout', {});
    if (typeof wire.code === 'string' && /^nmem_http_\d{3}$/.test(wire.code)) {
      const status = Number(wire.code.slice(10));
      return status === 401 || status === 403
        ? productFailure('nmem_authentication', {})
        : productFailure('nmem_http', { status });
    }
  }
  return fallback;
}

export function groupActionError(
  response: Pick<Response, 'status'>,
  body: unknown,
  group: string,
  action: 'delete-check' | 'delete' | 'archive' | 'unarchive',
): ApiError {
  const parsed = apiErrorFromBody(response, body);
  if (parsed.failure.code !== 'http_error') return parsed;
  const reason = parsed.legacyText;
  const failure =
    response.status === 404 && reason === 'group_not_found'
      ? productFailure('group_not_found', { group })
      : (action === 'delete-check' || action === 'delete') &&
          response.status === 409 &&
          reason === 'group_has_live_container'
        ? productFailure('group_has_live_container', { group })
        : (action === 'archive' || action === 'unarchive') &&
            response.status === 400 &&
            reason === '`archived` must be a boolean'
          ? productFailure('group_archive_invalid', {})
          : groupActionUnknown(group, action);
  return new ApiError(response.status, failure, parsed.legacyText);
}

export function groupActionUnknown(
  group: string,
  action: 'delete-check' | 'delete' | 'archive' | 'unarchive',
): ProductFailure {
  switch (action) {
    case 'delete-check':
      return productFailure('group_delete_check_failed', { group });
    case 'delete':
      return productFailure('group_delete_outcome_unknown', { group });
    case 'archive':
      return productFailure('group_archive_outcome_unknown', { group });
    case 'unarchive':
      return productFailure('group_unarchive_outcome_unknown', { group });
  }
}

export function sessionFailure(
  error: unknown,
  fallback: ProductFailure = productFailure('session_read_failed', {}),
): ProductFailure {
  if (error instanceof ApiError)
    return error.failure.code === 'http_error' ||
      error.failure.code === 'internal_error' ||
      error.failure.code === 'request_failed'
      ? fallback
      : error.failure;
  if (typeof error === 'object' && error !== null && 'failure' in error)
    return parseProductFailure(error.failure) ?? fallback;
  return fallback;
}
