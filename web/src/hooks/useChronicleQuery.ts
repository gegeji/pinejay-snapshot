import { chronicleReadFailure, productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError, apiErrorFromBody } from '../lib/apiError';
import { useFetchJson } from './useFetchJson.js';
import type {
  MultiSectionResult as MultiSection,
  QueryTable,
} from '../../../src/shared/contracts/shared/chronicle-wire';

export interface ChronicleQueryState {
  payload: unknown | null;
  loading: boolean;
  error: string | null;
  failure: ProductFailure | null;
  refresh: () => Promise<void>;
}

export function useChronicleQuery(path: string | null, options: { identityBound?: boolean } = {}): ChronicleQueryState {
  const { data, dataUrl, loading, error, refresh } = useFetchJson<unknown>(path, {
    checkHttp: false,
    select: (json, res) => {
      const envelope = json as { ok: true; payload: unknown } | { ok: false; error?: string };
      if (!envelope.ok) {
        const parsed = apiErrorFromBody(res, json);
        throw new ApiError(
          res.status,
          parsed.failure.code === 'http_error'
            ? chronicleReadFailure((json as { code?: string }).code)
            : parsed.failure,
          envelope.error ?? `HTTP ${res.status}`,
        );
      }
      return envelope.payload;
    },
  });
  const waitingForCurrentPath = Boolean(options.identityBound && path && dataUrl !== path && !error);
  return {
    payload: options.identityBound && dataUrl !== path ? null : data,
    loading: loading || waitingForCurrentPath,
    error: error ? (error instanceof ApiError ? (error.legacyText ?? error.message) : error.message) : null,
    failure: error ? (error instanceof ApiError ? error.failure : productFailure('chronicle_read_failed', {})) : null,
    refresh,
  };
}

export type {
  QueryTable,
  OverviewFacet as OverviewFacetData,
  OverviewCard as OverviewCardData,
  MultiSectionResult as MultiSection,
} from '../../../src/shared/contracts/shared/chronicle-wire';

export function isMultiSection(p: unknown): p is MultiSection {
  return !!p && typeof p === 'object' && Array.isArray((p as MultiSection).sections);
}
export function isQueryTable(p: unknown): p is QueryTable {
  return !!p && typeof p === 'object' && Array.isArray((p as QueryTable).rows);
}
