import fs from 'fs';
import path from 'path';

import * as p from '@clack/prompts';
import k from 'kleur';

import * as setupLog from '../logs.js';
import {
  type Block,
  type StepResult,
  dumpTranscriptOnFailure,
  ensureAnswer,
  fail,
  runQuietChild,
  spawnStatusCommand,
  writeStepEntry,
  stopFailed,
} from '../lib/runner.js';
import { askOperatorRole } from '../lib/role-prompt.js';
import { brandBold } from '../lib/theme.js';

const DEFAULT_AGENT_NAME = 'Nano';
const AUTH_CREDS_PATH = path.join(process.cwd(), 'store', 'auth', 'creds.json');

type AuthMethod = 'qr' | 'pairing-code';

export async function runWhatsAppChannel(displayName: string): Promise<void> {
  const method = await askAuthMethod();
  const phone = method === 'pairing-code' ? await askPhoneNumber() : undefined;

  const install = await runQuietChild('whatsapp-install', 'bash', ['setup/add-whatsapp.sh'], {
    running: 'Installing the WhatsApp adapter…',
    done: 'WhatsApp adapter installed.',
    skipped: 'WhatsApp adapter already installed.',
  });
  if (!install.ok) {
    return await fail(
      'whatsapp-install',
      "Couldn't install the WhatsApp adapter.",
      'See logs/setup-steps/ for details, then retry setup.',
    );
  }

  const auth = await runWhatsAppAuth(method, phone);
  if (!auth.ok) {
    const reason = auth.terminal?.fields.ERROR ?? 'unknown';
    return await fail(
      'whatsapp-auth',
      `WhatsApp authentication failed (${reason}).`,
      reason === 'qr_timeout' || reason === 'timeout'
        ? 'The code expired. Re-run setup to get a fresh one.'
        : 'Re-run setup to try again.',
    );
  }

  const botPhone = readAuthedPhone();
  if (!botPhone) {
    return await fail(
      'whatsapp-auth',
      "Authenticated but couldn't read your WhatsApp number from the saved credentials.",
      'Re-run setup to try again.',
    );
  }

  const chatPhone = await askChatPhone(botPhone);
  const isDedicated = chatPhone !== botPhone;
  if (isDedicated) {
    const ownNumber = await runQuietChild(
      'whatsapp-own-number',
      'pnpm',
      [
        'exec',
        'tsx',
        'scripts/channel-state-maintenance.ts',
        '--project-root',
        process.cwd(),
        '--operation',
        'whatsapp-own-number',
      ],
      {
        running: 'Switching WhatsApp to dedicated-number mode…',
        done: 'Dedicated-number mode enabled.',
      },
    );
    if (!ownNumber.ok) {
      return await fail(
        'whatsapp-own-number',
        "Couldn't enable dedicated-number mode.",
        'The protected maintenance helper did not update the Host configuration.',
      );
    }
  }

  const role = await askOperatorRole('WhatsApp');
  setupLog.userInput('whatsapp_role', role);

  const agentName = await resolveAgentName();

  const platformId = `${chatPhone}@s.whatsapp.net`;

  const init = await runQuietChild(
    'init-first-agent',
    'pnpm',
    [
      'exec',
      'tsx',
      'scripts/init-first-agent.ts',
      '--channel',
      'whatsapp',
      '--user-id',
      platformId,
      '--platform-id',
      platformId,
      '--display-name',
      displayName,
      '--agent-name',
      agentName,
      '--role',
      role,
    ],
    {
      running: `Connecting ${agentName} to WhatsApp…`,
      done: isDedicated
        ? `${agentName} is ready. Check WhatsApp for a welcome message.`
        : `${agentName} is ready. Look in your "You" chat on WhatsApp for the welcome.`,
    },
    {
      extraFields: {
        CHANNEL: 'whatsapp',
        AGENT_NAME: agentName,
        PLATFORM_ID: platformId,
        MODE: isDedicated ? 'dedicated' : 'shared',
        ROLE: role,
      },
    },
  );
  if (!init.ok) {
    return await fail(
      'init-first-agent',
      `Couldn't finish connecting ${agentName}.`,
      'You can retry later with `/manage-channels`.',
    );
  }
}

async function askAuthMethod(): Promise<AuthMethod> {
  const choice = ensureAnswer(
    await p.select({
      message: 'How would you like to authenticate with WhatsApp?',
      options: [
        {
          value: 'qr',
          label: 'Scan a QR code in this terminal',
          hint: 'recommended',
        },
        {
          value: 'pairing-code',
          label: 'Enter a pairing code on your phone',
          hint: 'no camera needed',
        },
      ],
    }),
  ) as AuthMethod;
  setupLog.userInput('whatsapp_auth_method', choice);
  return choice;
}

async function askPhoneNumber(): Promise<string> {
  p.note(
    [
      'Enter your phone number the way WhatsApp expects it:',
      '',
      '  • Digits only — no +, spaces, or dashes',
      '  • Country code first, then the rest of the number',
      '',
      k.dim('Example: 14155551234 (country code 1, then 4155551234)'),
    ].join('\n'),
    'Your phone number',
  );
  const answer = ensureAnswer(
    await p.text({
      message: 'Phone number',
      validate: (v) => {
        const t = (v ?? '').trim();
        if (!t) return 'Phone number is required';
        if (!/^\d{8,15}$/.test(t)) {
          return "That doesn't look right. Digits only, country code included.";
        }
        return undefined;
      },
    }),
  );
  const phone = (answer as string).trim();
  setupLog.userInput('whatsapp_phone', phone);
  return phone;
}

async function runWhatsAppAuth(
  method: AuthMethod,
  phone: string | undefined,
): Promise<StepResult & { rawLog: string; durationMs: number }> {
  const rawLog = setupLog.stepRawLog('whatsapp-auth');
  const start = Date.now();
  const s = p.spinner();
  s.start('Starting WhatsApp authentication…');
  let spinnerActive = true;

  const stopSpinner = (msg: string, failed = false) => {
    if (spinnerActive) {
      if (failed) stopFailed(s, msg);
      else s.stop(msg);
      spinnerActive = false;
    }
  };

  let qrLinesPrinted = 0;

  const extra =
    method === 'pairing-code' && phone ? ['--method', 'pairing-code', '--phone', phone] : ['--method', 'qr'];

  const result = await spawnStatusCommand(
    'pnpm',
    [
      'exec',
      'tsx',
      'scripts/channel-state-maintenance.ts',
      '--project-root',
      process.cwd(),
      '--operation',
      'whatsapp-auth',
      '--',
      ...extra,
    ],
    'whatsapp-auth',
    (block: Block) => {
      if (block.type === 'WHATSAPP_AUTH_QR') {
        const qr = block.fields.QR ?? '';
        if (!qr) return;
        void renderQr(qr).then((lines) => {
          if (qrLinesPrinted === 0) {
            stopSpinner('QR code ready — scan with WhatsApp.');
          } else {
            // Cursor up N lines + clear from there to end of screen. Wipes
            // the previous QR + caption so the new one renders in place.
            process.stdout.write(`\x1b[${qrLinesPrinted}A\x1b[0J`);
          }
          process.stdout.write(lines.join('\n') + '\n');
          qrLinesPrinted = lines.length;
        });
      } else if (block.type === 'WHATSAPP_AUTH_PAIRING_CODE') {
        const code = block.fields.CODE ?? '????';
        stopSpinner('Your pairing code is ready.');
        p.note(formatPairingCard(code), 'Pairing code');
        s.start('Waiting for you to enter the code…');
        spinnerActive = true;
      } else if (block.type === 'WHATSAPP_AUTH') {
        const status = block.fields.STATUS;
        if (status === 'skipped') {
          stopSpinner('WhatsApp is already authenticated.');
        } else if (status === 'success') {
          if (qrLinesPrinted > 0) {
            process.stdout.write(`\x1b[${qrLinesPrinted}A\x1b[0J`);
            qrLinesPrinted = 0;
          }
          if (spinnerActive) {
            stopSpinner('WhatsApp linked.');
          } else {
            p.log.success('WhatsApp linked.');
          }
        } else if (status === 'failed') {
          if (qrLinesPrinted > 0) {
            process.stdout.write(`\x1b[${qrLinesPrinted}A\x1b[0J`);
            qrLinesPrinted = 0;
          }
          const err = block.fields.ERROR ?? 'unknown';
          if (spinnerActive) {
            stopSpinner(`Authentication failed: ${err}`, true);
          } else {
            p.log.error(`Authentication failed: ${err}`);
          }
        }
      }
    },
    rawLog,
  );
  const durationMs = Date.now() - start;

  if (spinnerActive) {
    stopSpinner(result.ok ? 'Done.' : 'Authentication ended unexpectedly.', !result.ok);
    if (!result.ok) dumpTranscriptOnFailure(result.transcript);
  }

  writeStepEntry('whatsapp-auth', result, durationMs, rawLog);
  return { ...result, rawLog, durationMs };
}

async function renderQr(qr: string): Promise<string[]> {
  try {
    const qrcodeModule = 'qrcode';
    const QRCode = (await import(qrcodeModule)) as {
      toString: (text: string, opts: { type: string; small: boolean }) => Promise<string>;
    };
    const qrText = await QRCode.toString(qr, { type: 'terminal', small: true });
    const caption = k.dim('   Open WhatsApp → Settings → Linked Devices → Link a Device → scan.');
    return [...qrText.trimEnd().split('\n'), '', caption];
  } catch {
    return ['QR code (raw): ' + qr];
  }
}

function formatPairingCard(code: string): string {
  const spaced = code.split('').join('  ');
  return [
    '',
    `   ${brandBold(spaced)}`,
    '',
    k.dim('   Open WhatsApp → Settings → Linked Devices → Link a Device'),
    k.dim('   → "Link with phone number instead" → enter this code.'),
    k.dim('   It expires in ~60 seconds.'),
  ].join('\n');
}

/**
 * Pull the authenticated WhatsApp phone out of store/auth/creds.json.
 * `creds.me.id` looks like `14155551234:<device>@s.whatsapp.net` — we want
 * just the leading digit run.
 */
function readAuthedPhone(): string {
  try {
    const raw = fs.readFileSync(AUTH_CREDS_PATH, 'utf-8');
    const creds = JSON.parse(raw) as { me?: { id?: string } };
    const id = creds.me?.id;
    if (!id) return '';
    return id.split(':')[0].split('@')[0];
  } catch {
    return '';
  }
}

async function askChatPhone(authedPhone: string): Promise<string> {
  p.note(
    [
      `Authenticated with ${k.cyan('+' + authedPhone)}.`,
      '',
      "What's the phone number you'll chat with your agent from?",
      '',
      k.dim(
        'Same number = messages will land in your "You" / self-chat on WhatsApp\n' +
          "(you won't be able to reply to yourself — use a different number for a\n" +
          'two-way chat).',
      ),
    ].join('\n'),
    'Your chat number',
  );
  const answer = ensureAnswer(
    await p.text({
      message: 'Your personal phone number',
      placeholder: authedPhone,
      defaultValue: authedPhone,
      validate: (v) => {
        const t = (v ?? authedPhone).trim();
        if (!/^\d{8,15}$/.test(t)) {
          return 'Digits only, country code included.';
        }
        return undefined;
      },
    }),
  );
  const phone = ((answer as string) || authedPhone).trim();
  setupLog.userInput('whatsapp_chat_phone', phone);
  return phone;
}

async function resolveAgentName(): Promise<string> {
  const preset = process.env.NANOCLAW_AGENT_NAME?.trim();
  if (preset) {
    setupLog.userInput('agent_name', preset);
    return preset;
  }
  const answer = ensureAnswer(
    await p.text({
      message: 'What should your assistant be called?',
      placeholder: DEFAULT_AGENT_NAME,
      defaultValue: DEFAULT_AGENT_NAME,
    }),
  );
  const value = (answer as string).trim() || DEFAULT_AGENT_NAME;
  setupLog.userInput('agent_name', value);
  return value;
}
