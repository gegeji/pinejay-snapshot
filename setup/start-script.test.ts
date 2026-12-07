import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, 'utf8');
  fs.chmodSync(filePath, 0o755);
}

function copyStartScript(projectRoot: string): void {
  fs.copyFileSync(path.resolve('start.sh'), path.join(projectRoot, 'start.sh'));
  fs.chmodSync(path.join(projectRoot, 'start.sh'), 0o755);
  fs.mkdirSync(path.join(projectRoot, 'scripts', 'lib'), { recursive: true });
  for (const lib of ['state-root.sh', 'systemd-user-bus.sh']) {
    fs.copyFileSync(path.resolve('scripts/lib', lib), path.join(projectRoot, 'scripts', 'lib', lib));
  }
  fs.mkdirSync(path.join(projectRoot, 'dist', 'host-runtime'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'dist', 'host-lifecycle'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'data', 'install-id'), '718112d3-78ab-4f5e-8d1a-138d2f5615f0\n', 'utf8');
  fs.writeFileSync(path.join(projectRoot, 'dist', 'index.js'), '', 'utf8');
  fs.writeFileSync(path.join(projectRoot, 'dist', 'host-runtime', 'control-cli.js'), '', 'utf8');
  fs.writeFileSync(path.join(projectRoot, 'dist', 'host-lifecycle', 'supervisor-preflight.js'), '', 'utf8');
}

describe('start.sh', () => {
  it('does not spawn a second host when a foreign process owns the credential proxy port', () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-start-test-'));
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-home-test-'));
    const binDir = path.join(projectRoot, 'fake-bin');
    const nohupMarker = path.join(projectRoot, 'nohup-called');
    fs.mkdirSync(binDir);
    copyStartScript(projectRoot);

    writeExecutable(
      path.join(binDir, 'lsof'),
      `#!/bin/sh
if [ "$1" = "-nP" ] && { [ "$2" = "-tiTCP:4321" ] || [ "$2" = "-tiTCP:4322" ]; } && [ "$3" = "-sTCP:LISTEN" ]; then
  echo 4242
  exit 0
fi
exit 1
`,
    );
    const fakeNode = path.join(binDir, 'node');
    writeExecutable(
      fakeNode,
      `#!/bin/sh
if [ "\${1:-}" = "--version" ]; then
  echo v24.12.0
  exit 0
fi
if [ "\${1:-}" = "${path.join(projectRoot, 'dist', 'host-runtime', 'control-cli.js')}" ]; then
  case "\${2:-}" in
    acquire-lifecycle-operation)
      printf '%s\n' 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      ;;
    release-lifecycle-operation)
      ;;
    status)
      exit 10
      ;;
  esac
  exit 0
fi
if [ "\${1:-}" = "${path.join(projectRoot, 'dist', 'host-lifecycle', 'supervisor-preflight.js')}" ]; then
  case " $* " in
    *" --print-launchd-label "*) printf '%s\n' 'com.pinejay.718112d3-78ab-4f5e-8d1a-138d2f5615f0' ;;
    *" --print-start-state "*) printf '%s\n' '718112d3-78ab-4f5e-8d1a-138d2f5615f0:none:0' ;;
  esac
  exit 0
fi
if [ "\${2:-}" = "status" ]; then
  exit 10
fi
touch ${JSON.stringify(nohupMarker)}
exit 0
`,
    );
    writeExecutable(
      path.join(binDir, 'nohup'),
      `#!/bin/sh
touch ${JSON.stringify(nohupMarker)}
exit 0
`,
    );

    const result = spawnSync('/bin/sh', [path.join(projectRoot, 'start.sh')], {
      cwd: projectRoot,
      env: {
        ...process.env,
        CREDENTIAL_PROXY_PORT: '4321',
        NANOCLAW_RUNTIME_BOARD_PORT: '4322',
        HOME: homeDir,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        NODE: fakeNode,
      },
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Port 4321 is occupied by another process');
    expect(result.stderr).toContain('PID: 4242');
    expect(fs.existsSync(nohupMarker)).toBe(false);
  });
});
