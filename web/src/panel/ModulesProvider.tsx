import type { ReactNode } from 'react';

import { ModulesContext, useModulesRead } from '../hooks/useModules';

export function ModulesProvider({ children }: { children: ReactNode }) {
  const modules = useModulesRead(true);
  return <ModulesContext.Provider value={modules}>{children}</ModulesContext.Provider>;
}
