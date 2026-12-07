import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { log } from '../../shared/log.js';
import { createQaTemplateInstance } from './create.js';
import { qaTemplateHost } from './host-context.js';
import { ensureMandatoryKnowledgeBaseMounts, reconcileMandatoryKnowledgeBaseMounts } from './mount-policy.js';

export const qaTemplateHostExtension = defineHostExtension({
  id: 'qa-template',
  dependsOn: ['learning'],
  setup(api) {
    qaTemplateHost.set(api.install);
    api.provideLogicalChannelTemplates({ create: (input) => createQaTemplateInstance(input) });
    api.registerService({
      name: 'knowledge-base mounts',
      phase: 'prepare',
      failure: 'degrade',
      start: () => {
        const reconciliation = reconcileMandatoryKnowledgeBaseMounts();
        if (reconciliation.repairedCount > 0 || reconciliation.failedCount > 0) {
          log.info('Repaired mandatory Course/Book knowledge-base mounts', reconciliation);
        }
      },
    });
    api.contributeContainerConfig({
      name: 'knowledge-base mounts',
      prepare: ({ agentGroupId }) => {
        ensureMandatoryKnowledgeBaseMounts({ id: agentGroupId });
      },
    });
  },
});
