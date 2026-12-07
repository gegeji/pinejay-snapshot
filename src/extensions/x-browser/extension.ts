import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { createUrlPrefetchHook } from './inbound-prefetch.js';
import { xBrowserSettings } from './runtime-env.js';
import { X_BROWSER_EVENT_KINDS } from './event-kinds.js';

export const xBrowserHostExtension = defineHostExtension({
  id: 'x-browser',
  setup(api) {
    api.registerEventKinds(X_BROWSER_EVENT_KINDS);
    xBrowserSettings.set(api.settings);
    api.on('inbound', createUrlPrefetchHook());
  },
});
