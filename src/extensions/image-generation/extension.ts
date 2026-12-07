import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { aiEgressFetch } from '../../shared/credentials/ai-egress.js';
import { createImageGenerationHttpHandler } from './http-handler.js';

export const imageGenerationHostExtension = defineHostExtension({
  id: 'image-generation',
  setup(api) {
    api.registerContainerService({
      name: 'image generation',
      pathPrefix: '/image-generation',
      urlEnv: 'NANOCLAW_HOST_IMAGE_GENERATION_URL',
      bearerEnv: 'NANOCLAW_IMAGE_GENERATION_BEARER',
      createHandler: ({ resolveBearerIdentity }) => {
        const aiEgressProxy = api.settings.get('NANOCLAW_AI_EGRESS_PROXY');
        return createImageGenerationHttpHandler({
          resolveBearerIdentity,
          readSetting: (key) => api.settings.get(key),
          aiFetch: (url, init) => aiEgressFetch(url, init, aiEgressProxy),
        });
      },
    });
  },
});
