import { randomUUID } from 'crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'url';

import { formatResponse } from '../core/cli/format.js';
import { splitNclArgv, type RequestFrame } from '../shared/contracts/shared/ncl-frame.js';
import { DATA_DIR } from '../shared/config.js';
import { cliSocketPath, SocketTransport } from '../core/cli/socket-client.js';
import type { Transport } from '../core/cli/transport.js';
import { formatTransportError } from '../core/cli/transport-errors.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    printUsage();
    process.exit(0);
  }

  const { command, args, json } = parseArgv(argv);
  loadApiKeyFile(command, args);
  const req: RequestFrame = { id: randomUUID(), command, args };
  const transport: Transport = pickTransport();

  let res;
  try {
    res = await transport.sendFrame(req);
  } catch (e) {
    process.stderr.write(formatTransportError(e));
    process.exit(2);
  }

  process.stdout.write(formatResponse(res, json ? 'json' : 'human'));
  process.exit(res.ok ? 0 : 1);
}

function pickTransport(): Transport {
  return new SocketTransport(cliSocketPath(DATA_DIR));
}

export function loadApiKeyFile(command: string, args: Record<string, unknown>): void {
  if (command !== 'api-configure') return;
  if (args['api-key'] !== undefined || args.api_key !== undefined)
    throw new Error('Use --key-file instead of putting a secret in command arguments');
  const file = args['key-file'] ?? args.key_file;
  if (file === undefined) return;
  if (typeof file !== 'string') throw new Error('--key-file requires a path');
  args.api_key = fs.readFileSync(file, 'utf8').trim();
  delete args['key-file'];
  delete args.key_file;
}

export function parseArgv(argv: string[]): {
  command: string;
  args: Record<string, unknown>;
  json: boolean;
} {
  const { positional, args, json } = splitNclArgv(argv);

  if (positional.length === 0) {
    process.stderr.write('ncl: missing command\n');
    printUsage();
    process.exit(2);
  }

  const command = positional.join('-');

  return { command, args, json };
}

function printUsage(): void {
  process.stdout.write(
    [
      'Usage: ncl <resource> <verb> [target] [--key value ...] [--json]',
      '',
      'Run `ncl help` to list available resources and commands.',
      '',
    ].join('\n'),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`ncl: unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  });
}
