import { execSync, spawn } from 'child_process';

import * as p from '@clack/prompts';
import k from 'kleur';

export interface HandoffContext {
  channel: string;
  step: string;
  stepDescription: string;
  completedSteps?: string[];
  collectedValues?: Record<string, string>;
  files?: string[];
}

export async function offerClaudeHandoff(ctx: HandoffContext): Promise<boolean> {
  if (!isClaudeUsable()) {
    p.log.warn("Claude isn't installed yet — can't hand you off here. Finish setup first, then retry.");
    return false;
  }

  const systemPrompt = buildSystemPrompt(ctx);

  p.note(
    [
      "I'm handing you off to Claude in interactive mode.",
      'It has the context of where you are in setup.',
      '',
      k.dim("Type /exit (or press Ctrl-D) when you're ready to come back to setup."),
    ].join('\n'),
    'Handing off to Claude',
  );

  return new Promise<boolean>((resolve) => {
    const child = spawn('claude', ['--append-system-prompt', systemPrompt, '--permission-mode', 'acceptEdits'], {
      stdio: 'inherit',
    });
    child.on('close', () => {
      p.log.success("Back from Claude. Let's continue.");
      resolve(true);
    });
    child.on('error', () => {
      p.log.error("Couldn't launch Claude. Continuing without handoff.");
      resolve(false);
    });
  });
}

export const HELP_ESCAPE_SENTINEL = '__NANOCLAW_HELP_ESCAPE__';

export function validateWithHelpEscape(
  inner?: (value: string | undefined) => string | Error | undefined,
): (value: string | undefined) => string | Error | undefined {
  return (value: string | undefined) => {
    if ((value ?? '').trim() === '?') {
      return undefined;
    }
    return inner ? inner(value) : undefined;
  };
}

export function isHelpEscape(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '?';
}

function isClaudeUsable(): boolean {
  try {
    execSync('command -v claude', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function buildSystemPrompt(ctx: HandoffContext): string {
  const lines: string[] = [
    `The user is running NanoClaw's interactive \`setup:auto\` flow to wire the ${ctx.channel} channel.`,
    `They got stuck at the step: "${ctx.step}" (${ctx.stepDescription}) and asked for help.`,
    '',
    'Your job: help them complete this specific step and get back to setup.',
    'You can read files, run commands (with acceptEdits permissions), search the web,',
    "and explain concepts. Be concise. When they're ready to resume, tell them to type",
    "/exit and they'll return to the setup flow at the same step.",
    '',
  ];

  if (ctx.completedSteps && ctx.completedSteps.length > 0) {
    lines.push('Steps they have already completed:');
    for (const s of ctx.completedSteps) lines.push(`  ✓ ${s}`);
    lines.push('');
  }

  if (ctx.collectedValues && Object.keys(ctx.collectedValues).length > 0) {
    lines.push('Values collected so far (secrets redacted):');
    for (const [k, v] of Object.entries(ctx.collectedValues)) {
      lines.push(`  ${k}: ${v}`);
    }
    lines.push('');
  }

  const files = [
    ...(ctx.files ?? []),
    'logs/setup.log',
    'logs/setup-steps/',
    `.claude/skills/add-${ctx.channel}/SKILL.md`,
    `setup/channels/${ctx.channel}.ts`,
  ].filter((v, i, a) => a.indexOf(v) === i);

  lines.push('Relevant files (read as needed with the Read tool):');
  for (const f of files) lines.push(`  - ${f}`);

  return lines.join('\n');
}
