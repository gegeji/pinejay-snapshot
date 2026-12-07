import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  ProductError,
  productFailure,
  type EmptyProductErrorCode,
  type ProductFailure,
} from '../../shared/i18n/product-errors.js';

export interface ProductErrorBody {
  ok: false;
  error: string;
  errorCode: ProductFailure['code'];
  errorMessage: ProductFailure['message'];
}

export function asProductError(error: unknown): ProductError {
  return error instanceof ProductError ? error : new ProductError('internal_error', {}, { cause: error });
}

export function productErrorBody(error: unknown): ProductErrorBody {
  const failure = asProductError(error).failure;
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    errorCode: failure.code,
    errorMessage: failure.message,
  };
}

export function knownErrorBody(error: string, code: EmptyProductErrorCode): Omit<ProductErrorBody, 'ok'> {
  const failure = productFailure(code, {});
  return { error, errorCode: failure.code, errorMessage: failure.message };
}

export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryError';
  }
}

export function sendBoardJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': status === 200 ? 'no-store' : 'no-cache',
  });
  res.end(JSON.stringify(body));
}

export function readBoardJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_048_576) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on('error', reject);
  });
}
