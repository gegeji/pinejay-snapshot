import { execFile } from 'node:child_process';

import { nmemBin, nmemCliEnv } from '../nmem/nmem-cli.js';
import { classifyNmemPushFailure } from '../nmem/nmem-export.js';
import { nmemSettings } from '../nmem/host-context.js';
import { WIKI_MEMORY_SOURCE, WikiMemoryCliError, type WikiMemoryCli } from './writeback.js';

const CLI_TIMEOUT_MS = 60_000;

function run(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...nmemSettings.get().processEnv(), ...nmemCliEnv() };
    delete env.NMEM_SPACE;
    const child = execFile(
      nmemBin(),
      ['--json', ...args],
      {
        env,
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        const failure = classifyNmemPushFailure(Object.assign(err, { stderr }));
        reject(new WikiMemoryCliError(failure.evidence.error, failure.kind === 'missing-cli'));
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input ?? '');
  });
}

function labelsOf(raw: unknown): string[] {
  const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
  const memory = record(raw).memory ? record(record(raw).memory) : record(raw);
  if (!Array.isArray(memory.labels)) return [];
  return memory.labels
    .map((label) => (typeof label === 'string' ? label : record(label).name))
    .filter((label): label is string => typeof label === 'string' && label.length > 0);
}

export const nmemWikiMemoryCli: WikiMemoryCli = {
  available() {
    try {
      nmemCliEnv();
      return true;
    } catch {
      return false;
    }
  },
  async show(memoryId) {
    let stdout: string;
    try {
      stdout = await run(['memories', 'show', memoryId]);
    } catch (err) {
      if (err instanceof WikiMemoryCliError && /\b404\b/.test(err.message)) return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new WikiMemoryCliError('nmem memories show did not answer JSON');
    }
    return { labels: labelsOf(parsed) };
  },
  async upsert({ memoryId, title, content, labels }) {
    const args = ['memories', 'add', '--stdin', '--id', memoryId, '-t', title, '-s', WIKI_MEMORY_SOURCE];
    for (const label of labels) args.push('-l', label);
    await run(args, content);
  },
  async remove(memoryId) {
    await run(['memories', 'delete', '--force', memoryId]);
  },
};
