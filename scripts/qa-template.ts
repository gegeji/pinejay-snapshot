#!/usr/bin/env tsx
import { closeDb } from '../src/shared/db/index.js';
import { hostInstall } from '../src/shared/extension-host/host-install.js';
import { createQaTemplateInstance, type QaTemplateKind } from '../src/extensions/qa-template/create.js';
import { qaTemplateHost } from '../src/extensions/qa-template/host-context.js';
import { learningInstall } from '../src/extensions/learning/host-context.js';
import { openCentralDb } from './lib/central-db.js';

const USAGE =
  'Usage: pnpm qa-template create --kind <book|generic|course> --thread telegram:-100...:388 --name "<topic name>"';

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command !== 'create') {
    throw new Error(USAGE);
  }

  const thread = valueAfter(args, '--thread');
  if (!thread) throw new Error(`--thread is required\n${USAGE}`);

  qaTemplateHost.set(hostInstall);
  learningInstall.set(hostInstall);
  openCentralDb();
  try {
    const result = createQaTemplateInstance({
      kind: (valueAfter(args, '--kind') as QaTemplateKind | undefined) ?? 'book',
      name: valueAfter(args, '--name'),
      slug: valueAfter(args, '--slug'),
      thread,
    });

    console.log(JSON.stringify(result, null, 2));
  } finally {
    closeDb();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
