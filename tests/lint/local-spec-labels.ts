import { describe, expect, it } from 'vitest';
import { relative } from 'node:path';

import { commentFragments, listSourceFiles, sourceFragments } from './source-comments.js';

const ROOTS = ['src', 'web/src', 'container/agent-runner/src', 'tests'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.css']);

const LOCAL_LABELS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'local section', pattern: /§(?:[A-Z]?\d|[A-Z])/ },
  {
    kind: 'local decision',
    pattern: /\b(?:D-(?:(?:S\d+|[A-Z]+)-)?(?:\d+|[ivx]+)|SD-\d+|WP-\d+|P-\d+|EN-\d+|F-\d+)\b/i,
  },
  { kind: 'implementation sub-spec', pattern: /\bsub-(?:spec(?:\s+[A-Z])?|S?\d+)(?![A-Za-z])/i },
];

function isExternalStandardCitation(text: string): boolean {
  return /\bRFC\s+\d+\b.*§/i.test(text);
}

export function describeLocalSpecLabelRules(): void {
  describe('source comments use durable design language', () => {
    it('rejects local spec outline labels in comments and test titles', { timeout: 60_000 }, () => {
      const violations: string[] = [];

      for (const root of ROOTS) {
        for (const file of listSourceFiles(root, SOURCE_EXTENSIONS)) {
          for (const fragment of sourceFragments(file)) {
            for (const { kind, pattern } of LOCAL_LABELS) {
              if (!pattern.test(fragment.text)) continue;
              if (kind === 'local section' && isExternalStandardCitation(fragment.text)) continue;
              violations.push(`${relative(process.cwd(), file)}:${fragment.line}: ${kind}: ${fragment.text.trim()}`);
            }
          }
        }
      }

      expect(
        violations,
        `Local spec labels are ambiguous outside their document. Explain the invariant in words; when provenance matters, name the owning module or record it in architecture/ownership.json instead.\n${violations.join('\n')}`,
      ).toEqual([]);
    });

    it('keeps finding comments after a template literal with a substitution', () => {
      const source = [
        '// before',
        'const label = `kb: auto-batch (${count} file${count === 1 ? "" : "s"})`;',
        '// after',
        'const re = /a\\/b/.test(label) ? 1 / 2 : 3;',
        '// last',
      ].join('\n');

      expect(commentFragments(source, 'sample.ts').map((fragment) => fragment.text)).toEqual([
        '// before',
        '// after',
        '// last',
      ]);
    });
  });
}
