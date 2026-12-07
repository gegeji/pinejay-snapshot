export function buildPostCompactReminder(names: string[]): string {
  const reply =
    names.length > 0
      ? [
          'You MUST wrap all responses in <message to="name">...</message> blocks.',
          `Available destinations: ${names.map((n) => `\`${n}\``).join(', ')}.`,
        ]
      : [
          'Write your replies as plain text — do NOT wrap them in <message to="..."> blocks.',
          'They are delivered to the conversation this session is bound to.',
        ];

  return [
    'Your context was just compacted. Keep working under these rules:',
    '',
    ...reply,
    '',
    'Incoming messages keep their XML structure (<message from="..." sender="..." time="...">, [SCHEDULED TASK] blocks with their "Local due time:" and "Current time:" lines, <webhook from="..." source="..." event="...">). Read the sender, time and destination from those attributes, not from the summary.',
  ].join('\n');
}
