import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { InvalidQueryError } from '../../core/runtime-board/http-errors.js';
import { createPanelHandler, PANEL_PATH_PREFIX } from './handler.js';
import { createPanelReaders } from './readers.js';

export const panelToolsHostExtension = defineHostExtension({
  id: 'panel-tools',
  setup(api) {
    api.registerContainerService({
      name: 'panel-tools',
      pathPrefix: PANEL_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_PANEL_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      createHandler: ({ resolveBearerIdentity }) =>
        createPanelHandler({
          resolveBearerIdentity,
          settings: (key) => api.settings.get(key),
          readers: createPanelReaders(),
          isInvalidQuery: (error) => error instanceof InvalidQueryError,
        }),
    });
  },
});
