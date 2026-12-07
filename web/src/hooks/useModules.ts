import { createContext, useContext, useMemo } from 'react';

import type { PanelSlot } from '../../../src/shared/contracts/shared/panel';
import {
  contributionsFor,
  NO_PANEL_MODULES,
  panelContractStale,
  parsePanelModules,
  type PanelModules,
  type WebPanelContribution,
} from '../panel/contributions';
import { apiFetch } from '../lib/apiFetch';
import { httpError } from '../lib/apiError';
import { useQuery, type QueryPersist } from '../lib/queryCache';

export const PANEL_MODULES_URL = '/api/runtime-board/modules';

export interface UseModulesResult {
  readonly modules: PanelModules;
  readonly loading: boolean;
  readonly error: Error | null;
  readonly stale: boolean;
  readonly forSlot: (slot: PanelSlot) => WebPanelContribution[];
}

export const ModulesContext = createContext<UseModulesResult | null>(null);

async function readModules(signal: AbortSignal): Promise<PanelModules> {
  const res = await apiFetch(PANEL_MODULES_URL, { signal });
  if (!res.ok) throw await httpError(res);
  return parsePanelModules(await res.json());
}

const PERSIST: QueryPersist<PanelModules> = {
  version: 1,
  revive: (stored) => {
    const value = stored as Partial<PanelModules> | null;
    return value && Array.isArray(value.contributions) && (value.contractVersion ?? null) !== undefined
      ? (value as PanelModules)
      : null;
  },
};

export function useModulesRead(enabled = true): UseModulesResult {
  const { data, status, error } = useQuery<PanelModules>(PANEL_MODULES_URL, readModules, {
    enabled,
    persist: PERSIST,
    refetchOnShow: false,
  });
  const loading = status === 'loading';
  const modules = data ?? NO_PANEL_MODULES;
  return useMemo(
    () => ({
      modules,
      loading,
      error,
      stale: panelContractStale(modules),
      forSlot: (slot: PanelSlot) => contributionsFor(modules, slot),
    }),
    [modules, loading, error],
  );
}

export function useModules(): UseModulesResult {
  const shared = useContext(ModulesContext);
  const own = useModulesRead(shared === null);
  return shared ?? own;
}
