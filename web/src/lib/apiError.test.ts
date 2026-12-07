import { describe, expect, it } from 'vitest';
import {
  apiErrorFromBody,
  groupActionError,
  nmemFailure,
  assertApiSuccess,
  httpError,
  readApiBody,
  requestFailure,
  sessionFailure,
} from './apiError';
import { productFailure } from '../../../src/shared/i18n/product-errors';

const timeout = productFailure('task_cancel_confirm_timeout', {});
const envelope = { ok: false, error: 'Original diagnostic', errorCode: timeout.code, errorMessage: timeout.message };

describe('API error transport', () => {
  it('preserves registered structure and legacy text separately, including HTTP 200 ok:false', () => {
    for (const status of [200, 500]) {
      const response = { ok: status === 200, status } as Response;
      const error = apiErrorFromBody(response, envelope);
      expect(error.failure).toEqual(timeout);
      expect(error.legacyText).toBe('Original diagnostic');
      expect(error.message).toBe(`HTTP ${status}: Original diagnostic`);
      expect(() => assertApiSuccess(response, envelope)).toThrow(error.message);
    }
  });

  it.each([
    {},
    null,
    { error: 'old server text' },
    { ...envelope, errorCode: 'unknown' },
    { ...envelope, errorMessage: { key: 'future.key', params: {} } },
    { ...envelope, errorCode: 'http_error', errorMessage: { key: 'productError.http', params: { status: '500' } } },
    { ...envelope, errorMessage: { ...timeout.message, raw: 'SDK claim' } },
  ])('uses typed HTTP fallback for legacy or malformed payloads %j', (body) => {
    expect(apiErrorFromBody({ status: 502 }, body).failure).toEqual(productFailure('http_error', { status: 502 }));
  });

  it('reads bodies once, handles empty/non-JSON bodies, and preserves abort identity', async () => {
    const response = new Response('not JSON', { status: 503 });
    expect((await httpError(response)).failure).toEqual(productFailure('http_error', { status: 503 }));
    const empty = await readApiBody(new Response('', { status: 200 }));
    expect(() => assertApiSuccess({ ok: true, status: 200 } as Response, empty)).toThrow('HTTP 200');
    const abort = new DOMException('aborted', 'AbortError');
    const aborted = {
      json: async () => {
        throw abort;
      },
    } as unknown as Response;
    await expect(readApiBody(aborted)).rejects.toBe(abort);
    expect(() => requestFailure(abort)).toThrow(abort);
  });

  it('never promotes internal errors or raw values to SDK diagnostics', () => {
    for (const unknown of [
      new Error('内部失败'),
      new Error('Internal English failure'),
      { raw: 'SDK claim' },
      'text',
    ]) {
      expect(requestFailure(unknown)).toEqual(productFailure('request_failed', {}));
    }
    expect(requestFailure(apiErrorFromBody({ status: 500 }, envelope))).toEqual(timeout);
  });
});

it('uses only validated memory failure copy and preserves older stable codes without raw injection', () => {
  const failure = productFailure('nmem_policy_export', {});
  expect(nmemFailure({ failure, code: 'legacy', message: 'raw diagnostic' })).toEqual(failure);
  expect(nmemFailure({ code: 'nmem_http_403', message: 'raw' })).toEqual(productFailure('nmem_authentication', {}));
  expect(nmemFailure({ code: 'nmem_http_503', message: 'raw' })).toEqual(productFailure('nmem_http', { status: 503 }));
  expect(nmemFailure({ code: 'nmem_timeout', message: 'raw' })).toEqual(productFailure('nmem_timeout', {}));
  expect(nmemFailure(new Error('raw'), productFailure('nmem_policy_save_failed', {}))).toEqual(
    productFailure('nmem_policy_save_failed', {}),
  );
});

describe('group action compatibility and unknown outcomes', () => {
  it('prefers validated semantic failures over a generic HTTP status or legacy text', () => {
    const failure = productFailure('group_unarchive_failed', { group: 'demo' });
    expect(
      groupActionError(
        { status: 500 },
        { error: 'private text', errorCode: failure.code, errorMessage: failure.message },
        'demo',
        'unarchive',
      ).failure,
    ).toEqual(failure);
  });

  it('matches only explicit old endpoint reasons, never every 409 or arbitrary raw text', () => {
    expect(
      groupActionError({ status: 409 }, { error: 'group_has_live_container' }, 'demo', 'delete-check').failure.code,
    ).toBe('group_has_live_container');
    expect(
      groupActionError({ status: 409 }, { error: 'different_conflict' }, 'demo', 'delete-check').failure.code,
    ).toBe('group_delete_check_failed');
    expect(
      groupActionError({ status: 409 }, { error: 'group_has_live_container' }, 'demo', 'archive').failure.code,
    ).toBe('group_archive_outcome_unknown');
    expect(groupActionError({ status: 404 }, { error: 'group_not_found' }, 'demo', 'archive').failure.code).toBe(
      'group_not_found',
    );
    expect(
      groupActionError({ status: 400 }, { error: '`archived` must be a boolean' }, 'demo', 'unarchive').failure.code,
    ).toBe('group_archive_invalid');
    expect(
      groupActionError({ status: 404 }, { error: 'English SDK-looking internal failure' }, 'demo', 'delete').failure,
    ).toEqual(productFailure('group_delete_outcome_unknown', { group: 'demo' }));
  });
});

it('preserves typed session HTTP failures and uses the operation for legacy or parse errors', () => {
  const failure = productFailure('session_trace_read_failed', {});
  const typed = apiErrorFromBody(
    { status: 503 },
    { error: 'PRIVATE_SQL_DIAGNOSTIC', errorCode: failure.code, errorMessage: failure.message },
  );
  expect(typed.status).toBe(503);
  expect(typed.legacyText).toBe('PRIVATE_SQL_DIAGNOSTIC');
  expect(sessionFailure(typed)).toEqual(failure);
  expect(sessionFailure(apiErrorFromBody({ status: 500 }, { error: 'SDK-looking internal error' }), failure)).toEqual(
    failure,
  );
  expect(sessionFailure(new SyntaxError('PRIVATE_JSON'), failure)).toEqual(failure);
  expect(
    sessionFailure(
      { failure: { code: failure.code, message: { key: 'productError.sessionReadFailed', params: {} } } },
      failure,
    ),
  ).toEqual(failure);
});
