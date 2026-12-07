import * as p from '@clack/prompts';

import { ensureAnswer } from './runner.js';

export type OperatorRole = 'owner' | 'admin' | 'member';

export async function askOperatorRole(channelLabel: string): Promise<OperatorRole> {
  const choice = ensureAnswer(
    await p.select({
      message: `How should this ${channelLabel} account be registered?`,
      initialValue: 'owner',
      options: [
        {
          value: 'owner',
          label: 'Owner',
          hint: 'full access — recommended for your own account',
        },
        {
          value: 'admin',
          label: 'Admin',
          hint: 'can manage the agent for this channel',
        },
        {
          value: 'member',
          label: 'Member',
          hint: 'can chat with the agent but nothing more',
        },
      ],
    }),
  ) as OperatorRole;
  return choice;
}
