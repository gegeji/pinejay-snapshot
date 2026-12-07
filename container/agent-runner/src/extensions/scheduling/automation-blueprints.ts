export type BlueprintSlotType = 'time' | 'enum' | 'text';

interface BaseSlot {
  type: BlueprintSlotType;
  description: string;
  default?: string;
}

export interface TimeSlot extends BaseSlot {
  type: 'time';
}

export interface EnumSlot extends BaseSlot {
  type: 'enum';
  values: string[];
}

export interface TextSlot extends BaseSlot {
  type: 'text';
  maxLength?: number;
}

export type BlueprintSlot = TimeSlot | EnumSlot | TextSlot;

export interface AutomationBlueprint {
  id: string;
  title: string;
  description: string;
  slots: Record<string, BlueprintSlot>;
  buildRecurrence(values: Record<string, string>): string;
  buildPrompt(values: Record<string, string>): string;
}

function splitTime(hhmm: string): { hour: number; minute: number } {
  const [hour, minute] = hhmm.split(':').map(Number);
  return { hour, minute };
}

function dowField(days: string): string {
  if (days === 'weekdays') return '1-5';
  if (days === 'weekends') return '6,0';
  return '*';
}

function dailyCron(time: string, days: string): string {
  const { hour, minute } = splitTime(time);
  return `${minute} ${hour} * * ${dowField(days)}`;
}

const WEEKDAY_NUM: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function weeklyCron(time: string, day: string): string {
  const { hour, minute } = splitTime(time);
  return `${minute} ${hour} * * ${WEEKDAY_NUM[day] ?? 0}`;
}

function intervalCron(minutes: string): string {
  return `*/${minutes} * * * *`;
}

const DAYS_SLOT = (defaultValue: 'daily' | 'weekdays' | 'weekends'): EnumSlot => ({
  type: 'enum',
  values: ['daily', 'weekdays', 'weekends'],
  description: 'Which days to run on.',
  default: defaultValue,
});

export const AUTOMATION_BLUEPRINTS: AutomationBlueprint[] = [
  {
    id: 'morning-brief',
    title: 'Morning brief',
    description: 'A short daily briefing: overnight messages, today’s schedule, open action items.',
    slots: {
      time: { type: 'time', description: 'Local time to send the brief, 24h "HH:MM".', default: '08:00' },
      days: DAYS_SLOT('daily'),
      focus: {
        type: 'text',
        description: 'Optional: what to emphasize, e.g. "inbox and calendar".',
        default: '',
        maxLength: 200,
      },
    },
    buildRecurrence: (v) => dailyCron(v.time, v.days),
    buildPrompt: (v) =>
      [
        'Compile a concise morning briefing: overnight messages/emails worth knowing about,',
        "today's schedule if you have access to it, and any open action items.",
        v.focus ? `Emphasize: ${v.focus}.` : '',
        'Keep it tight — a handful of bullet points, not an essay.',
      ]
        .filter(Boolean)
        .join(' '),
  },
  {
    id: 'important-mail-watch',
    title: 'Important mail watch',
    description: 'Periodically check for urgent/important email and only speak up when something needs attention.',
    slots: {
      interval: {
        type: 'enum',
        values: ['15', '30', '60'],
        description: 'How often to check, in minutes.',
        default: '30',
      },
      keywords: {
        type: 'text',
        description: 'Optional: topics/senders to prioritize, e.g. "invoices, legal".',
        default: '',
        maxLength: 200,
      },
    },
    buildRecurrence: (v) => intervalCron(v.interval),
    buildPrompt: (v) =>
      [
        'Check for new important or urgent email',
        v.keywords ? `related to: ${v.keywords}.` : '.',
        'If nothing urgent turned up, do not send a message — stay silent this run.',
      ].join(' '),
  },
  {
    id: 'weekly-review',
    title: 'Weekly review',
    description: "A weekly wrap-up: what got done, what's open, priorities for next week.",
    slots: {
      day: {
        type: 'enum',
        values: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
        description: 'Day of the week to run on.',
        default: 'Sun',
      },
      time: { type: 'time', description: 'Local time, 24h "HH:MM".', default: '18:00' },
      topics: {
        type: 'text',
        description: 'Optional: specific projects/threads to cover.',
        default: '',
        maxLength: 200,
      },
    },
    buildRecurrence: (v) => weeklyCron(v.time, v.day),
    buildPrompt: (v) =>
      [
        'Write a weekly review: what got done this week, what is still open,',
        'and priorities for next week.',
        v.topics ? `Cover specifically: ${v.topics}.` : '',
      ]
        .filter(Boolean)
        .join(' '),
  },
  {
    id: 'end-of-day-wrapup',
    title: 'End-of-day wrap-up',
    description: "A short end-of-day summary of what happened and what's left.",
    slots: {
      time: { type: 'time', description: 'Local time, 24h "HH:MM".', default: '19:00' },
      days: DAYS_SLOT('weekdays'),
    },
    buildRecurrence: (v) => dailyCron(v.time, v.days),
    buildPrompt: () =>
      'Summarize today: what was accomplished, anything left unfinished, and one thing to tackle first tomorrow.',
  },
  {
    id: 'standup-reminder',
    title: 'Standup reminder',
    description: 'A reminder plus a draft status update ahead of daily standup.',
    slots: {
      time: { type: 'time', description: 'Local time, 24h "HH:MM".', default: '09:15' },
      days: DAYS_SLOT('weekdays'),
    },
    buildRecurrence: (v) => dailyCron(v.time, v.days),
    buildPrompt: () =>
      "Remind me it's almost standup time and draft a short status update — yesterday, today, blockers — based on recent activity you know about.",
  },
  {
    id: 'meeting-prep',
    title: 'Meeting prep',
    description: "Look ahead at today's meetings and prepare brief notes/questions.",
    slots: {
      time: { type: 'time', description: 'Local time to run, 24h "HH:MM".', default: '08:30' },
      days: DAYS_SLOT('weekdays'),
      lead_minutes: {
        type: 'enum',
        values: ['15', '30', '60'],
        description: 'How far ahead of each meeting the prep should be useful for.',
        default: '30',
      },
    },
    buildRecurrence: (v) => dailyCron(v.time, v.days),
    buildPrompt: (v) =>
      [
        `Review today's meetings and prepare brief prep notes or open questions for each,`,
        `useful roughly ${v.lead_minutes} minutes before each one.`,
        "If you don't have calendar access, ask the user to share today's agenda first.",
      ].join(' '),
  },
  {
    id: 'inbox-zero-nudge',
    title: 'Inbox zero nudge',
    description: 'A nudge toward clearing the inbox, with a concrete starting point.',
    slots: {
      time: { type: 'time', description: 'Local time, 24h "HH:MM".', default: '17:00' },
      days: DAYS_SLOT('weekdays'),
    },
    buildRecurrence: (v) => dailyCron(v.time, v.days),
    buildPrompt: () =>
      'Nudge me toward inbox zero: how many unread/unhandled messages are there, and what is the fastest way to clear the easy ones?',
  },
  {
    id: 'daily-focus-plan',
    title: 'Daily focus plan',
    description: "Propose the day's top priorities.",
    slots: {
      time: { type: 'time', description: 'Local time, 24h "HH:MM".', default: '08:15' },
      days: DAYS_SLOT('daily'),
      priorities_hint: {
        type: 'text',
        description: 'Optional: recurring priorities/projects to weigh, e.g. "launch prep, hiring".',
        default: '',
        maxLength: 200,
      },
    },
    buildRecurrence: (v) => dailyCron(v.time, v.days),
    buildPrompt: (v) =>
      [
        'Propose the top 3 priorities for today',
        v.priorities_hint ? `, weighing: ${v.priorities_hint}.` : '.',
        'Be specific and actionable.',
      ].join(''),
  },
];

export function getBlueprint(id: string): AutomationBlueprint | undefined {
  return AUTOMATION_BLUEPRINTS.find((bp) => bp.id === id);
}

export function listBlueprints(): AutomationBlueprint[] {
  return AUTOMATION_BLUEPRINTS;
}

export type ResolveBlueprintResult = { ok: true; values: Record<string, string> } | { ok: false; error: string };

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function resolveBlueprintParams(
  blueprint: AutomationBlueprint,
  rawParams: Record<string, unknown>,
): ResolveBlueprintResult {
  const values: Record<string, string> = {};

  for (const [key, slot] of Object.entries(blueprint.slots)) {
    const raw = rawParams[key];
    let value: string;

    if (raw === undefined || raw === null || raw === '') {
      if (slot.default !== undefined) {
        value = slot.default;
      } else if (slot.type === 'text') {
        value = '';
      } else {
        return { ok: false, error: `missing required param "${key}" for blueprint "${blueprint.id}"` };
      }
    } else if (typeof raw !== 'string') {
      return { ok: false, error: `param "${key}" must be a string` };
    } else {
      value = raw.trim();
    }

    if (slot.type === 'time' && !TIME_RE.test(value)) {
      return { ok: false, error: `param "${key}" must be a 24h "HH:MM" time, got "${value}"` };
    }
    if (slot.type === 'enum' && !slot.values.includes(value)) {
      return { ok: false, error: `param "${key}" must be one of [${slot.values.join(', ')}], got "${value}"` };
    }
    if (slot.type === 'text') {
      const maxLength = slot.maxLength ?? 200;
      if (value.length > maxLength) {
        return { ok: false, error: `param "${key}" exceeds ${maxLength} characters` };
      }
    }

    values[key] = value;
  }

  return { ok: true, values };
}

export type ResolveBlueprintScheduleResult =
  { ok: true; prompt: string; recurrence: string } | { ok: false; error: string };

export function resolveBlueprintSchedule(
  blueprint: AutomationBlueprint,
  rawParams: Record<string, unknown>,
): ResolveBlueprintScheduleResult {
  const resolved = resolveBlueprintParams(blueprint, rawParams);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    prompt: blueprint.buildPrompt(resolved.values),
    recurrence: blueprint.buildRecurrence(resolved.values),
  };
}
