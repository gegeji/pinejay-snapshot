import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

describe('base image build runtime defaults', () => {
  it.each([
    ['Linux', '', 'docker'],
    ['Darwin', '', 'container'],
    ['Linux', 'custom-builder', 'custom-builder'],
  ])('%s with override %s uses %s', (platform, override, expected) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-build-script-'));
    try {
      fs.copyFileSync(path.resolve('container/build.sh'), path.join(root, 'build.sh'));
      fs.writeFileSync(path.join(root, 'uname'), `#!/bin/sh\necho '${platform}'\n`, { mode: 0o755 });
      for (const runtime of ['docker', 'container', 'custom-builder']) {
        fs.writeFileSync(path.join(root, runtime), '#!/bin/sh\nprintf "%s\\n" "$0" "$@" > "$BUILD_CAPTURE"\n', {
          mode: 0o755,
        });
      }
      execFileSync('bash', [path.join(root, 'build.sh')], {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          CONTAINER_RUNTIME: override,
          INSTALL_CJK_FONTS: 'false',
          BUILD_CAPTURE: path.join(root, 'capture'),
        },
      });
      expect(fs.readFileSync(path.join(root, 'capture'), 'utf8').split('\n')).toEqual([
        path.join(root, expected),
        'build',
        '-t',
        'nanoclaw-agent:latest',
        '.',
        '',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
