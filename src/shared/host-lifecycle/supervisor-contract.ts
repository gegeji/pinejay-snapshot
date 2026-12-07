import path from 'node:path';
import fs from 'node:fs';

export const SUPERVISOR_CONTRACT_VERSION = 'stage4e-v2';

export function launchdLogPaths(homeDir: string, label: string): { stdout: string; stderr: string } {
  const pinejay = label === 'com.pinejay' || label.startsWith('com.pinejay.');
  const directory = path.join(homeDir, 'Library', 'Logs', pinejay ? 'Pinejay' : 'NanoClaw');
  const stem = pinejay ? 'pinejay' : 'nanoclaw';
  return { stdout: path.join(directory, `${stem}.log`), stderr: path.join(directory, `${stem}.error.log`) };
}

type SystemdScope = 'user' | 'system';

export interface LaunchdDefinitionContract {
  definitionPath: string;
  label: string;
  executable: string;
  argv: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  runAtLoad: true;
  exitTimeout: number;
  throttleInterval: number;
  stdoutPath: string;
  stderrPath: string;
  installId: string;
  supervisorContract: string;
}

export interface LaunchdManagerContract extends LaunchdDefinitionContract {
  mainPid: number | null;
  state: 'running' | 'not running';
  lastExitCode: number | null;
  quiescent: boolean;
}

export interface SystemdDefinitionContract {
  definitionPath: string;
  executable: string;
  argv: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  serviceType: 'simple';
  restart: 'on-failure';
  restartSeconds: number;
  killMode: 'process';
  stdoutPath: string;
  stderrPath: string;
  wantedBy: 'default.target' | 'multi-user.target';
  installId: string;
  supervisorContract: string;
}

export interface SystemdManagerContract extends SystemdDefinitionContract {
  loadState: 'loaded';
  mainPid: number | null;
  jobId: number | null;
  activeState: string;
  subState: string;
  quiescent: boolean;
}

export interface ContractExpectation {
  definitionPaths: string[];
  installId: string;
  labelOrUnit: string;
  projectRoot?: string;
  executable?: string;
  homeDir?: string;
  systemdScope?: SystemdScope;
}

const LAUNCHD_DEFINITION_KEYS = [
  'Label',
  'ProgramArguments',
  'WorkingDirectory',
  'RunAtLoad',
  'KeepAlive',
  'ExitTimeOut',
  'ThrottleInterval',
  'EnvironmentVariables',
  'StandardOutPath',
  'StandardErrorPath',
] as const;

const SERVICE_ENVIRONMENT_KEYS = ['HOME', 'PATH', 'NANOCLAW_INSTALL_ID', 'NANOCLAW_SUPERVISOR_CONTRACT'] as const;

const SYSTEMD_ALLOWED_DIRECTIVES = new Map<string, ReadonlySet<string>>([
  ['Unit', new Set(['Description', 'After'])],
  [
    'Service',
    new Set([
      'Type',
      'ExecStart',
      'WorkingDirectory',
      'Restart',
      'RestartSec',
      'KillMode',
      'Environment',
      'StandardOutput',
      'StandardError',
    ]),
  ],
  ['Install', new Set(['WantedBy'])],
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function assertAbsolute(value: string, description: string): void {
  if (!path.isAbsolute(value)) throw new Error(`${description} is not an absolute path`);
}

function assertExactKeys(value: Record<string, unknown>, expected: readonly string[], description: string): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${description} must contain exactly ${wanted.join(', ')}`);
  }
}

function matchesExecutable(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  if (!path.isAbsolute(actual) || !path.isAbsolute(expected)) return false;
  try {
    return fs.realpathSync(actual) === fs.realpathSync(expected);
  } catch {
    return false;
  }
}

function assertCommandShape(
  description: string,
  executable: string,
  argv: string[],
  workingDirectory: string,
  expectation: ContractExpectation,
): void {
  const entry = path.join(workingDirectory, 'dist', 'index.js');
  if (
    argv.length !== 2 ||
    argv[0] !== executable ||
    argv[1] !== entry ||
    (expectation.executable !== undefined && !matchesExecutable(executable, expectation.executable)) ||
    (expectation.projectRoot !== undefined && workingDirectory !== expectation.projectRoot)
  ) {
    throw new Error(`${description} does not have the exact NanoClaw executable and argv`);
  }
  assertAbsolute(executable, `${description} executable`);
  assertAbsolute(workingDirectory, `${description} working directory`);
}

function assertDefinitionPath(description: string, definitionPath: string, expectedPaths: string[]): void {
  if (!expectedPaths.includes(definitionPath)) {
    throw new Error(`${description} was loaded from unexpected definition path ${definitionPath}`);
  }
}

function expectedServiceEnvironment(homeDir: string, installId: string): Record<string, string> {
  assertAbsolute(homeDir, 'Supervisor HOME');
  return {
    HOME: homeDir,
    PATH: `/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin`,
    NANOCLAW_INSTALL_ID: installId,
    NANOCLAW_SUPERVISOR_CONTRACT: SUPERVISOR_CONTRACT_VERSION,
  };
}

function validatedServiceEnvironment(
  environment: Record<string, unknown>,
  expectation: ContractExpectation,
  description: string,
): Record<string, string> {
  assertExactKeys(environment, SERVICE_ENVIRONMENT_KEYS, `${description} environment`);
  const homeDir = environment.HOME;
  if (typeof homeDir !== 'string' || (expectation.homeDir !== undefined && homeDir !== expectation.homeDir)) {
    throw new Error(`${description} has an unexpected HOME`);
  }
  const expected = expectedServiceEnvironment(homeDir, expectation.installId);
  for (const [key, value] of Object.entries(expected)) {
    if (environment[key] !== value) throw new Error(`${description} has an unexpected ${key}`);
  }
  return expected;
}

function sameStringRecord(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
  );
}

export function inspectLaunchdDefinition(
  source: string,
  definitionPath: string,
  expectation: ContractExpectation,
): LaunchdDefinitionContract {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(source) as unknown;
    const parsedRecord = record(value);
    if (!parsedRecord) throw new Error('plist root is not a dictionary');
    parsed = parsedRecord;
  } catch (error) {
    throw new Error(`Could not parse NanoClaw LaunchAgent ${definitionPath}`, { cause: error });
  }

  const description = `NanoClaw LaunchAgent ${definitionPath}`;
  assertExactKeys(parsed, LAUNCHD_DEFINITION_KEYS, description);
  const environmentRecord = record(parsed.EnvironmentVariables);
  const keepAlive = record(parsed.KeepAlive);
  const argv = parsed.ProgramArguments;
  if (
    parsed.Label !== expectation.labelOrUnit ||
    !Array.isArray(argv) ||
    !argv.every((value) => typeof value === 'string') ||
    typeof parsed.WorkingDirectory !== 'string' ||
    parsed.RunAtLoad !== true ||
    !keepAlive ||
    Object.keys(keepAlive).length !== 1 ||
    keepAlive.SuccessfulExit !== false ||
    parsed.ExitTimeOut !== 240 ||
    parsed.ThrottleInterval !== 60 ||
    !environmentRecord ||
    typeof parsed.StandardOutPath !== 'string' ||
    typeof parsed.StandardErrorPath !== 'string'
  ) {
    throw new Error(`${description} does not match the exact crash-only service contract`);
  }
  assertDefinitionPath(description, definitionPath, expectation.definitionPaths);
  const executable = argv[0] as string;
  const stringArgv = argv as string[];
  assertCommandShape(description, executable, stringArgv, parsed.WorkingDirectory, expectation);
  const environment = validatedServiceEnvironment(environmentRecord, expectation, description);
  const { stdout: stdoutPath, stderr: stderrPath } = launchdLogPaths(environment.HOME, expectation.labelOrUnit);
  if (parsed.StandardOutPath !== stdoutPath || parsed.StandardErrorPath !== stderrPath) {
    throw new Error(`${description} does not have the exact launchd log paths`);
  }
  return {
    definitionPath,
    label: expectation.labelOrUnit,
    executable,
    argv: [...stringArgv],
    workingDirectory: parsed.WorkingDirectory,
    environment,
    runAtLoad: true,
    exitTimeout: 240,
    throttleInterval: 60,
    stdoutPath,
    stderrPath,
    installId: expectation.installId,
    supervisorContract: SUPERVISOR_CONTRACT_VERSION,
  };
}

interface LaunchdPrintFields {
  scalars: Map<string, string>;
  blocks: Map<string, string[]>;
  topLevelBlocks: Set<string>;
}

function parseLaunchdPrint(source: string, description: string): LaunchdPrintFields {
  const lines = source.split(/\r?\n/);
  const nonEmpty = lines.map((line) => line.trim()).filter(Boolean);
  if (nonEmpty.length < 2 || !nonEmpty[0]!.endsWith(' = {') || nonEmpty.at(-1) !== '}') {
    throw new Error(`${description} returned an incomplete launchctl print description`);
  }

  const scalars = new Map<string, string>();
  const blocks = new Map<string, string[]>();
  const topLevelBlocks = new Set<string>();
  const relevantBlocks = new Set(['arguments', 'environment', 'semaphores']);
  let depth = 0;
  let activeBlock: string | null = null;
  let activeBlockDepth = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const blockStart = line.match(/^(.+?) = \{$/);
    if (blockStart) {
      const key = blockStart[1]!;
      if (depth === 1) {
        topLevelBlocks.add(key);
        if (relevantBlocks.has(key)) {
          if (blocks.has(key)) throw new Error(`${description} repeated launchctl ${key}`);
          blocks.set(key, []);
          activeBlock = key;
          activeBlockDepth = depth + 1;
        }
      } else if (activeBlock !== null && depth >= activeBlockDepth) {
        throw new Error(`${description} has an unsupported nested launchctl ${activeBlock} value`);
      }
      depth += 1;
      continue;
    }
    if (line === '}') {
      if (activeBlock !== null && depth === activeBlockDepth) {
        activeBlock = null;
        activeBlockDepth = -1;
      }
      depth -= 1;
      if (depth < 0) throw new Error(`${description} returned unbalanced launchctl output`);
      continue;
    }
    if (activeBlock !== null && depth === activeBlockDepth) {
      blocks.get(activeBlock)!.push(line);
      continue;
    }
    if (depth === 1) {
      const scalar = line.match(/^(.+?) = (.*)$/);
      if (scalar) {
        const key = scalar[1]!;
        if (scalars.has(key)) throw new Error(`${description} repeated launchctl ${key}`);
        scalars.set(key, scalar[2]!);
      }
    }
  }
  if (depth !== 0 || activeBlock !== null) throw new Error(`${description} returned unbalanced launchctl output`);
  return { scalars, blocks, topLevelBlocks };
}

function launchdMapping(lines: string[], description: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of lines) {
    const separator = line.indexOf(' => ');
    if (separator <= 0) throw new Error(`${description} contains an unknown launchctl mapping`);
    const key = line.slice(0, separator);
    if (values.has(key)) throw new Error(`${description} repeats ${key}`);
    values.set(key, line.slice(separator + 4));
  }
  return values;
}

function sameCommand(
  left: { executable: string; argv: string[] },
  right: { executable: string; argv: string[] },
): boolean {
  return (
    left.executable === right.executable &&
    left.argv.length === right.argv.length &&
    left.argv.every((value, index) => value === right.argv[index])
  );
}

function optionalRunningPid(value: string | undefined, description: string): number | null {
  if (value === undefined) return null;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`${description} returned an invalid running pid`);
  }
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) {
    throw new Error(`${description} returned an unsafe running pid`);
  }
  return pid;
}

function optionalLaunchdExitCode(value: string | undefined, description: string): number | null {
  if (value === undefined || value === '(never exited)') return null;
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`${description} returned an invalid last exit code`);
  }
  const exitCode = Number(value);
  if (!Number.isSafeInteger(exitCode) || exitCode < -2_147_483_648 || exitCode > 2_147_483_647) {
    throw new Error(`${description} returned an unsafe last exit code`);
  }
  return exitCode;
}

function launchdManagerEnvironment(
  source: Map<string, string>,
  expectation: ContractExpectation,
  description: string,
): Record<string, string> {
  const raw = Object.fromEntries(source);
  const explicit = Object.fromEntries(
    Object.entries(raw).filter(([key]) => (SERVICE_ENVIRONMENT_KEYS as readonly string[]).includes(key)),
  );
  const environment = validatedServiceEnvironment(explicit, expectation, description);
  for (const [key, value] of Object.entries(raw)) {
    if ((SERVICE_ENVIRONMENT_KEYS as readonly string[]).includes(key)) continue;
    if (key === 'XPC_SERVICE_NAME' && value === expectation.labelOrUnit) continue;
    if (key === 'OSLogRateLimit' && value === '64') continue;
    throw new Error(`${description} has unexpected effective environment variable ${key}`);
  }
  return environment;
}

export function inspectLaunchdManager(
  source: string,
  expectation: ContractExpectation,
  definition?: LaunchdDefinitionContract,
): LaunchdManagerContract {
  const description = `loaded NanoClaw LaunchAgent ${expectation.labelOrUnit}`;
  const parsed = parseLaunchdPrint(source, description);
  const allowedTopLevelScalars = new Set([
    'path',
    'program',
    'working directory',
    'state',
    'pid',
    'last exit code',
    'stdout path',
    'stderr path',
    'minimum runtime',
    'exit timeout',
    'properties',
    'active count',
    'type',
    'bundle id',
    'domain',
    'asid',
    'base minimum runtime',
    'runs',
    'immediate reason',
    'forks',
    'execs',
    'initialized',
    'trampolined',
    'started suspended',
    'proxy started suspended',
    'checked allocations',
    'checked allocations reason',
    'checked allocations flags',
    'last terminating signal',
    'last exit reason',
    'spawn type',
    'spawn role',
    'jetsam priority',
    'jetsam memory limit (active)',
    'jetsam memory limit (inactive)',
    'jetsam memory limit (active, soft)',
    'jetsam memory limit (inactive, soft)',
    'jetsamproperties category',
    'jetsam thread limit',
    'cpumon',
    'exponential throttling grace limit',
    'job state',
    'sanitizer flags',
  ]);
  const unsupportedTopLevelScalars = [...parsed.scalars.keys()].filter(
    (scalar) => scalar !== 'run interval' && !allowedTopLevelScalars.has(scalar),
  );
  if (unsupportedTopLevelScalars.length > 0) {
    throw new Error(
      `${description} has unsupported top-level manager scalar(s): ${unsupportedTopLevelScalars.join(', ')}`,
    );
  }
  const allowedTopLevelBlocks = new Set(['arguments', 'environment', 'semaphores']);
  const unsupportedTopLevelBlocks = [...parsed.topLevelBlocks].filter((block) => !allowedTopLevelBlocks.has(block));
  if (unsupportedTopLevelBlocks.length > 0) {
    throw new Error(
      `${description} has unsupported top-level manager block(s): ${unsupportedTopLevelBlocks.join(', ')}`,
    );
  }
  if (parsed.scalars.has('run interval')) {
    throw new Error(`${description} has an unsupported interval trigger`);
  }
  const definitionPath = parsed.scalars.get('path');
  const executable = parsed.scalars.get('program');
  const workingDirectory = parsed.scalars.get('working directory');
  const stdoutPath = parsed.scalars.get('stdout path');
  const stderrPath = parsed.scalars.get('stderr path');
  const minimumRuntime = parsed.scalars.get('minimum runtime');
  const exitTimeout = parsed.scalars.get('exit timeout');
  const properties = parsed.scalars.get('properties');
  const argv = parsed.blocks.get('arguments');
  const environmentLines = parsed.blocks.get('environment');
  const semaphoreLines = parsed.blocks.get('semaphores');
  const state = parsed.scalars.get('state');
  const mainPid = optionalRunningPid(parsed.scalars.get('pid'), description);
  const lastExitCode = optionalLaunchdExitCode(parsed.scalars.get('last exit code'), description);
  if (
    !definitionPath ||
    !executable ||
    !workingDirectory ||
    !stdoutPath ||
    !stderrPath ||
    !minimumRuntime ||
    !exitTimeout ||
    !properties ||
    !state ||
    !argv ||
    !environmentLines ||
    !semaphoreLines
  ) {
    throw new Error(`${description} omitted a required manager-visible field`);
  }
  if ((state === 'running') !== (mainPid !== null) || (state !== 'running' && state !== 'not running')) {
    throw new Error(`${description} returned contradictory state=${state} and pid=${mainPid ?? 0}`);
  }
  assertDefinitionPath(description, definitionPath, expectation.definitionPaths);
  assertCommandShape(description, executable, argv, workingDirectory, expectation);
  const environment = launchdManagerEnvironment(
    launchdMapping(environmentLines, `${description} environment`),
    expectation,
    description,
  );
  const semaphores = launchdMapping(semaphoreLines, `${description} semaphores`);
  const propertySet = new Set(
    properties
      .split('|')
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const expectedLogs = launchdLogPaths(environment.HOME, expectation.labelOrUnit);
  if (
    semaphores.size !== 1 ||
    semaphores.get('successful exit') !== '0' ||
    !propertySet.has('keepalive') ||
    !propertySet.has('runatload') ||
    minimumRuntime !== '60' ||
    exitTimeout !== '240' ||
    stdoutPath !== expectedLogs.stdout ||
    stderrPath !== expectedLogs.stderr
  ) {
    throw new Error(`${description} does not match the exact crash-only manager contract`);
  }
  const observed: LaunchdManagerContract = {
    definitionPath,
    label: expectation.labelOrUnit,
    executable,
    argv: [...argv],
    workingDirectory,
    environment,
    runAtLoad: true,
    exitTimeout: 240,
    throttleInterval: 60,
    stdoutPath,
    stderrPath,
    installId: expectation.installId,
    supervisorContract: SUPERVISOR_CONTRACT_VERSION,
    mainPid,
    state,
    lastExitCode,
    quiescent: state === 'not running' && lastExitCode === 0,
  };
  if (
    definition &&
    (definition.definitionPath !== observed.definitionPath ||
      definition.workingDirectory !== observed.workingDirectory ||
      definition.runAtLoad !== observed.runAtLoad ||
      definition.exitTimeout !== observed.exitTimeout ||
      definition.throttleInterval !== observed.throttleInterval ||
      definition.stdoutPath !== observed.stdoutPath ||
      definition.stderrPath !== observed.stderrPath ||
      !sameStringRecord(definition.environment, observed.environment) ||
      !sameCommand(definition, observed))
  ) {
    throw new Error(`${description} does not match its on-disk LaunchAgent definition`);
  }
  return observed;
}

function decodeEscape(source: string, index: number): { value: string; next: number } {
  if (source[index] !== '\\') return { value: source[index]!, next: index + 1 };
  const next = source[index + 1];
  if (next === undefined) throw new Error('trailing escape');
  if (next === 'x') {
    const hex = source.slice(index + 2, index + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('invalid hexadecimal escape');
    return { value: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 4 };
  }
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', s: ' ', '\\': '\\', '"': '"', "'": "'" };
  return { value: escapes[next] ?? next, next: index + 2 };
}

function splitSystemdWords(source: string, description: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  let active = false;
  for (let index = 0; index < source.length;) {
    const char = source[index]!;
    if (quote === null && /\s/.test(char)) {
      if (active) {
        words.push(word);
        word = '';
        active = false;
      }
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      if (quote === null) {
        quote = char;
        active = true;
        index += 1;
        continue;
      }
      if (quote === char) {
        quote = null;
        index += 1;
        continue;
      }
    }
    const decoded = decodeEscape(source, index);
    word += decoded.value;
    active = true;
    index = decoded.next;
  }
  if (quote !== null) throw new Error(`${description} contains an unterminated quote`);
  if (active) words.push(word);
  return words;
}

function decodeDefinitionSpecifiers(value: string, description: string): string {
  let decoded = '';
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '%') {
      decoded += value[index];
      continue;
    }
    if (value[index + 1] !== '%') {
      throw new Error(`${description} contains an active systemd percent specifier`);
    }
    decoded += '%';
    index += 1;
  }
  return decoded;
}

function splitSystemdDefinitionWords(source: string, description: string): string[] {
  return splitSystemdWords(source, description).map((value) => decodeDefinitionSpecifiers(value, description));
}

type ParsedSystemdUnit = Map<string, Map<string, string[]>>;

function parseSystemdUnit(source: string, description: string): ParsedSystemdUnit {
  const sections: ParsedSystemdUnit = new Map();
  let activeSection: string | undefined;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = line.match(/^\[([^\]]+)]$/);
    if (section) {
      activeSection = section[1]!;
      if (!SYSTEMD_ALLOWED_DIRECTIVES.has(activeSection) || sections.has(activeSection)) {
        throw new Error(`${description} contains an unknown or repeated [${activeSection}] section`);
      }
      sections.set(activeSection, new Map());
      continue;
    }
    if (!activeSection) throw new Error(`${description} has a directive outside a section`);
    const separator = line.indexOf('=');
    if (separator <= 0) throw new Error(`${description} contains an unknown directive: ${line}`);
    const key = line.slice(0, separator);
    if (!SYSTEMD_ALLOWED_DIRECTIVES.get(activeSection)!.has(key)) {
      throw new Error(`${description} contains unsupported ${key} in [${activeSection}]`);
    }
    const directives = sections.get(activeSection)!;
    directives.set(key, [...(directives.get(key) ?? []), line.slice(separator + 1)]);
  }
  for (const section of SYSTEMD_ALLOWED_DIRECTIVES.keys()) {
    if (!sections.has(section)) throw new Error(`${description} omitted [${section}]`);
  }
  return sections;
}

function oneDirective(directives: Map<string, string[]>, key: string, description: string): string {
  const values = directives.get(key);
  if (values?.length !== 1) throw new Error(`${description} must define exactly one ${key}`);
  return values[0]!;
}

function environmentFromValues(values: string[], description: string, definition = false): Map<string, string> {
  const environment = new Map<string, string>();
  for (const value of values) {
    const assignments = definition
      ? splitSystemdDefinitionWords(value, description)
      : splitSystemdWords(value, description);
    for (const assignment of assignments) {
      const separator = assignment.indexOf('=');
      if (separator <= 0) throw new Error(`${description} contains an invalid environment assignment`);
      const key = assignment.slice(0, separator);
      if (environment.has(key)) throw new Error(`${description} repeats environment variable ${key}`);
      environment.set(key, assignment.slice(separator + 1));
    }
  }
  return environment;
}

function managerMapToRecord(source: Map<string, string>): Record<string, unknown> {
  return Object.fromEntries(source);
}

function systemdLogPath(value: string, description: string): string {
  const words = splitSystemdDefinitionWords(value, description);
  if (words.length !== 1 || !words[0]!.startsWith('append:')) {
    throw new Error(`${description} must use one append: path`);
  }
  return words[0]!.slice('append:'.length);
}

export function inspectSystemdDefinition(
  source: string,
  definitionPath: string,
  expectation: ContractExpectation,
): SystemdDefinitionContract {
  const description = `NanoClaw systemd unit ${definitionPath}`;
  const sections = parseSystemdUnit(source, description);
  const unit = sections.get('Unit')!;
  const service = sections.get('Service')!;
  const install = sections.get('Install')!;
  const exactCounts: Array<[Map<string, string[]>, string]> = [
    [unit, 'Description'],
    [unit, 'After'],
    [service, 'Type'],
    [service, 'ExecStart'],
    [service, 'WorkingDirectory'],
    [service, 'Restart'],
    [service, 'RestartSec'],
    [service, 'KillMode'],
    [service, 'StandardOutput'],
    [service, 'StandardError'],
    [install, 'WantedBy'],
  ];
  for (const [directives, key] of exactCounts) oneDirective(directives, key, description);
  if (service.get('Environment')?.length !== SERVICE_ENVIRONMENT_KEYS.length) {
    throw new Error(`${description} must define exactly ${SERVICE_ENVIRONMENT_KEYS.length} Environment entries`);
  }

  const argv = splitSystemdDefinitionWords(oneDirective(service, 'ExecStart', description), description);
  const workingWords = splitSystemdDefinitionWords(oneDirective(service, 'WorkingDirectory', description), description);
  if (workingWords.length !== 1) throw new Error(`${description} has an ambiguous WorkingDirectory`);
  const environment = validatedServiceEnvironment(
    managerMapToRecord(environmentFromValues(service.get('Environment')!, description, true)),
    expectation,
    description,
  );
  const wantedBy = oneDirective(install, 'WantedBy', description);
  const expectedWantedBy = expectation.systemdScope === 'system' ? 'multi-user.target' : 'default.target';
  const stdoutPath = systemdLogPath(oneDirective(service, 'StandardOutput', description), description);
  const stderrPath = systemdLogPath(oneDirective(service, 'StandardError', description), description);
  if (
    oneDirective(unit, 'Description', description) !== 'NanoClaw Personal Assistant' ||
    oneDirective(unit, 'After', description) !== 'network.target' ||
    oneDirective(service, 'Type', description) !== 'simple' ||
    oneDirective(service, 'Restart', description) !== 'on-failure' ||
    oneDirective(service, 'RestartSec', description) !== '5' ||
    oneDirective(service, 'KillMode', description) !== 'process' ||
    wantedBy !== expectedWantedBy ||
    stdoutPath !== path.join(workingWords[0]!, 'logs', 'nanoclaw.log') ||
    stderrPath !== path.join(workingWords[0]!, 'logs', 'nanoclaw.error.log')
  ) {
    throw new Error(`${description} does not match the exact crash-only service contract`);
  }
  assertDefinitionPath(description, definitionPath, expectation.definitionPaths);
  const executable = argv[0] ?? '';
  assertCommandShape(description, executable, argv, workingWords[0]!, expectation);
  return {
    definitionPath,
    executable,
    argv,
    workingDirectory: workingWords[0]!,
    environment,
    serviceType: 'simple',
    restart: 'on-failure',
    restartSeconds: 5,
    killMode: 'process',
    stdoutPath,
    stderrPath,
    wantedBy: expectedWantedBy,
    installId: expectation.installId,
    supervisorContract: SUPERVISOR_CONTRACT_VERSION,
  };
}

export const SYSTEMD_MANAGER_PROPERTIES = [
  'LoadState',
  'ActiveState',
  'SubState',
  'MainPID',
  'Job',
  'FragmentPath',
  'DropInPaths',
  'ExecStart',
  'ExecStartPre',
  'ExecStartPost',
  'ExecStop',
  'ExecStopPost',
  'ExecReload',
  'WorkingDirectory',
  'Environment',
  'EnvironmentFiles',
  'StandardOutput',
  'StandardError',
  'NeedDaemonReload',
  'Restart',
  'RestartUSec',
  'RestartForceExitStatus',
  'RestartPreventExitStatus',
  'SuccessExitStatus',
  'Type',
  'KillMode',
] as const;

export type SystemdManagerProperties = Record<(typeof SYSTEMD_MANAGER_PROPERTIES)[number], string>;

/**
 * Properties systemd prints only when the unit sets them. systemd 259 (Ubuntu
 * 25.10, the Oracle server) drops an unset `ExecStartPre=` from `systemctl
 * show` output instead of printing an empty value, which older versions did.
 * Treating that omission as a broken manager response made every start on that
 * host fail with "supervisor ownership is ambiguous".
 *
 * An omitted optional property means "not configured", which is exactly what an
 * empty value meant before, so the ownership checks below read the same thing.
 * The remaining properties stay mandatory: a response missing LoadState or
 * ExecStart really is untrustworthy.
 */
const SYSTEMD_OPTIONAL_PROPERTIES: ReadonlySet<string> = new Set([
  'ExecStartPre',
  'ExecStartPost',
  'ExecStop',
  'ExecStopPost',
  'ExecReload',
  'EnvironmentFiles',
  'DropInPaths',
  'Job',
  'Environment',
  'RestartForceExitStatus',
  'RestartPreventExitStatus',
  'SuccessExitStatus',
]);

export function parseSystemdManagerProperties(source: string, description: string): SystemdManagerProperties {
  const parsed = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) throw new Error(`${description} returned an unknown systemctl show line`);
    const key = line.slice(0, separator);
    if (!(SYSTEMD_MANAGER_PROPERTIES as readonly string[]).includes(key)) {
      throw new Error(`${description} returned unknown systemd property ${key}`);
    }
    if (parsed.has(key)) throw new Error(`${description} repeated systemd property ${key}`);
    parsed.set(key, line.slice(separator + 1));
  }
  const omitted = SYSTEMD_MANAGER_PROPERTIES.filter(
    (property) => !parsed.has(property) && !SYSTEMD_OPTIONAL_PROPERTIES.has(property),
  );
  if (omitted.length > 0) throw new Error(`${description} omitted ${omitted.join(', ')}`);
  if (parsed.get('LoadState')!.trim() === '') throw new Error(`${description} returned an empty LoadState`);
  return Object.fromEntries(
    SYSTEMD_MANAGER_PROPERTIES.map((property) => [property, parsed.get(property) ?? '']),
  ) as SystemdManagerProperties;
}

function effectiveManagerValue(value: string): boolean {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return (
    normalized !== '' && normalized !== '{}' && normalized !== '{ }' && normalized !== '[]' && normalized !== '[ ]'
  );
}

export function systemdManagerHasDefinition(properties: SystemdManagerProperties): boolean {
  return (
    properties.LoadState !== 'not-found' ||
    effectiveManagerValue(properties.Job) ||
    effectiveManagerValue(properties.FragmentPath) ||
    effectiveManagerValue(properties.DropInPaths) ||
    effectiveManagerValue(properties.ExecStart) ||
    effectiveManagerValue(properties.ExecStartPre) ||
    effectiveManagerValue(properties.ExecStartPost) ||
    effectiveManagerValue(properties.ExecStop) ||
    effectiveManagerValue(properties.ExecStopPost) ||
    effectiveManagerValue(properties.ExecReload) ||
    effectiveManagerValue(properties.WorkingDirectory) ||
    effectiveManagerValue(properties.Environment) ||
    effectiveManagerValue(properties.EnvironmentFiles) ||
    properties.StandardOutput !== 'inherit' ||
    properties.StandardError !== 'inherit' ||
    (effectiveManagerValue(properties.Restart) && properties.Restart !== 'no') ||
    properties.RestartUSec !== '100ms' ||
    effectiveManagerValue(properties.RestartForceExitStatus) ||
    effectiveManagerValue(properties.RestartPreventExitStatus) ||
    effectiveManagerValue(properties.SuccessExitStatus) ||
    effectiveManagerValue(properties.Type) ||
    properties.KillMode !== 'control-group'
  );
}

function extractBraceRecords(source: string, description: string): string[] {
  const records: string[] = [];
  let index = 0;
  while (index < source.length) {
    while (index < source.length && /[\s;]/.test(source[index]!)) index += 1;
    if (index >= source.length) break;
    if (source[index] !== '{') throw new Error(`${description} contains an unknown ExecStart representation`);
    const start = index;
    let depth = 0;
    let quote: '"' | "'" | null = null;
    for (; index < source.length; index += 1) {
      const char = source[index]!;
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = quote === null ? char : quote === char ? null : quote;
        continue;
      }
      if (quote !== null) continue;
      if (char === '{') depth += 1;
      if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          records.push(source.slice(start + 1, index));
          index += 1;
          break;
        }
      }
    }
    if (depth !== 0 || quote !== null) {
      throw new Error(`${description} contains an incomplete ExecStart representation`);
    }
  }
  return records;
}

function splitTopLevelSemicolons(source: string, description: string): string[] {
  const fields: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = quote === null ? char : quote === char ? null : quote;
      continue;
    }
    if (quote !== null) continue;
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === ';' && depth === 0) {
      const value = source.slice(start, index).trim();
      if (value) fields.push(value);
      start = index + 1;
    }
    if (depth < 0) throw new Error(`${description} contains an unbalanced ExecStart field`);
  }
  if (depth !== 0 || quote !== null) throw new Error(`${description} contains an incomplete ExecStart field`);
  const tail = source.slice(start).trim();
  if (tail) fields.push(tail);
  return fields;
}

function parseManagerExecStart(source: string, description: string): { executable: string; argv: string[] } {
  const records = extractBraceRecords(source.trim(), description);
  if (records.length !== 1) throw new Error(`${description} must expose exactly one ExecStart command`);
  const fields = new Map<string, string>();
  const knownFields = new Set(['path', 'argv[]', 'ignore_errors', 'start_time', 'stop_time', 'pid', 'code', 'status']);
  for (const field of splitTopLevelSemicolons(records[0]!, description)) {
    const assignment = field.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (!assignment) throw new Error(`${description} contains an unknown ExecStart field`);
    const key = assignment[1]!.trim();
    if (!knownFields.has(key)) throw new Error(`${description} contains unknown ExecStart field ${key}`);
    if (fields.has(key)) throw new Error(`${description} repeats ExecStart field ${key}`);
    fields.set(key, assignment[2]!.trim());
  }
  const pathWords = splitSystemdWords(fields.get('path') ?? '', description);
  if (pathWords.length !== 1) throw new Error(`${description} has an ambiguous ExecStart path`);
  const argvSource = fields.get('argv[]');
  if (argvSource === undefined) throw new Error(`${description} omitted ExecStart argv[]`);
  let argv: string[];
  if (argvSource.startsWith('{')) {
    const argvRecords = extractBraceRecords(argvSource, description);
    if (argvRecords.length !== 1) throw new Error(`${description} has an ambiguous braced argv[]`);
    argv = splitTopLevelSemicolons(argvRecords[0]!, description).map((word) => {
      const decoded = splitSystemdWords(word, description);
      if (decoded.length !== 1) throw new Error(`${description} contains an ambiguous braced argv[] value`);
      return decoded[0]!;
    });
  } else {
    argv = splitSystemdWords(argvSource, description);
  }
  return { executable: pathWords[0]!, argv };
}

const SYSTEMD_EMPTY_MANAGER_PROPERTIES = [
  'DropInPaths',
  'ExecStartPre',
  'ExecStartPost',
  'ExecStop',
  'ExecStopPost',
  'ExecReload',
  'EnvironmentFiles',
  'RestartForceExitStatus',
  'RestartPreventExitStatus',
  'SuccessExitStatus',
] as const;

const SYSTEMD_SERVICE_STATE_PAIRS = new Map<string, ReadonlySet<string>>([
  ['inactive', new Set(['dead', 'dead-before-auto-restart', 'dead-resources-pinned'])],
  ['activating', new Set(['condition', 'start-pre', 'start', 'start-post', 'auto-restart', 'auto-restart-queued'])],
  ['active', new Set(['running', 'exited'])],
  ['refreshing', new Set(['refresh-extensions', 'refresh-credentials', 'mounting'])],
  ['reloading', new Set(['reload', 'reload-signal', 'reload-notify', 'reload-post'])],
  [
    'deactivating',
    new Set([
      'stop',
      'stop-watchdog',
      'stop-sigterm',
      'stop-sigkill',
      'stop-post',
      'final-watchdog',
      'final-sigterm',
      'final-sigkill',
    ]),
  ],
  ['failed', new Set(['failed', 'failed-before-auto-restart'])],
  ['maintenance', new Set(['cleaning'])],
]);

const SYSTEMD_POSITIVE_PID_PAIRS = new Set([
  'activating/start',
  'activating/start-post',
  'active/running',
  'refreshing/refresh-extensions',
  'refreshing/refresh-credentials',
  'refreshing/mounting',
  'reloading/reload',
  'reloading/reload-signal',
  'reloading/reload-notify',
  'reloading/reload-post',
  'deactivating/stop',
  'deactivating/stop-watchdog',
  'deactivating/stop-sigterm',
  'deactivating/stop-sigkill',
  'deactivating/stop-post',
  'deactivating/final-watchdog',
  'deactivating/final-sigterm',
  'deactivating/final-sigkill',
]);

const SYSTEMD_REQUIRED_PID_STATES = new Set(['active', 'refreshing', 'reloading']);

function systemdJobId(value: string, description: string): number | null {
  // systemctl's official printer renders the D-Bus Job=(uo) property as an
  // empty value for (0, "/") and as the uint32 job id for queued/running work.
  if (value === '') return null;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${description} returned an invalid Job`);
  const jobId = Number(value);
  if (!Number.isSafeInteger(jobId) || jobId > 0xffff_ffff) {
    throw new Error(`${description} returned an unsafe Job`);
  }
  return jobId;
}

function assertAbsentSystemdManager(properties: SystemdManagerProperties, description: string): void {
  if (
    properties.LoadState !== 'not-found' ||
    properties.ActiveState !== 'inactive' ||
    properties.SubState !== 'dead' ||
    properties.MainPID !== '0' ||
    properties.Job !== '' ||
    effectiveManagerValue(properties.FragmentPath) ||
    effectiveManagerValue(properties.DropInPaths) ||
    effectiveManagerValue(properties.ExecStart) ||
    effectiveManagerValue(properties.ExecStartPre) ||
    effectiveManagerValue(properties.ExecStartPost) ||
    effectiveManagerValue(properties.ExecStop) ||
    effectiveManagerValue(properties.ExecStopPost) ||
    effectiveManagerValue(properties.ExecReload) ||
    effectiveManagerValue(properties.WorkingDirectory) ||
    effectiveManagerValue(properties.Environment) ||
    effectiveManagerValue(properties.EnvironmentFiles) ||
    properties.StandardOutput !== 'inherit' ||
    properties.StandardError !== 'inherit' ||
    properties.Restart !== 'no' ||
    properties.RestartUSec !== '100ms' ||
    effectiveManagerValue(properties.RestartForceExitStatus) ||
    effectiveManagerValue(properties.RestartPreventExitStatus) ||
    effectiveManagerValue(properties.SuccessExitStatus) ||
    effectiveManagerValue(properties.Type) ||
    properties.KillMode !== 'control-group' ||
    properties.NeedDaemonReload !== 'no'
  ) {
    throw new Error(`${description} returned a contradictory not-found manager state`);
  }
}

export function inspectSystemdManager(
  source: string,
  expectation: ContractExpectation,
  definition?: SystemdDefinitionContract,
): SystemdManagerContract | null {
  const description = `cached NanoClaw systemd unit ${expectation.labelOrUnit}`;
  const properties = parseSystemdManagerProperties(source, description);
  const jobId = systemdJobId(properties.Job, description);
  if (!systemdManagerHasDefinition(properties)) {
    assertAbsentSystemdManager(properties, description);
    return null;
  }
  if (properties.LoadState !== 'loaded') {
    throw new Error(`${description} has non-loaded LoadState=${properties.LoadState}`);
  }
  for (const property of SYSTEMD_EMPTY_MANAGER_PROPERTIES) {
    if (effectiveManagerValue(properties[property])) {
      throw new Error(`${description} has unsupported effective ${property}`);
    }
  }
  if (!/^\d+$/.test(properties.MainPID)) {
    throw new Error(`${description} returned an invalid MainPID`);
  }
  const rawMainPid = Number(properties.MainPID);
  if (!Number.isSafeInteger(rawMainPid) || rawMainPid > 2_147_483_647) {
    throw new Error(`${description} returned an unsafe MainPID`);
  }
  if (!SYSTEMD_SERVICE_STATE_PAIRS.get(properties.ActiveState)?.has(properties.SubState)) {
    throw new Error(
      `${description} returned contradictory ActiveState=${properties.ActiveState} and SubState=${properties.SubState}`,
    );
  }
  if (properties.ActiveState === 'active' && properties.SubState === 'exited') {
    throw new Error(`${description} cannot be active/exited under the required Type=simple contract`);
  }
  const statePair = `${properties.ActiveState}/${properties.SubState}`;
  if (rawMainPid > 0 && !SYSTEMD_POSITIVE_PID_PAIRS.has(statePair)) {
    throw new Error(`${description} exposes MainPID ${rawMainPid} while state=${statePair}`);
  }
  if (rawMainPid === 0 && SYSTEMD_REQUIRED_PID_STATES.has(properties.ActiveState)) {
    throw new Error(`${description} has no MainPID while state=${statePair}`);
  }
  const command = parseManagerExecStart(properties.ExecStart, description);
  const environment = validatedServiceEnvironment(
    managerMapToRecord(environmentFromValues([properties.Environment], description)),
    expectation,
    description,
  );
  if (
    properties.Restart !== 'on-failure' ||
    properties.RestartUSec !== '5s' ||
    properties.Type !== 'simple' ||
    properties.KillMode !== 'process' ||
    properties.StandardOutput !== 'append' ||
    properties.StandardError !== 'append' ||
    properties.NeedDaemonReload !== 'no'
  ) {
    throw new Error(`${description} does not match the exact crash-only manager contract`);
  }
  assertDefinitionPath(description, properties.FragmentPath, expectation.definitionPaths);
  assertCommandShape(description, command.executable, command.argv, properties.WorkingDirectory, expectation);
  const scope = expectation.systemdScope ?? 'user';
  const workingDirectory = properties.WorkingDirectory;
  const observed: SystemdManagerContract = {
    definitionPath: properties.FragmentPath,
    executable: command.executable,
    argv: command.argv,
    workingDirectory,
    environment,
    serviceType: 'simple',
    restart: 'on-failure',
    restartSeconds: 5,
    killMode: 'process',
    stdoutPath: path.join(workingDirectory, 'logs', 'nanoclaw.log'),
    stderrPath: path.join(workingDirectory, 'logs', 'nanoclaw.error.log'),
    wantedBy: scope === 'system' ? 'multi-user.target' : 'default.target',
    installId: expectation.installId,
    supervisorContract: SUPERVISOR_CONTRACT_VERSION,
    loadState: 'loaded',
    mainPid: rawMainPid === 0 ? null : rawMainPid,
    jobId,
    activeState: properties.ActiveState,
    subState: properties.SubState,
    quiescent: properties.ActiveState === 'inactive' && properties.SubState === 'dead' && jobId === null,
  };
  if (
    definition &&
    (definition.definitionPath !== observed.definitionPath ||
      definition.workingDirectory !== observed.workingDirectory ||
      definition.serviceType !== observed.serviceType ||
      definition.restart !== observed.restart ||
      definition.restartSeconds !== observed.restartSeconds ||
      definition.killMode !== observed.killMode ||
      definition.stdoutPath !== observed.stdoutPath ||
      definition.stderrPath !== observed.stderrPath ||
      definition.wantedBy !== observed.wantedBy ||
      !sameStringRecord(definition.environment, observed.environment) ||
      !sameCommand(definition, observed))
  ) {
    throw new Error(`${description} does not match its on-disk systemd definition`);
  }
  return observed;
}
