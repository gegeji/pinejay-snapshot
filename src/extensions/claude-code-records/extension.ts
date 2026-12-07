import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { claudeModelRequestAdapter } from './model-request-records.js';

export const claudeCodeRecordsHostExtension = defineHostExtension({
  id: 'claude-code-records',
  setup(api) {
    api.registerTranscriptRecordAdapter(claudeModelRequestAdapter);
  },
});
