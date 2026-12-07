import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect, afterEach } from 'vitest';

import {
  formatDuration,
  formatDurationTotal,
  stepRawLog,
  step,
  completedStepNames,
  reset,
  header,
  abort,
  progressLogPath,
  stepsDir,
} from './logs.js';

const originalCwd = process.cwd();
const tmpRoots: string[] = [];

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function chdirToTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-logs-'));
  tmpRoots.push(dir);
  process.chdir(dir);
  return dir;
}

describe('formatDuration', () => {
  it('renders sub-second durations in milliseconds', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(999)).toBe('999ms');
  });

  it('renders one second and above with one decimal place', () => {
    expect(formatDuration(1000)).toBe('1.0s');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(12345)).toBe('12.3s');
  });
});

describe('formatDurationTotal', () => {
  it('renders under a minute as bare seconds', () => {
    expect(formatDurationTotal(59000)).toBe('59s');
    expect(formatDurationTotal(0)).toBe('0s');
  });

  it('renders a minute and above as Nm Ns', () => {
    expect(formatDurationTotal(61000)).toBe('1m1s');
    expect(formatDurationTotal(125500)).toBe('2m6s');
  });

  it('rolls a remainder that rounds up to 60s into the next minute', () => {
    expect(formatDurationTotal(119700)).toBe('2m0s');
  });
});

describe('stepRawLog', () => {
  it('numbers the first step 01 and sanitizes the name', () => {
    chdirToTmp();
    const p = stepRawLog('Container Build!');
    expect(p).toBe(path.join('logs', 'setup-steps', '01-container-build-.log'));
  });

  it('increments the number based on existing NN-*.log files', () => {
    chdirToTmp();
    fs.mkdirSync(path.join('logs', 'setup-steps'), { recursive: true });
    fs.writeFileSync(path.join('logs', 'setup-steps', '01-bootstrap.log'), '');
    fs.writeFileSync(path.join('logs', 'setup-steps', '02-environment.log'), '');
    const p = stepRawLog('container');
    expect(p).toBe(path.join('logs', 'setup-steps', '03-container.log'));
  });

  it('does not truncate the counter once it reaches two digits', () => {
    chdirToTmp();
    fs.mkdirSync(path.join('logs', 'setup-steps'), { recursive: true });
    for (let i = 1; i <= 9; i++) {
      fs.writeFileSync(path.join('logs', 'setup-steps', `${String(i).padStart(2, '0')}-x.log`), '');
    }
    const p = stepRawLog('tenth');
    expect(p).toBe(path.join('logs', 'setup-steps', '10-tenth.log'));
  });

  it('ignores files that do not match the NN-name.log shape when counting', () => {
    chdirToTmp();
    fs.mkdirSync(path.join('logs', 'setup-steps'), { recursive: true });
    fs.writeFileSync(path.join('logs', 'setup-steps', 'notes.txt'), '');
    const p = stepRawLog('container');
    expect(p).toBe(path.join('logs', 'setup-steps', '01-container.log'));
  });
});

describe('step / completedStepNames', () => {
  it('tracks steps that finish success or skipped', () => {
    chdirToTmp();
    step('logs-test-success', 'success', 1200, { FOO: 'bar' });
    step('logs-test-skipped', 'skipped', 0, {});
    expect(completedStepNames()).toEqual(expect.arrayContaining(['logs-test-success', 'logs-test-skipped']));
  });

  it('does not track failed, aborted, or interactive steps', () => {
    chdirToTmp();
    step('logs-test-failed', 'failed', 10, {});
    step('logs-test-aborted', 'aborted', 10, {});
    step('logs-test-interactive', 'interactive', 10, {});
    const names = completedStepNames();
    expect(names).not.toContain('logs-test-failed');
    expect(names).not.toContain('logs-test-aborted');
    expect(names).not.toContain('logs-test-interactive');
  });

  it('writes the status and fields into the progression log, omitting empty/undefined values', () => {
    chdirToTmp();
    step('logs-test-fields', 'success', 500, { KEPT: 'value', DROPPED_UNDEFINED: undefined, DROPPED_EMPTY: '' });
    const content = fs.readFileSync(progressLogPath, 'utf-8');
    expect(content).toContain('logs-test-fields');
    expect(content).toContain('kept: value');
    expect(content).not.toContain('dropped_undefined');
    expect(content).not.toContain('dropped_empty');
    expect(fs.statSync('logs').mode & 0o777).toBe(0o700);
    expect(fs.statSync(progressLogPath).mode & 0o777).toBe(0o600);
  });
});

describe('reset / header / abort', () => {
  it('reset wipes the steps dir and starts a fresh progression log with a header', () => {
    chdirToTmp();
    fs.mkdirSync(stepsDir, { recursive: true });
    fs.writeFileSync(path.join(stepsDir, 'stale.log'), 'old');
    fs.writeFileSync(progressLogPath, 'stale progression log\n');

    reset({ invocation: 'test' });

    expect(fs.existsSync(path.join(stepsDir, 'stale.log'))).toBe(false);
    const content = fs.readFileSync(progressLogPath, 'utf-8');
    expect(content).not.toContain('stale progression log');
    expect(content).toContain('setup:auto started');
    expect(content).toContain('invocation: test');
  });

  it('refuses to reset through a symbolic-link log directory', () => {
    const root = chdirToTmp();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-logs-outside-'));
    tmpRoots.push(outside);
    fs.mkdirSync(path.join(outside, 'setup-steps'));
    fs.writeFileSync(path.join(outside, 'setup-steps', 'keep.log'), 'outside-step\n');
    fs.writeFileSync(path.join(outside, 'setup.log'), 'outside-progress\n');
    fs.symlinkSync(outside, path.join(root, 'logs'));

    expect(() => reset({ invocation: 'test' })).toThrow(/ordinary directory|changed during verification/);
    expect(fs.readFileSync(path.join(outside, 'setup-steps', 'keep.log'), 'utf8')).toBe('outside-step\n');
    expect(fs.readFileSync(path.join(outside, 'setup.log'), 'utf8')).toBe('outside-progress\n');
  });

  it('refuses to clear a hard-linked setup log', () => {
    const root = chdirToTmp();
    fs.mkdirSync(path.join(root, 'logs', 'setup-steps'), { recursive: true });
    const outside = path.join(root, 'outside.log');
    fs.writeFileSync(outside, 'keep\n', { mode: 0o640 });
    fs.linkSync(outside, path.join(root, 'logs', 'setup.log'));

    expect(() => reset({ invocation: 'test' })).toThrow(/ordinary singleton file/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
    expect(fs.statSync(outside).mode & 0o777).toBe(0o640);
  });

  it('abort appends a footer naming the failing step and error', () => {
    chdirToTmp();
    header({});
    abort('container', 'runtime_not_available');
    const content = fs.readFileSync(progressLogPath, 'utf-8');
    expect(content).toContain('aborted at container (runtime_not_available)');
  });
});
