import { productErrorDefinitions } from './product-error-copy.js';
import { describe, expect, it } from 'vitest';
import {
  parseProductFailure,
  ProductError,
  productFailure,
  productErrorKeys,
  type ProductErrorCode,
  type EmptyProductErrorCode,
} from './product-errors.js';
import { asProductError, productErrorBody } from '../../core/runtime-board/http-errors.js';

describe('product error contract', () => {
  it('round trips only correlated codes, references and facts', () => {
    for (const failure of [
      ...Object.keys(productErrorKeys)
        .filter(
          (code): code is EmptyProductErrorCode =>
            Object.keys(productErrorDefinitions[productErrorKeys[code as ProductErrorCode]]).length === 0,
        )
        .map((code) => productFailure(code, {})),
      productFailure('internal_error', {}),
      productFailure('request_failed', {}),
      productFailure('http_error', { status: 503 }),
      productFailure('nmem_http', { status: 503 }),
      ...Object.keys(productErrorKeys)
        .filter((code) => 'group' in productErrorDefinitions[productErrorKeys[code as ProductErrorCode]])
        .map((code) => ({
          code,
          message: { key: productErrorKeys[code as ProductErrorCode], params: { group: 'g-test' } },
        })),
    ]) {
      expect(parseProductFailure(JSON.parse(JSON.stringify(failure)))).toEqual(failure);
    }
    const wire = { code: 'http_error', message: { key: 'productError.http', params: { status: 502 } } };
    const parsed = parseProductFailure(wire);
    wire.message.params.status = 200;
    expect(parsed?.message.params).toEqual({ status: 502 });
  });

  it.each([
    null,
    'internal error',
    { raw: 'internal error' },
    { code: '__proto__', message: { key: 'productError.internal', params: {} } },
    { code: 'unknown', message: { key: 'productError.internal', params: {} } },
    { code: 'internal_error', message: { key: 'productError.requestFailed', params: {} } },
    { code: 'internal_error', message: { key: 'productError.internal', params: { raw: '内部错误' } } },
    { code: 'internal_error', message: { key: 'productError.internal', params: {} }, raw: 'English error' },
    { code: 'internal_error', message: { key: 'productError.internal', params: {}, raw: 'English error' } },
    ...['503', NaN, Infinity, null, undefined].map((status) => ({
      code: 'http_error',
      message: { key: 'productError.http', params: { status } },
    })),
    { code: 'http_error', message: { key: 'productError.http', params: {} } },
    { code: 'group_not_found', message: { key: 'productError.groupNotFound', params: { group: 42 } } },
    { code: 'group_archive_failed', message: { key: 'productError.groupUnarchiveFailed', params: { group: 'demo' } } },
    {
      code: 'group_archive_failed',
      message: { key: 'productError.groupArchiveFailed', params: { group: 'demo', verb: 'archive' } },
    },
  ])('rejects malformed or unregistered wire values %j', (wire) => {
    expect(parseProductFailure(wire)).toBeNull();
  });

  it('preserves the fixed legacy timeout and maps unknown internal errors to a product reference', () => {
    const error = new ProductError('task_cancel_confirm_timeout', {});
    expect(error.message).toBe('等待后台任务取消确认超时；尚未确认取消完成。');
    expect(productErrorBody(error)).toEqual({
      ok: false,
      error: error.message,
      errorCode: 'task_cancel_confirm_timeout',
      errorMessage: error.failure.message,
    });
    for (const unknown of [
      new Error('内部失败'),
      new Error('Internal English failure'),
      'unknown',
      { raw: 'pretend SDK' },
    ]) {
      expect(asProductError(unknown).cause).toBe(unknown);
      const body = productErrorBody(unknown);
      expect(body.errorCode).toBe('internal_error');
      expect(body.errorMessage).toEqual({ key: 'productError.internal', params: {} });
      expect(body).not.toHaveProperty('raw');
      expect(body).not.toHaveProperty('source');
    }
  });
});

it('validates persisted message keys and parameters while preserving independent references', async () => {
  const { parseMessageRef } = await import('./messages.js');
  const wire = { key: 'auditDelivery.version', params: { n: 2 } };
  const parsed = parseMessageRef(wire);
  expect(parsed).toEqual(wire);
  wire.params.n = 3;
  expect(parsed?.params).toEqual({ n: 2 });
  for (const invalid of [
    null,
    [],
    { key: 'unknown.key', params: {} },
    { key: 'auditDelivery.skipped', params: { extra: true } },
    { key: 'auditDelivery.version', params: { n: '2' } },
    { key: 'auditDelivery.version', params: { n: NaN } },
    { key: 'auditDelivery.version', params: { n: Infinity } },
  ])
    expect(parseMessageRef(invalid)).toBeNull();
});
