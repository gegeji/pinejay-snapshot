import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..', '..', '..');

const forbiddenHostBypasses = [
  /launchctl[^\n]*com\.nanoclaw(?!\.statusbar)/,
  /systemctl[^\n]*\bnanoclaw\b/,
  /pkill[^\n]*(?:NanoClaw|dist\/index)/,
  /lsof[^\n]*\|[^\n]*\bkill\b/,
  /nohup[^\n]*node[^\n]*dist\/index\.js/,
  /(?:^|\s)node\s+dist\/index\.js/,
  /rm\s+-rf\s+(?:data|store)\//,
  /pnpm run dev/,
];

describe('Host lifecycle instructions', () => {
  it('keeps the shipped migration instructions away from destructive resets', () => {
    const offenders: string[] = [];
    for (const relativePath of ['setup/migrate.ts', 'setup/migrate/guide-compose.ts']) {
      const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
      if (/git reset --hard/.test(source)) offenders.push(`${relativePath}: raw reset guidance`);
    }

    expect(offenders).toEqual([]);
  });

  it('gives operational scripts an explicit canonical recovery command', () => {
    const expected = new Map([
      ['scripts/chat.ts', 'bash stop.sh && bash start.sh'],
      ['scripts/seed-discord.ts', 'pnpm workflow deploy'],
      ['src/shared/workflow/backup.ts', 'bash stop.sh && bash start.sh'],
    ]);

    for (const [relativePath, command] of expected) {
      const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
      expect(source, relativePath).toContain('codeRoot');
      expect(source, relativePath).toContain(command);
      for (const pattern of forbiddenHostBypasses) {
        expect(source, `${relativePath}: ${pattern.source}`).not.toMatch(pattern);
      }
    }
  });
});
