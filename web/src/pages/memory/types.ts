import type { ProductFailure } from '../../../../src/shared/i18n/product-errors';
import type * as Wire from '../../../../src/shared/contracts/shared/nmem-wire';
import type { Compat } from '../../lib/wire-compat';
export const MEMORY_TYPE_LABELS: Record<string, string> = {
  procedure: '规则与流程',
  decision: '决定',
  context: '背景事实',
  learning: '教训',
};
export function memoryTypeLabel(type: string | null): string {
  return type ? (MEMORY_TYPE_LABELS[type] ?? (type === 'fact' ? '背景事实' : type)) : '未分类';
}
export function memoryStateLabel(state: string): string {
  return state === 'active' ? '现行' : state === 'superseded' ? '已取代' : state === 'archived' ? '已归档' : state;
}

export type {
  NmemWebServiceState as ServiceState,
  NmemMemoryView as MemoryView,
  NmemEvolvesEdgeView as EvolvesEdgeView,
  NmemEvolvesView as EvolvesView,
  NmemThreadMessageView as ThreadMessageView,
  NmemThreadView as ThreadView,
} from '../../../../src/shared/contracts/shared/nmem-wire';

export type NmemEnvelope<T> = Wire.NmemWebResponse<T, ProductFailure>;

export type PolicyView = Omit<Wire.NmemPolicyView, 'settings'> & {
  settings: Array<Compat<Wire.NmemScopeSetting, 'updated_at'>>;
};
