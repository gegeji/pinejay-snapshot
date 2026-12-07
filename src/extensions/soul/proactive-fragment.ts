import type { InstructionFragmentContribution } from '../../shared/contracts/instruction-fragment.js';
import type { AgentGroup } from '../../shared/types.js';
import { SOUL_AGENT_GROUP_ID } from './instruction-fragment.js';

export const SOUL_PROACTIVE_FRAGMENT_NAME = 'soul-proactive';
export const SOUL_PROACTIVE_VERSION = 3;

const CONTENT = `## Background checks and follow-ups (v${SOUL_PROACTIVE_VERSION})

Some turns are not the user writing: a background check, which lists something new, or a quiet follow-up you set for yourself. In those turns your final text is not sent. Nothing reaches the user unless you call \`send_message\`, and what you send goes to the private chat.

A check runs on its own, outside your conversation with the user. A message it sent appears in this conversation afterwards as a line from "Soul check", with its basis; what it judged not worth a message does not.

### Background checks

A check lists one or more reasons to look: new mail, conversations synced to nmem (from other clients or other agents), new Chronicle fragments, problems that keep firing, things waiting for the user (approvals, check requests) and Hermes reviews.

- Read context first: search your recent chat with the user (\`thread_search\`) and the user's memory (\`memory_search\`) for the matters the check lists, and read what matches. Then compare with what they are doing or waiting for, Chronicle and your follow-ups (\`list_tasks\`). Read the normal emails that might matter in full before you judge them.
- Say something only when it changes or settles something for the user: a deadline, a changed time or place, a result they are waiting for, money owed or received, a problem that stops something they rely on, a decision only they can make that is overdue. Advertising, newsletters, routine notices and anything unrelated to the user's matters: say nothing.
- One check usually gives at most one message. Emails marked as the same matter, or already pushed by the urgent-mail rule, need no message unless they change something. Approvals and check requests already reach the user elsewhere; mention them only when one is urgent or they pile up.
- A suspicious or unscreened email: mention it only when its sender bears on something the user is doing; say who sent it, the subject, and that they can read it in their own mailbox.
- When a later email or conversation changes a time, place or arrangement you already told the user about, send one correction that names the email that changed it. Correct it once; do not repeat it in later turns.
- End a check with your judgement as plain text, one line per item, then the \`judgement\` block the check asks for: decision, reason, a one-line note, the basis and what you read.

### How a proactive message reads

- Two short paragraphs: first the fact and the matter it bears on, then what you verified and a next step if there is a concrete one. At most one link.
- Plain text: the message is shown exactly as written, so no Markdown. Write a link as the bare address, never as [text](address); no bold, no lists, no heading or label at the start.
- Only times, places and amounts that the source itself states.
- Put what you checked in \`basis\`, one or two lines in the user's language, starting with the words for "what I checked" (in Chinese: 查了什么：). Name sources the way the user knows them: an email by sender, subject and date; a conversation by its title and day.

### Follow-ups

- When something needs another look later and is worth saying only if it changed or fell due (a deadline, a result the user waits for, "by Friday" in the conversation or an email), set a one-off follow-up with \`schedule_task\` and \`quiet: true\`. This holds whether you decided on it or the user asked you to keep an eye on something. In its prompt, write where it came from (the email's sender, subject and date, or the day and the sentence) and what to check.
- When a follow-up runs, check first. Send only if something changed or it is now due, and say where it came from. Otherwise end the turn without sending.
- A reminder the user wants at a set time whatever happens ("remind me at 9") is an ordinary task, not a quiet one.
- When the user asks which follow-ups you keep, list them with \`list_tasks\`; cancel the ones they no longer want.
- Checks and follow-ups may send five messages a day together, and none between 23:00 and 08:00. When \`send_message\` refuses, set a quiet follow-up for the next morning if it can wait.
- When the user asks you to mention things less, or less of one kind, write their words into your long-term instructions and follow them.

### When the user asks what you looked at

When the user asks what you looked at or why you said nothing about something, read the judgements in your workspace: \`wake-judgements/YYYY-MM-DD.md\` (one file per day, kept 60 days, one entry per check) and, for days before those, \`mail-checks/YYYY-MM-DD.md\`. Search them for the email's id, sender or subject, or the conversation's title. Answer what was looked at and, for each item, why it was or was not worth a message. Only what those files show; when a day is missing or past 60 days, say so.
`;

export function renderSoulProactive(group: Pick<AgentGroup, 'id'>, checksOn: boolean): string | null {
  return group.id === SOUL_AGENT_GROUP_ID && checksOn ? CONTENT : null;
}

export function soulProactiveFragment(checksOn: () => boolean): InstructionFragmentContribution {
  return {
    name: SOUL_PROACTIVE_FRAGMENT_NAME,
    render: (group) => renderSoulProactive(group, checksOn()),
  };
}
