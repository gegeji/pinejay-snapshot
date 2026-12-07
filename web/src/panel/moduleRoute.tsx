import { lazy } from 'react';
import { Route } from 'react-router-dom';

import { PANEL_MODULE_PATH_PREFIX } from '../../../src/shared/contracts/shared/panel';
const ModulePage = lazy(() => import('./ModulePage'));

export function moduleRoute() {
  return <Route path={`${PANEL_MODULE_PATH_PREFIX}:extensionId/*`} element={<ModulePage />} />;
}
