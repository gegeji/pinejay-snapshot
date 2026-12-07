import { commandReplyRouting } from '../../core/command-reply-routing.js';
import { defineContainerExtension } from '../../shared/container-extensions.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import { parseResumeCommand } from '../../core/formatter.js';
import { newId } from '@shared/ids.js';
import { runResumeContextCommand } from './context.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

export const resumeContainerExtension = defineContainerExtension({
  id: 'resume',
  owner: null,
  setup(api) {
    api.registerCommand({
      name: 'resume',
      handle({ message, routing, continuation }) {
        const selector = parseResumeCommand(message)?.selector ?? null;
        const result = runResumeContextCommand(continuation.provider, continuation.current, selector);
        continuation.adopt(result.continuation);
        log(`Handled /resume (${selector ? 'switch' : 'list'})`);
        const replyRouting = commandReplyRouting(message, routing);
        writeMessageOut({
          id: newId('msg'),
          in_reply_to: replyRouting.inReplyTo,
          kind: 'chat',
          platform_id: replyRouting.platformId,
          channel_type: replyRouting.channelType,
          thread_id: replyRouting.threadId,
          content: JSON.stringify({ text: result.text }),
        });
      },
    });
  },
});
