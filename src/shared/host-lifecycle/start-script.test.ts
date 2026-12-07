import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let configRoot: string;
const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const LAUNCHD_LABEL = `com.nanoclaw.${INSTALL_ID}`;
const UNIT_NAME = `nanoclaw-${INSTALL_ID}.service`;

const TEST_TIMEOUT_MS = 30_000;
const HOST_TEARDOWN_MS = 5_000;
const SCRIPT_KILL_MS = TEST_TIMEOUT_MS - 2 * HOST_TEARDOWN_MS;
vi.setConfig({ testTimeout: TEST_TIMEOUT_MS });

function executable(filePath: string, body: string): void {
  writeFileSync(filePath, `#!/bin/sh\n${body}\n`);
  chmodSync(filePath, 0o755);
}

function fullCommandLog(): string[] {
  try {
    return readFileSync(join(root, 'control.log'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function commandLog(): string[] {
  return fullCommandLog().filter(
    (line) => !line.startsWith('acquire-lifecycle-operation:') && !line.startsWith('release-lifecycle-operation:'),
  );
}

function lifecycleCommandLog(): string[] {
  return fullCommandLog().filter(
    (line) => line.startsWith('acquire-lifecycle-operation:') || line.startsWith('release-lifecycle-operation:'),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nanoclaw-control-script-'));
  configRoot = mkdtempSync(join(tmpdir(), 'nanoclaw-control-config-'));
  mkdirSync(join(root, 'dist', 'host-runtime'), { recursive: true });
  mkdirSync(join(root, 'dist', 'host-lifecycle'), { recursive: true });
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'fake-bin'));
  writeFileSync(join(root, 'dist', 'index.js'), '// fake host entry');
  writeFileSync(join(root, 'dist', 'host-runtime', 'control-cli.js'), '// fake control entry');
  writeFileSync(join(root, 'dist', 'host-lifecycle', 'supervisor-preflight.js'), '// fake supervisor preflight');
  writeFileSync(join(root, 'data', 'install-id'), `${INSTALL_ID}\n`);
  copyFileSync(join(process.cwd(), 'start.sh'), join(root, 'start.sh'));
  copyFileSync(join(process.cwd(), 'stop.sh'), join(root, 'stop.sh'));
  mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
  for (const lib of ['state-root.sh', 'systemd-user-bus.sh']) {
    copyFileSync(join(process.cwd(), 'scripts/lib', lib), join(root, 'scripts', 'lib', lib));
  }
  chmodSync(join(root, 'start.sh'), 0o755);
  chmodSync(join(root, 'stop.sh'), 0o755);

  executable(join(root, 'fake-bin', 'uname'), 'echo "${FAKE_UNAME:-Linux}"');
  executable(
    join(root, 'fake-bin', 'lsof'),
    `if [ -n "\${FAKE_FOREIGN_PORT_PID:-}" ]; then
      echo "$FAKE_FOREIGN_PORT_PID"
      exit 0
    fi
    exit 1`,
  );
  executable(
    join(root, 'fake-bin', 'launchctl'),
    `case "$1" in
      print)
        case "$2" in
          */com.nanoclaw)
            if [ "\${FAKE_LEGACY_LAUNCHD_LOADED:-0}" = 1 ]; then exit 0; fi
            if [ -n "\${FAKE_LEGACY_LAUNCHD_STATUS:-}" ]; then exit "$FAKE_LEGACY_LAUNCHD_STATUS"; fi
            exit 113
            ;;
        esac
        echo "print:$2" >> "$FAKE_LAUNCHD_LOG"
        if [ -n "\${FAKE_SCOPED_LAUNCHD_STATUS:-}" ]; then exit "$FAKE_SCOPED_LAUNCHD_STATUS"; fi
        if [ -f "$FAKE_LAUNCHD_STATE" ]; then
          printf 'path = %s\nprogram = %s\narguments = {\n  %s\n  %s\n}\nworking directory = %s\nNANOCLAW_INSTALL_ID => %s\nNANOCLAW_SUPERVISOR_CONTRACT => stage4e-v2\n' \
            "$FAKE_PLIST" "$FAKE_NODE" "$FAKE_NODE" "$FAKE_ENTRY" \
            "\${FAKE_LAUNCHD_PROJECT_ROOT:-$FAKE_PROJECT_ROOT}" "$FAKE_INSTALL_ID"
          exit 0
        fi
        exit 113
        ;;
      bootstrap)
        echo "bootstrap:$2:$3" >> "$FAKE_LAUNCHD_LOG"
        touch "$FAKE_LAUNCHD_STATE"
        exit "\${FAKE_LAUNCHD_START_STATUS:-0}"
        ;;
      kickstart)
        echo "kickstart:$2" >> "$FAKE_LAUNCHD_LOG"
        exit "\${FAKE_LAUNCHD_START_STATUS:-0}"
        ;;
      bootout)
        echo "bootout:$2" >> "$FAKE_LAUNCHD_LOG"
        rm -f "$FAKE_LAUNCHD_STATE"
        ;;
    esac`,
  );
  executable(
    join(root, 'fake-bin', 'plutil'),
    `case "$2" in
      ProgramArguments.0) printf '%s\n' "$FAKE_NODE" ;;
      ProgramArguments.1) printf '%s\n' "$FAKE_ENTRY" ;;
      WorkingDirectory) printf '%s\n' "$FAKE_PROJECT_ROOT" ;;
      KeepAlive.SuccessfulExit) printf '%s\n' false ;;
      Label) printf '%s\n' "$FAKE_LAUNCHD_LABEL" ;;
      EnvironmentVariables.NANOCLAW_INSTALL_ID) printf '%s\n' "$FAKE_INSTALL_ID" ;;
      EnvironmentVariables.NANOCLAW_SUPERVISOR_CONTRACT) printf '%s\n' stage4e-v2 ;;
      *) exit 1 ;;
    esac`,
  );
  executable(
    join(root, 'fake-bin', 'systemctl'),
    `printf '%s\n' "$*" >> "$FAKE_SYSTEMD_LOG"
    case "$*" in
      *"--property=LoadState --value")
        case "$*" in
          *"show nanoclaw.service "*) echo "\${FAKE_LEGACY_LOAD_STATE:-not-found}"; exit 0 ;;
        esac
        case "$*" in
          --user*)
            if [ -n "\${FAKE_USER_LOAD_STATE:-}" ]; then
              echo "$FAKE_USER_LOAD_STATE"
            elif [ -f "$FAKE_USER_UNIT" ]; then
              echo loaded
            else
              echo not-found
            fi
            ;;
          *) echo not-found ;;
        esac
        ;;
      *"--property=FragmentPath --value") printf '%s\n' "\${FAKE_FRAGMENT_PATH:-$FAKE_USER_UNIT}" ;;
      *"--property=ExecStart --value") printf '{ path = %s ; argv[] = { %s ; }; }\n' "$FAKE_NODE" "\${FAKE_EXEC_ENTRY:-$FAKE_ENTRY}" ;;
      *"--property=WorkingDirectory --value") printf '%s\n' "\${FAKE_WORKING_DIRECTORY:-$FAKE_PROJECT_ROOT}" ;;
      *"--property=Restart --value") printf '%s\n' "\${FAKE_RESTART_POLICY:-on-failure}" ;;
      *"--property=Environment --value") printf 'NANOCLAW_INSTALL_ID=%s NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2\n' "$FAKE_INSTALL_ID" ;;
    esac
    case " $* " in
      *" stop "*) exit "\${FAKE_SYSTEMD_STOP_STATUS:-0}" ;;
      *" start "*) exit "\${FAKE_SYSTEMD_START_STATUS:-\${FAKE_SYSTEMD_STATUS:-0}}" ;;
    esac
    exit "\${FAKE_SYSTEMD_STATUS:-0}"`,
  );
  executable(
    join(root, 'fake-bin', 'pnpm'),
    `printf '%s\n' "$*" >> "$FAKE_PNPM_LOG"
    case " $* " in
      *" --scoped-supervisors "*) exit "\${FAKE_PNPM_ROLLBACK_STATUS:-\${FAKE_PNPM_STATUS:-0}}" ;;
    esac
    exit "\${FAKE_PNPM_STATUS:-0}"`,
  );

  executable(
    join(root, 'fake-node'),
    `if [ "\${1:-}" = "--version" ]; then
      echo v24.12.0
      exit 0
    fi
    if [ "\${1:-}" = "$FAKE_CONTROL" ]; then
      command="\${2:-}"
      printf '%s:%s\\n' "$command" "$*" >> "$FAKE_CONTROL_LOG"
      case "$command" in
        acquire-lifecycle-operation)
          if [ "\${FAKE_LIFECYCLE_ACQUIRE_STATUS:-0}" -ne 0 ]; then exit "$FAKE_LIFECYCLE_ACQUIRE_STATUS"; fi
          printf '%s\n' "\${FAKE_LIFECYCLE_TRANSACTION_TOKEN:-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb}"
          exit 0
          ;;
        release-lifecycle-operation) exit "\${FAKE_LIFECYCLE_RELEASE_STATUS:-0}" ;;
        status)
          COUNT=0
          if [ -f "$FAKE_STATUS_COUNT_FILE" ]; then COUNT=$(cat "$FAKE_STATUS_COUNT_FILE"); fi
          COUNT=$((COUNT + 1))
          printf '%s\n' "$COUNT" > "$FAKE_STATUS_COUNT_FILE"
          STATUS_CODE=$(printf '%s\n' "\${FAKE_STATUS_CODES:-\${FAKE_STATUS_CODE:-10}}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          exit "$STATUS_CODE"
          ;;
        wait-ready)
          COUNT=0
          if [ -f "$FAKE_WAIT_COUNT_FILE" ]; then COUNT=$(cat "$FAKE_WAIT_COUNT_FILE"); fi
          COUNT=$((COUNT + 1))
          printf '%s\n' "$COUNT" > "$FAKE_WAIT_COUNT_FILE"
          EXPECTED_PID=''
          PREVIOUS=''
          for ARG in "$@"; do
            if [ "$PREVIOUS" = '--expected-pid' ]; then EXPECTED_PID="$ARG"; break; fi
            PREVIOUS="$ARG"
          done
          if [ -n "\${FAKE_OWNER_PID:-}" ] && [ -n "$EXPECTED_PID" ] && [ "$EXPECTED_PID" != "$FAKE_OWNER_PID" ]; then
            exit 4
          fi
          sleep "\${FAKE_WAIT_DELAY:-0}"
          if [ -n "\${FAKE_INSTALL_ID_DURING_WAIT:-}" ]; then
            printf '%s\n' "$FAKE_INSTALL_ID_DURING_WAIT" > "$FAKE_INSTALL_ID_FILE"
          fi
          WAIT_STATUS=$(printf '%s\n' "\${FAKE_WAIT_STATUSES:-\${FAKE_WAIT_STATUS:-0}}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          exit "$WAIT_STATUS"
          ;;
        stop-host|stop-bound-host)
          EXPECTED_PID=''
          EXPECTED_INSTALL_ID=''
          PREVIOUS=''
          for ARG in "$@"; do
            if [ "$PREVIOUS" = '--expected-pid' ]; then EXPECTED_PID="$ARG"; fi
            if [ "$PREVIOUS" = '--expected-install-id' ]; then EXPECTED_INSTALL_ID="$ARG"; fi
            PREVIOUS="$ARG"
          done
          if [ "\${FAKE_STOP_STATUS:-0}" -ne 0 ]; then exit "$FAKE_STOP_STATUS"; fi
          if [ -n "$EXPECTED_PID" ]; then
            if [ "$EXPECTED_INSTALL_ID" != "$FAKE_INSTALL_ID" ]; then exit 4; fi
            kill -TERM "-$EXPECTED_PID" 2>/dev/null || kill -TERM "$EXPECTED_PID" 2>/dev/null || true
          fi
          if [ "$command" = stop-bound-host ] && [ -n "\${FAKE_INSTALL_ID_AFTER_STOP:-}" ]; then
            printf '%s\n' "$FAKE_INSTALL_ID_AFTER_STOP" > "$FAKE_INSTALL_ID_FILE"
          fi
          exit 0
          ;;
        stop-cancelled-host)
          if [ "\${FAKE_STOP_STATUS:-0}" -ne 0 ]; then exit "$FAKE_STOP_STATUS"; fi
          if [ -f "$FAKE_HOST_PID_FILE" ]; then
            STARTED_PID=$(cat "$FAKE_HOST_PID_FILE")
            kill -TERM "-$STARTED_PID" 2>/dev/null || kill -TERM "$STARTED_PID" 2>/dev/null || true
          fi
          exit 0
          ;;
        cancel-start) exit "\${FAKE_CANCEL_STATUS:-0}" ;;
        allow-start) exit "\${FAKE_ALLOW_STATUS:-0}" ;;
        cleanup-orphans) exit "\${FAKE_CLEANUP_STATUS:-0}" ;;
        verify-stopped) exit "\${FAKE_VERIFY_STATUS:-0}" ;;
        *) exit 2 ;;
      esac
    fi
    if [ "\${1:-}" = "$FAKE_SUPERVISOR_PREFLIGHT" ]; then
      printf '%s\n' "$*" >> "$FAKE_PREFLIGHT_LOG"
      case " $* " in
        *" --print-install-id "*)
          shift
          exec "$FAKE_REAL_TSX" "$FAKE_SUPERVISOR_SOURCE" "$@"
          ;;
      esac
      case " $* " in
        *" --print-launchd-label "*)
          printf '%s\n' "\${FAKE_LAUNCHD_LABEL:-com.nanoclaw.${INSTALL_ID}}"
          ;;
        *" --print-autostart-marker "*)
          if [ -n "\${FAKE_AUTOSTART_MARKER:-}" ]; then printf '%s\n' "$FAKE_AUTOSTART_MARKER"; fi
          ;;
        *" --print-start-state "*)
          COUNT=0
          if [ -f "$FAKE_PREFLIGHT_COUNT_FILE" ]; then COUNT=$(cat "$FAKE_PREFLIGHT_COUNT_FILE"); fi
          COUNT=$((COUNT + 1))
          printf '%s\n' "$COUNT" > "$FAKE_PREFLIGHT_COUNT_FILE"
          DECISION=$(printf '%s\n' "\${FAKE_START_DECISIONS:-\${FAKE_START_DECISION:-none}}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          MANAGER_PID=$(printf '%s\n' "\${FAKE_MANAGER_PIDS:-0}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          OBSERVED_INSTALL_ID=$(printf '%s\n' "\${FAKE_PREFLIGHT_INSTALL_IDS:-$FAKE_INSTALL_ID}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          printf '%s:%s:%s\n' "$OBSERVED_INSTALL_ID" "$DECISION" "$MANAGER_PID"
          ;;
        *" --print-cleanup-state "*)
          COUNT=0
          if [ -f "$FAKE_CLEANUP_PREFLIGHT_COUNT_FILE" ]; then COUNT=$(cat "$FAKE_CLEANUP_PREFLIGHT_COUNT_FILE"); fi
          COUNT=$((COUNT + 1))
          printf '%s\n' "$COUNT" > "$FAKE_CLEANUP_PREFLIGHT_COUNT_FILE"
          DECISION=$(printf '%s\n' "\${FAKE_CLEANUP_DECISIONS:-\${FAKE_CLEANUP_DECISION:-none}}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          MANAGER_PID=$(printf '%s\n' "\${FAKE_CLEANUP_MANAGER_PIDS:-0}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          RUNNING_COUNT=$(printf '%s\n' "\${FAKE_CLEANUP_RUNNING_MANAGER_COUNTS:-}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          if [ -z "$RUNNING_COUNT" ]; then
            if [ "$MANAGER_PID" -gt 0 ]; then RUNNING_COUNT=1; else RUNNING_COUNT=0; fi
          fi
          NON_QUIESCENT_COUNT=$(printf '%s\n' "\${FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS:-}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          if [ -z "$NON_QUIESCENT_COUNT" ]; then
            if [ "$RUNNING_COUNT" -gt 0 ]; then NON_QUIESCENT_COUNT=1; else NON_QUIESCENT_COUNT=0; fi
          fi
          ADDITIONAL_COUNT=$(printf '%s\n' "\${FAKE_CLEANUP_ADDITIONAL_SUPERVISOR_COUNTS:-0}" |
            awk -F, -v n="$COUNT" '{ if (n <= NF) print $n; else print $NF }')
          printf '%s:%s:%s:%s:%s:%s\n' "$FAKE_INSTALL_ID" "$DECISION" "$MANAGER_PID" "$RUNNING_COUNT" "$NON_QUIESCENT_COUNT" "$ADDITIONAL_COUNT"
          ;;
      esac
      exit "\${FAKE_SUPERVISOR_PREFLIGHT_STATUS:-0}"
    fi
    if [ "\${1:-}" = "$FAKE_ENTRY" ]; then
      echo $$ > "$FAKE_HOST_PID_FILE"
      printf '%s\n' "\${NANOCLAW_INSTALL_ID:-}" > "$FAKE_HOST_INSTALL_ID_FILE"
      touch "$FAKE_HOST_STARTED"
      trap 'exit 0' TERM INT
      sleep 30
      exit 0
    fi
    exit 2`,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(configRoot, { recursive: true, force: true });
});

function scriptEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    NANOCLAW_CONFIG_ROOT: configRoot,
    PATH: `${join(root, 'fake-bin')}:${process.env.PATH ?? ''}`,
    NODE: join(root, 'fake-node'),
    FAKE_CONTROL: join(root, 'dist', 'host-runtime', 'control-cli.js'),
    FAKE_SUPERVISOR_PREFLIGHT: join(root, 'dist', 'host-lifecycle', 'supervisor-preflight.js'),
    FAKE_ENTRY: join(root, 'dist', 'index.js'),
    FAKE_NODE: join(root, 'fake-node'),
    FAKE_PROJECT_ROOT: root,
    FAKE_INSTALL_ID: INSTALL_ID,
    FAKE_INSTALL_ID_FILE: join(root, 'data', 'install-id'),
    FAKE_LAUNCHD_LABEL: LAUNCHD_LABEL,
    FAKE_PLIST: join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
    FAKE_USER_UNIT: join(root, '.config', 'systemd', 'user', UNIT_NAME),
    FAKE_CONTROL_LOG: join(root, 'control.log'),
    FAKE_HOST_PID_FILE: join(root, 'host.pid'),
    FAKE_HOST_STARTED: join(root, 'host-started'),
    FAKE_HOST_INSTALL_ID_FILE: join(root, 'host-install-id'),
    FAKE_LAUNCHD_STATE: join(root, 'launchd-state'),
    FAKE_LAUNCHD_LOG: join(root, 'launchd.log'),
    FAKE_SYSTEMD_LOG: join(root, 'systemd.log'),
    FAKE_PNPM_LOG: join(root, 'pnpm.log'),
    FAKE_PREFLIGHT_COUNT_FILE: join(root, 'preflight-count'),
    FAKE_STATUS_COUNT_FILE: join(root, 'status-count'),
    FAKE_WAIT_COUNT_FILE: join(root, 'wait-count'),
    FAKE_CLEANUP_PREFLIGHT_COUNT_FILE: join(root, 'cleanup-preflight-count'),
    FAKE_PREFLIGHT_LOG: join(root, 'preflight.log'),
    FAKE_REAL_TSX: join(process.cwd(), 'node_modules', '.bin', 'tsx'),
    FAKE_SUPERVISOR_SOURCE: join(process.cwd(), 'src', 'host-lifecycle', 'supervisor-preflight.ts'),
    NANOCLAW_START_TIMEOUT_SECONDS: '3',
    ...extra,
  };
}

function runScript(name: 'start.sh' | 'stop.sh', extra: NodeJS.ProcessEnv = {}, args: string[] = []) {
  return spawnSync('sh', [join(root, name), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: SCRIPT_KILL_MS,
    env: scriptEnvironment(extra),
  });
}

function startedPid(result: ReturnType<typeof runScript>): number {
  return Number(result.stdout.match(/spawned \(PID: (\d+)\)/)?.[1]);
}

function terminateStartedHost(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    return;
  }
  const deadline = Date.now() + HOST_TEARDOWN_MS;
  while (groupAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`fake Host process group ${pid} did not exit`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('start.sh control contract', () => {
  it('starts the selected Pinejay label and uses its Mac log directory', () => {
    const label = `com.pinejay.${INSTALL_ID}`;
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${label}.plist`), '<plist/>');
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_LAUNCHD_LABEL: label,
      FAKE_START_DECISIONS: 'launchd-unloaded,launchd-unloaded,launchd-loaded,launchd-loaded',
      FAKE_MANAGER_PIDS: '0,0,4242,4242',
      NANOCLAW_FORCE_AUTOSTART: '1',
    });
    expect(result.status).toBe(0);
    const commands = readFileSync(join(root, 'launchd.log'), 'utf8');
    expect(commands).toContain(`${label}.plist`);
    expect(commands).toContain(`/${label}\n`);
    expect(commands).not.toContain('com.nanoclaw.');
    expect(existsSync(join(root, 'Library', 'Logs', 'Pinejay'))).toBe(true);
    expect(result.stdout).toContain(join(root, 'Library', 'Logs', 'Pinejay', 'pinejay.log'));
  });

  it('holds one lifecycle transaction across a mutating start and releases it on exit', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '0' });

    expect(result.status).toBe(0);
    expect(lifecycleCommandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'acquire-lifecycle-operation',
      'release-lifecycle-operation',
    ]);
    expect(fullCommandLog().at(0)).toContain('--operation start');
    expect(fullCommandLog().at(-1)).toContain('--transaction-token bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });

  it('fails before supervisor discovery when another lifecycle transaction owns the checkout', () => {
    const result = runScript('start.sh', { FAKE_LIFECYCLE_ACQUIRE_STATUS: '4' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Another NanoClaw start or stop transaction owns this checkout');
    expect(commandLog()).toEqual([]);
    expect(lifecycleCommandLog()).toHaveLength(1);
  });

  it.each([
    ['ready', '0', 0],
    ['starting', '11', 11],
    ['stopped', '10', 10],
  ])('reports %s without starting or waiting', (_state, controlStatus, expectedStatus) => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: controlStatus }, ['--status']);

    expect(result.status).toBe(expectedStatus);
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status']);
    expect(existsSync(join(root, 'host-started'))).toBe(false);
    expect(existsSync(join(root, 'logs'))).toBe(false);
  });

  it('rejects unknown arguments without consulting lifecycle state', () => {
    const result = runScript('start.sh', {}, ['--unknown']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Usage:');
    expect(commandLog()).toEqual([]);
  });

  it('reports managed status only when the Host lock belongs to the manager PID', () => {
    const result = runScript(
      'start.sh',
      {
        FAKE_STATUS_CODE: '0',
        FAKE_START_DECISION: 'systemd-user',
        FAKE_MANAGER_PIDS: '5252',
        FAKE_OWNER_PID: '9191',
      },
      ['--status'],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot prove that the ready Host is the service manager's process");
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status', 'wait-ready']);
  });

  it('refuses to start when full-prefix supervisor ownership is ambiguous', () => {
    const result = runScript('start.sh', { FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(commandLog()).toEqual([]);
  });

  it('waits through the compiled command and binds bare readiness to the spawned PID', () => {
    const startedAt = Date.now();
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '10', FAKE_WAIT_DELAY: '1.1' });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(0);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_000);
      expect(result.stdout).toContain('NanoClaw node: v24.12.0');
      expect(result.stdout).toContain('NanoClaw ready.');
      expect(commandLog()[0]).toMatch(/^status:/);
      expect(commandLog()[1]).toContain('wait-ready');
      expect(commandLog()[1]).toContain(`--expected-pid ${pid}`);
      expect(commandLog()[1]).toContain(`--expected-install-id ${INSTALL_ID}`);
      expect(readFileSync(join(root, 'host-install-id'), 'utf8').trim()).toBe(INSTALL_ID);
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('returns immediately when status proves this installation is already ready', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '0',
      FAKE_FOREIGN_PORT_PID: '424242',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already ready');
    expect(commandLog()).toHaveLength(1);
    expect(commandLog()[0]).toMatch(/^status:/);
    expect(readFileSync(join(root, 'start.sh'), 'utf8')).not.toContain('pgrep');
  });

  it('waits for an already-starting Host without spawning another process', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '11' });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already starting');
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status', 'wait-ready']);
    expect(commandLog()[1]).not.toContain('--expected-pid');
  });

  it('re-enters once when a pre-existing starting Host disappears', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODES: '11,10', FAKE_WAIT_STATUSES: '10,0' });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('pre-existing Host exited during readiness');
      expect(result.stdout).toContain('NanoClaw ready.');
      expect(commandLog().filter((line) => line.startsWith('status:'))).toHaveLength(2);
      expect(commandLog().filter((line) => line.startsWith('wait-ready:'))).toHaveLength(2);
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('does not recurse when a pre-existing Host disappears twice', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '11', FAKE_WAIT_STATUS: '10' });

    expect(result.status).toBe(10);
    expect(result.stderr).toContain('disappeared again after one complete start recheck');
    expect(commandLog().filter((line) => line.startsWith('status:'))).toHaveLength(2);
    expect(commandLog().filter((line) => line.startsWith('wait-ready:'))).toHaveLength(2);
    expect(existsSync(join(root, 'host-started'))).toBe(false);
  });

  it('recovers cancellation that appears while waiting for a pre-existing Host', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODES: '11,10', FAKE_WAIT_STATUSES: '12,0' });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Recovering interrupted NanoClaw lifecycle state');
      const commands = commandLog().map((line) => line.split(':', 1)[0]);
      expect(commands).toContain('stop-bound-host');
      expect(commands).toContain('verify-stopped');
      expect(commands.at(-1)).toBe('wait-ready');
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('reports interrupted lifecycle recovery without mutating in status mode', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '12' }, ['--status']);

    expect(result.status).toBe(12);
    expect(result.stdout).toContain('recovery is required');
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status']);
  });

  it('recovers an interrupted lifecycle through stop zero-state and restarts once', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODES: '12,10' });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Recovering interrupted NanoClaw lifecycle state');
      expect(result.stdout).toContain('NanoClaw stopped.');
      expect(result.stdout).toContain('NanoClaw ready.');
      const commands = commandLog().map((line) => line.split(':', 1)[0]);
      expect(commands.filter((command) => command === 'status')).toHaveLength(2);
      expect(commands).toContain('stop-bound-host');
      expect(commands).toContain('cleanup-orphans');
      expect(commands).toContain('verify-stopped');
      expect(commands).toContain('allow-start');
      expect(commands.at(-1)).toBe('wait-ready');
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('does not spawn when interrupted lifecycle recovery cannot prove zero state', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '12', FAKE_VERIFY_STATUS: '6' });

    expect(result.status).not.toBe(0);
    const commands = commandLog().map((line) => line.split(':', 1)[0]);
    expect(commands).toContain('verify-stopped');
    expect(commands).not.toContain('wait-ready');
    expect(existsSync(join(root, 'host-started'))).toBe(false);
  });

  it('does not recurse when recovery-required survives one complete recovery', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '12' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('still requires recovery after one complete stop transaction');
    expect(commandLog().filter((line) => line.startsWith('status:'))).toHaveLength(2);
    expect(existsSync(join(root, 'host-started'))).toBe(false);
  });

  it('treats a port listener as an external conflict only after status reports no Host', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_FOREIGN_PORT_PID: '424242',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Port 3001 is occupied by another process (PID: 424242)');
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status']);
  });

  it('bootstraps launchd and binds readiness to the manager PID', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`), '<plist/>');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_START_DECISIONS: 'launchd-unloaded,launchd-unloaded,launchd-loaded,launchd-loaded',
      FAKE_MANAGER_PIDS: '0,0,4242,4242',
      NANOCLAW_FORCE_AUTOSTART: '1',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'launchd.log'), 'utf8')).toMatch(
      new RegExp(
        `^bootstrap:gui/\\d+:.*\\/${LAUNCHD_LABEL.replaceAll('.', '\\.')}\\.plist\\nkickstart:gui/\\d+/${LAUNCHD_LABEL.replaceAll('.', '\\.')}\\n$`,
      ),
    );
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status', 'wait-ready']);
    expect(commandLog()[1]).toContain('--expected-pid 4242');
    expect(result.stdout).toContain(join(root, 'Library', 'Logs', 'NanoClaw', 'nanoclaw.log'));
  });

  it('keeps autostart disabled when the compiled preflight reports an archived marker', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents', '_disabled-test'), { recursive: true });
    const marker = join(root, 'Library', 'LaunchAgents', '_disabled-test', 'com.nanoclaw.plist');
    writeFileSync(marker, '<disabled/>');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_AUTOSTART_MARKER: marker,
    });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('autostart remains disabled');
      expect(result.stdout).toContain(`spawned (PID: ${pid})`);
      expect(() => readFileSync(join(root, 'launchd.log'), 'utf8')).toThrow();
      expect(commandLog()[1]).toContain(`--expected-pid ${pid}`);
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('starts an already loaded launchd job only after its cached definition matches', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`), '<plist/>');
    writeFileSync(join(root, 'launchd-state'), 'loaded');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_START_DECISION: 'launchd-loaded',
      FAKE_MANAGER_PIDS: '0,0,4242,4242',
      NANOCLAW_FORCE_AUTOSTART: '1',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'launchd.log'), 'utf8')).toMatch(
      new RegExp(`^kickstart:gui/\\d+/${LAUNCHD_LABEL.replaceAll('.', '\\.')}\\n$`),
    );
    expect(readFileSync(join(root, 'launchd.log'), 'utf8')).not.toContain('kickstart:-k');
  });

  it('refuses a loaded launchd job whose working directory belongs to another checkout', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`), '<plist/>');
    writeFileSync(join(root, 'launchd-state'), 'loaded');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
      NANOCLAW_FORCE_AUTOSTART: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(() => readFileSync(join(root, 'launchd.log'), 'utf8')).toThrow();
  });

  it('uses launchd only when the disabled marker is explicitly overridden', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents', '_disabled-test'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`), '<active/>');
    writeFileSync(join(root, 'Library', 'LaunchAgents', '_disabled-test', 'com.nanoclaw.plist'), '<disabled/>');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_START_DECISIONS: 'launchd-unloaded,launchd-unloaded,launchd-loaded,launchd-loaded',
      FAKE_MANAGER_PIDS: '0,0,4242,4242',
      NANOCLAW_FORCE_AUTOSTART: '1',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'launchd.log'), 'utf8')).toMatch(
      new RegExp(
        `^bootstrap:gui/\\d+:.*\\/${LAUNCHD_LABEL.replaceAll('.', '\\.')}\\.plist\\nkickstart:gui/\\d+/${LAUNCHD_LABEL.replaceAll('.', '\\.')}\\n$`,
      ),
    );
    expect(commandLog()[1]).toContain('--expected-pid 4242');
  });

  it('refuses a loaded legacy global launchd job without touching it', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(() => readFileSync(join(root, 'launchd.log'), 'utf8')).toThrow();
  });

  it.each([
    ['legacy global', 'FAKE_LEGACY_LAUNCHD_STATUS'],
    ['install-scoped', 'FAKE_SCOPED_LAUNCHD_STATUS'],
  ])('fails closed when the %s launchd query itself fails', (_description, variable) => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '0',
      FAKE_UNAME: 'Darwin',
      [variable]: '5',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(commandLog()).toEqual([]);
    expect(result.stdout).not.toContain('already ready');
  });

  it('starts an installed user systemd unit and waits through the compiled ready check', () => {
    mkdirSync(join(root, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(root, '.config', 'systemd', 'user', UNIT_NAME), '[Service]');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_START_DECISION: 'systemd-user',
      FAKE_MANAGER_PIDS: '0,0,5252,5252',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'systemd.log'), 'utf8')).toBe(`--user start ${UNIT_NAME}\n`);
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status', 'wait-ready']);
    expect(commandLog()[1]).toContain('--expected-pid 5252');
  });

  it('starts an installed system systemd unit and binds readiness to MainPID', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_START_DECISION: 'systemd-system',
      FAKE_MANAGER_PIDS: '0,0,6262,6262',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'systemd.log'), 'utf8')).toBe(`start ${UNIT_NAME}\n`);
    expect(commandLog()[1]).toContain('--expected-pid 6262');
  });

  it('accepts an already-ready managed Host only when its lock PID is MainPID', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '0',
      FAKE_START_DECISION: 'systemd-user',
      FAKE_MANAGER_PIDS: '5252,5252',
      FAKE_OWNER_PID: '5252',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already ready');
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status', 'wait-ready']);
    expect(commandLog()[1]).toContain('--expected-pid 5252');
  });

  it('rejects a bare Host that wins the lock before a managed Host is checked', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '0',
      FAKE_START_DECISION: 'systemd-user',
      FAKE_MANAGER_PIDS: '5252',
      FAKE_OWNER_PID: '9191',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ready Host is not the process owned by systemd-user');
    expect(result.stdout).not.toContain('already ready');
  });

  it('rejects a manager restart that changes MainPID while readiness is being accepted', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '11',
      FAKE_START_DECISION: 'systemd-user',
      FAKE_MANAGER_PIDS: '5252,5252,6262',
      FAKE_OWNER_PID: '5252',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('NanoClaw ready.');
    expect(result.stderr).toContain('install identity or supervisor state changed after preflight');
  });

  it('keeps a bare Host detached from the caller process group', () => {
    const result = runScript('start.sh', { FAKE_STATUS_CODE: '10' });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(0);
      expect(pid).toBeGreaterThan(0);
      const processGroupId = Number(
        spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim(),
      );
      expect(processGroupId).toBe(pid);
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('refuses a cached systemd unit after its unit file disappeared', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(result.stdout).not.toContain('spawned (PID:');
  });

  it('refuses a systemd unit whose loaded restart policy can revive a clean stop', () => {
    mkdirSync(join(root, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(root, '.config', 'systemd', 'user', UNIT_NAME), '[Service]');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(result.stdout).not.toContain('spawned (PID:');
  });

  it.each([
    ['FragmentPath', 'FAKE_FRAGMENT_PATH', '/another/nanoclaw.service'],
    ['ExecStart', 'FAKE_EXEC_ENTRY', '/another/dist/index.js'],
    ['WorkingDirectory', 'FAKE_WORKING_DIRECTORY', '/another'],
  ])('refuses a scoped systemd unit with a foreign %s', (_field, variable, value) => {
    mkdirSync(join(root, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(root, '.config', 'systemd', 'user', UNIT_NAME), '[Service]');

    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      [variable]: value,
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
  });

  it('refuses a legacy global systemd unit instead of starting the scoped unit', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(result.stdout).not.toContain('spawned');
  });

  it('fails closed on a systemd manager query error before accepting an already-ready Host', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '0',
      FAKE_UNAME: 'Linux',
      FAKE_SUPERVISOR_PREFLIGHT_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('supervisor ownership is ambiguous');
    expect(commandLog()).toEqual([]);
    expect(result.stdout).not.toContain('already ready');
  });

  it('revalidates supervisor state before accepting an already-ready Host', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '0',
      FAKE_START_DECISIONS: 'none,systemd-user',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('install identity or supervisor state changed after preflight');
    expect(result.stdout).not.toContain('already ready');
  });

  it('revalidates supervisor state before and after waiting for an already-starting Host', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '11',
      FAKE_START_DECISIONS: 'none,none,systemd-user',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('install identity or supervisor state changed after preflight');
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['status', 'wait-ready']);
  });

  it.each([
    {
      name: 'launchd',
      decisions: 'launchd-loaded,launchd-loaded,launchd-loaded,none',
      environment: {
        FAKE_UNAME: 'Darwin',
        NANOCLAW_FORCE_AUTOSTART: '1',
        FAKE_MANAGER_PIDS: '0,0,4242,0',
        FAKE_CLEANUP_DECISION: 'launchd-loaded',
      },
    },
    {
      name: 'systemd',
      decisions: 'systemd-user,systemd-user,systemd-user,none',
      environment: {
        FAKE_UNAME: 'Linux',
        FAKE_MANAGER_PIDS: '0,0,5252,0',
        FAKE_CLEANUP_DECISION: 'systemd-user',
      },
    },
    { name: 'bare', decisions: 'none,none,systemd-user', environment: {} },
  ])('rejects a $name start whose supervisor state changes before ready is accepted', ({ decisions, environment }) => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_START_DECISIONS: decisions,
      ...environment,
    });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('install identity or supervisor state changed after preflight');
      expect(result.stdout).toContain('NanoClaw ready.');
      const commands = commandLog().map((line) => line.split(':', 1)[0]);
      expect(commands.slice(0, 3)).toEqual(['status', 'wait-ready', 'cancel-start']);
      expect(commands).toContain('stop-cancelled-host');
      if (environment.FAKE_UNAME === undefined) expect(commands).toContain('stop-host');
      expect(commands.slice(-3)).toEqual(['cleanup-orphans', 'verify-stopped', 'allow-start']);
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('rolls back a newly ready Host through the original install-id and PID when final identity changes', () => {
    const otherInstallId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_PREFLIGHT_INSTALL_IDS: `${INSTALL_ID},${INSTALL_ID},${otherInstallId}`,
    });
    const pid = startedPid(result);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('NanoClaw ready.');
    expect(result.stderr).toContain('rolled back to exact supervisor and Host zero state');
    const stop = commandLog().find((line) => line.startsWith('stop-host:'));
    expect(stop).toContain(`--expected-pid ${pid}`);
    expect(stop).toContain(`--expected-install-id ${INSTALL_ID}`);
    const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    expect(state === '' || state.startsWith('Z')).toBe(true);
  });

  it('reports exact rollback failure instead of hiding a newly ready Host', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_START_DECISIONS: 'none,none,systemd-user',
      FAKE_STOP_STATUS: '4',
    });
    const pid = startedPid(result);
    try {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('could not authenticated-stop');
      expect(commandLog().at(-1)).toContain('stop-cancelled-host:');
      expect(commandLog().at(-1)).toContain(`stop-cancelled-host --project-root ${root}`);
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      terminateStartedHost(pid);
    }
  });

  it('keeps cancellation active when post-stop orphan cleanup reports residuals', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_START_DECISIONS: 'none,none,systemd-user',
      FAKE_CLEANUP_STATUS: '6',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('residual Host resources');
    const commands = commandLog().map((line) => line.split(':', 1)[0]);
    expect(commands).toContain('cleanup-orphans');
    expect(commands).not.toContain('allow-start');
  });

  it('rechecks supervisor state after Host cleanup before clearing cancellation', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_START_DECISIONS: 'none,none,systemd-user',
      FAKE_CLEANUP_DECISION: 'none',
      FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS: '0,0,1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('did not reach exact supervisor zero state');
    const commands = commandLog().map((line) => line.split(':', 1)[0]);
    expect(commands).toContain('verify-stopped');
    expect(commands).not.toContain('allow-start');
    expect(Number(readFileSync(join(root, 'cleanup-preflight-count'), 'utf8'))).toBe(3);
  });

  it('rejects zero startup timeouts before any lifecycle command', () => {
    const result = runScript('start.sh', { NANOCLAW_START_TIMEOUT_SECONDS: '0' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('must be a positive integer');
    expect(commandLog()).toEqual([]);
  });

  it('restores an already-loaded launchd manager after a side-effectful non-zero kickstart', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`), '<plist/>');
    writeFileSync(join(root, 'launchd-state'), 'loaded');
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      NANOCLAW_FORCE_AUTOSTART: '1',
      FAKE_START_DECISION: 'launchd-loaded',
      FAKE_MANAGER_PIDS: '0',
      FAKE_LAUNCHD_START_STATUS: '7',
      FAKE_CLEANUP_DECISION: 'launchd-loaded',
      FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS: '1,0,0',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rolled back to exact supervisor and Host zero state');
    expect(readFileSync(join(root, 'launchd-state'), 'utf8')).toBe('loaded');
    expect(readFileSync(join(root, 'launchd.log'), 'utf8')).not.toContain('bootout:');
    expect(Number(readFileSync(join(root, 'cleanup-preflight-count'), 'utf8'))).toBeGreaterThanOrEqual(3);
    expect(commandLog().at(-1)).toContain('allow-start:');
  });

  it('undoes a side-effectful non-zero launchd bootstrap back to unloaded', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`), '<plist/>');
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Darwin',
      NANOCLAW_FORCE_AUTOSTART: '1',
      FAKE_START_DECISION: 'launchd-unloaded',
      FAKE_MANAGER_PIDS: '0',
      FAKE_LAUNCHD_START_STATUS: '7',
      FAKE_CLEANUP_DECISIONS: 'launchd-loaded,launchd-unloaded',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rolled back to exact supervisor and Host zero state');
    expect(existsSync(join(root, 'launchd-state'))).toBe(false);
    expect(readFileSync(join(root, 'launchd.log'), 'utf8')).toContain('bootout:');
  });

  it('chases P1 to delayed P2 until every checkout manager PID is zero', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_START_DECISIONS: 'systemd-user,systemd-user,systemd-user,systemd-user',
      FAKE_MANAGER_PIDS: '0,0,111,222',
      FAKE_CLEANUP_DECISION: 'systemd-user',
      FAKE_CLEANUP_MANAGER_PIDS: '111,222,0,0',
      FAKE_CLEANUP_RUNNING_MANAGER_COUNTS: '1,1,0,0',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rolled back to exact supervisor and Host zero state');
    expect(commandLog().filter((line) => line.startsWith('stop-cancelled-host:')).length).toBeGreaterThanOrEqual(4);
    expect(commandLog().at(-1)).toContain('allow-start:');
  });

  it('waits through a PID-zero systemd auto-restart state before clearing cancellation', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_START_DECISION: 'systemd-user',
      FAKE_MANAGER_PIDS: '0',
      FAKE_SYSTEMD_START_STATUS: '7',
      FAKE_CLEANUP_DECISION: 'systemd-user',
      FAKE_CLEANUP_MANAGER_PIDS: '0,0,0',
      FAKE_CLEANUP_RUNNING_MANAGER_COUNTS: '0,0,0',
      FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS: '1,0,0',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rolled back to exact supervisor and Host zero state');
    expect(readFileSync(join(root, 'systemd.log'), 'utf8')).toContain(`--user stop ${UNIT_NAME}`);
    expect(Number(readFileSync(join(root, 'cleanup-preflight-count'), 'utf8'))).toBeGreaterThanOrEqual(3);
    expect(commandLog().at(-1)).toContain('allow-start:');
  });

  it('keeps cancellation active when systemd stop reports a non-zero result', () => {
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_START_DECISION: 'systemd-user',
      FAKE_MANAGER_PIDS: '0',
      FAKE_SYSTEMD_START_STATUS: '7',
      FAKE_SYSTEMD_STOP_STATUS: '9',
      FAKE_CLEANUP_DECISION: 'systemd-user',
      FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('could not undo the exact supervisor start');
    expect(readFileSync(join(root, 'systemd.log'), 'utf8')).toContain(`--user stop ${UNIT_NAME}`);
    expect(commandLog().some((line) => line.startsWith('allow-start:'))).toBe(false);
  });

  it('cleans replacement B but keeps checkout-wide cancellation when the install id changed to B', () => {
    const otherInstallId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const result = runScript('start.sh', {
      FAKE_STATUS_CODE: '10',
      FAKE_UNAME: 'Linux',
      FAKE_START_DECISIONS: 'systemd-user,systemd-user,systemd-user,none',
      FAKE_MANAGER_PIDS: '0,0,5252,0',
      FAKE_PREFLIGHT_INSTALL_IDS: `${INSTALL_ID},${INSTALL_ID},${INSTALL_ID},${otherInstallId}`,
      FAKE_INSTALL_ID_DURING_WAIT: otherInstallId,
      FAKE_CLEANUP_DECISION: 'systemd-user',
      FAKE_CLEANUP_MANAGER_PIDS: '0,0,0',
      FAKE_CLEANUP_RUNNING_MANAGER_COUNTS: '1,0,0',
      FAKE_CLEANUP_ADDITIONAL_SUPERVISOR_COUNTS: '0,1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('data/install-id changed');
    const commands = commandLog().map((line) => line.split(':', 1)[0]);
    expect(commands.indexOf('cancel-start')).toBeLessThan(commands.lastIndexOf('stop-cancelled-host'));
    expect(commands).toContain('cleanup-orphans');
    expect(commands).toContain('verify-stopped');
    expect(commands).not.toContain('allow-start');
  });
});

describe('stop.sh control tail', () => {
  it('holds the same lifecycle transaction across strict stop and releases it on exit', () => {
    const result = runScript('stop.sh');

    expect(result.status).toBe(0);
    expect(lifecycleCommandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'acquire-lifecycle-operation',
      'release-lifecycle-operation',
    ]);
    expect(fullCommandLog().at(0)).toContain('--operation stop');
  });

  it('runs stop, orphan cleanup and final verification even when no Host exists', () => {
    const result = runScript('stop.sh');

    expect(result.status).toBe(0);
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'cancel-start',
      'stop-bound-host',
      'stop-cancelled-host',
      'cleanup-orphans',
      'verify-stopped',
      'allow-start',
    ]);
    expect(commandLog()[1]).toContain('--grace-seconds 240');
    for (const line of commandLog()) expect(line).toContain(`--expected-install-id ${INSTALL_ID}`);
    expect(readFileSync(join(root, 'preflight.log'), 'utf8').match(/--print-install-id/g)).toHaveLength(2);
    expect(Number(readFileSync(join(root, 'cleanup-preflight-count'), 'utf8'))).toBe(2);
  });

  it('never inspects or stops a Host when checkout-wide cancellation cannot be published', () => {
    const result = runScript('stop.sh', { FAKE_CANCEL_STATUS: '7' });

    expect(result.status).toBe(7);
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual(['cancel-start']);
    expect(result.stdout).not.toContain('NanoClaw stopped.');
  });

  it('does not report stopped when launchd publishes a delayed replacement after Host cleanup', () => {
    const result = runScript('stop.sh', {
      FAKE_UNAME: 'Darwin',
      FAKE_CLEANUP_DECISION: 'launchd-loaded',
      FAKE_CLEANUP_MANAGER_PIDS: '0,4242,0,0',
      FAKE_CLEANUP_RUNNING_MANAGER_COUNTS: '0,1,0,0',
      FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS: '0,1,0,0',
    });

    expect(result.status).toBe(0);
    const commands = commandLog().map((line) => line.split(':', 1)[0]);
    expect(commands[0]).toBe('cancel-start');
    expect(commands.filter((command) => command === 'stop-cancelled-host')).toHaveLength(2);
    expect(commands.filter((command) => command === 'cleanup-orphans')).toHaveLength(2);
    expect(commands.filter((command) => command === 'verify-stopped')).toHaveLength(2);
    expect(commands.at(-1)).toBe('allow-start');
    expect(Number(readFileSync(join(root, 'cleanup-preflight-count'), 'utf8'))).toBe(4);
    expect(() => readFileSync(join(root, 'launchd.log'), 'utf8')).toThrow();
  });

  it('waits through an inactive systemd unit with a queued Job before cleanup and success', () => {
    const result = runScript('stop.sh', {
      FAKE_UNAME: 'Linux',
      FAKE_CLEANUP_DECISION: 'systemd-user',
      FAKE_CLEANUP_MANAGER_PIDS: '0,0,0',
      FAKE_CLEANUP_RUNNING_MANAGER_COUNTS: '0,0,0',
      FAKE_CLEANUP_NON_QUIESCENT_MANAGER_COUNTS: '1,0,0',
    });

    expect(result.status).toBe(0);
    const commands = commandLog().map((line) => line.split(':', 1)[0]);
    expect(commands[0]).toBe('cancel-start');
    expect(commands.filter((command) => command === 'stop-cancelled-host')).toHaveLength(2);
    expect(commands.indexOf('cleanup-orphans')).toBeGreaterThan(commands.lastIndexOf('stop-cancelled-host'));
    expect(commands.at(-1)).toBe('allow-start');
    expect(Number(readFileSync(join(root, 'cleanup-preflight-count'), 'utf8'))).toBe(3);
    expect(() => readFileSync(join(root, 'systemd.log'), 'utf8')).toThrow();
  });

  it.each([
    ['a NUL terminator', Buffer.from(`${INSTALL_ID}\0`, 'utf8')],
    ['extra bytes', Buffer.from(`${INSTALL_ID}x`, 'utf8')],
    ['a non-canonical CRLF', Buffer.from(`${INSTALL_ID}\r\n`, 'utf8')],
  ])(
    'rejects install id text with %s through the shared TypeScript reader before control commands',
    (_case, source) => {
      writeFileSync(join(root, 'data', 'install-id'), source);

      const result = runScript('stop.sh');

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('canonical lowercase UUID');
      expect(commandLog()).toEqual([]);
    },
  );

  it('binds stop, cleanup and verification to A and rejects an A to B file change', () => {
    const otherInstallId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const result = runScript('stop.sh', { FAKE_INSTALL_ID_AFTER_STOP: otherInstallId });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('installation id changed during stop');
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'cancel-start',
      'stop-bound-host',
      'stop-cancelled-host',
      'cleanup-orphans',
      'verify-stopped',
    ]);
    for (const line of commandLog()) expect(line).toContain(`--expected-install-id ${INSTALL_ID}`);
    expect(result.stdout).not.toContain('NanoClaw stopped.');
  });

  it('does not signal an unrelated process even if that process is alive', async () => {
    const foreign = spawn(
      process.execPath,
      [
        '-e',
        "const net=require('node:net');const server=net.createServer();server.listen(0,'127.0.0.1',()=>console.log(server.address().port));",
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const port = await new Promise<string>((resolve, reject) => {
        foreign.stdout.setEncoding('utf8').once('data', (chunk) => resolve(String(chunk).trim()));
        foreign.once('error', reject);
        foreign.once('exit', (code) => reject(new Error(`foreign port process exited early: ${code}`)));
      });
      const result = runScript('stop.sh', { CREDENTIAL_PROXY_PORT: port });
      expect(result.status).toBe(0);
      expect(() => process.kill(foreign.pid!, 0)).not.toThrow();
    } finally {
      if (foreign.pid) process.kill(foreign.pid, 'SIGKILL');
    }
  });

  it('does not ask launchd to stop a job before the Host proves its own identity', () => {
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(root, 'Library', 'LaunchAgents', 'com.nanoclaw.plist'), '<plist/>');
    writeFileSync(join(root, 'launchd-state'), 'loaded');

    const result = runScript('stop.sh', { FAKE_UNAME: 'Darwin', FAKE_LAUNCHD_PID: '' });

    expect(result.status).toBe(0);
    expect(() => readFileSync(join(root, 'launchd.log'), 'utf8')).toThrow();
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'cancel-start',
      'stop-bound-host',
      'stop-cancelled-host',
      'cleanup-orphans',
      'verify-stopped',
      'allow-start',
    ]);
  });

  it('does not touch a global launchd label when the local plist has been moved', () => {
    writeFileSync(join(root, 'launchd-state'), 'loaded');

    const result = runScript('stop.sh', { FAKE_UNAME: 'Darwin', FAKE_LAUNCHD_PID: '' });

    expect(result.status).toBe(0);
    expect(() => readFileSync(join(root, 'launchd.log'), 'utf8')).toThrow();
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'cancel-start',
      'stop-bound-host',
      'stop-cancelled-host',
      'cleanup-orphans',
      'verify-stopped',
      'allow-start',
    ]);
  });

  it('proves both global and install-scoped supervision absent before replacing a build without control', () => {
    rmSync(join(root, 'dist', 'host-runtime', 'control-cli.js'));

    const result = runScript('stop.sh', { FAKE_UNAME: 'Darwin' });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('global and install-scoped supervision are both absent');
    const verifierCalls = readFileSync(join(root, 'pnpm.log'), 'utf8').trim().split('\n');
    expect(verifierCalls).toHaveLength(2);
    expect(verifierCalls[0]).toContain(
      `exec tsx ${join(root, 'scripts', 'verify-stage4e-cutover.ts')} --project-root ${root}`,
    );
    expect(verifierCalls[0]).not.toContain('--scoped-supervisors');
    expect(verifierCalls[1]).toContain('--scoped-supervisors');
    expect(verifierCalls[1]).toContain('stage4e-scoped-zero-state-evidence.json');
    expect(commandLog()).toEqual([]);
  });

  it('fails the first cutover without running any partial cleanup when proof fails', () => {
    rmSync(join(root, 'dist', 'host-runtime', 'control-cli.js'));

    const result = runScript('stop.sh', { FAKE_UNAME: 'Darwin', FAKE_PNPM_STATUS: '1' });

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('global and install-scoped supervision are both absent');
    expect(commandLog()).toEqual([]);
  });

  it('does not report stopped when install-scoped proof fails after the global proof', () => {
    rmSync(join(root, 'dist', 'host-runtime', 'control-cli.js'));

    const result = runScript('stop.sh', {
      FAKE_UNAME: 'Darwin',
      FAKE_PNPM_ROLLBACK_STATUS: '1',
    });

    expect(result.status).toBe(1);
    expect(readFileSync(join(root, 'pnpm.log'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(result.stdout).not.toContain('global and install-scoped supervision are both absent');
    expect(commandLog()).toEqual([]);
  });

  it('does not mutate systemd before the identity-aware stop and cleanup tail', () => {
    mkdirSync(join(root, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(root, '.config', 'systemd', 'user', 'nanoclaw.service'), '[Service]');

    const result = runScript('stop.sh', { FAKE_UNAME: 'Linux' });

    expect(result.status).toBe(0);
    expect(() => readFileSync(join(root, 'systemd.log'), 'utf8')).toThrow();
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'cancel-start',
      'stop-bound-host',
      'stop-cancelled-host',
      'cleanup-orphans',
      'verify-stopped',
      'allow-start',
    ]);
  });

  it('propagates cleanup failure and does not claim final verification ran', () => {
    const result = runScript('stop.sh', { FAKE_CLEANUP_STATUS: '6' });

    expect(result.status).toBe(6);
    expect(commandLog().map((line) => line.split(':', 1)[0])).toEqual([
      'cancel-start',
      'stop-bound-host',
      'stop-cancelled-host',
      'cleanup-orphans',
    ]);
    expect(result.stdout).not.toContain('NanoClaw stopped.');
  });

  it('contains no ready JSON parser, PID guessing or direct process signal', () => {
    const start = readFileSync(join(root, 'start.sh'), 'utf8');
    const stop = readFileSync(join(root, 'stop.sh'), 'utf8');

    expect(start).not.toContain('host-ready.json');
    expect(start).not.toContain('READY_PID');
    expect(start).not.toContain('pgrep');
    expect(start).not.toMatch(/^\s*kill(?:\s|$)/m);
    expect(stop).not.toContain('pgrep');
    expect(stop).not.toContain('lsof');
    expect(stop).not.toMatch(/^\s*kill(?:\s|$)/m);
    expect(stop).not.toContain('kill -0');
    expect(stop).not.toContain('launchctl');
    expect(stop).not.toContain('systemctl');
    expect(start).not.toContain('set-property');
    expect(start).not.toMatch(/launchctl\s+kickstart\s+-k/);
  });
});
