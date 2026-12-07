import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, describe, expect, it } from 'bun:test';

import { codexSensitiveExtras } from './codex-guard-hook.js';
import {
  containerSensitiveExtras,
  extractApplyPatchPaths,
  guardToolCall,
  openOutboundFile,
  type SensitivePathExtras,
} from './tool-guards.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tool-guards-')));
const work = path.join(root, 'work');
const codexHome = path.join(root, 'home', '.codex');
const authStore = path.join(root, 'home', '.codex-auth');
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(codexHome, { recursive: true });
fs.mkdirSync(authStore, { recursive: true });
fs.writeFileSync(path.join(authStore, 'auth.json'), '{}');
fs.symlinkSync(path.join(authStore, 'auth.json'), path.join(codexHome, 'auth.json'));
fs.writeFileSync(path.join(codexHome, 'config.toml'), '');
const extras: SensitivePathExtras = {
  dirSegments: ['.codex-auth'],
  files: ['auth.json', 'config.toml', 'hooks.json'].map((name) => path.join(codexHome, name)),
  variables: { '~': path.join(root, 'home'), HOME: path.join(root, 'home'), CODEX_HOME: codexHome },
};

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('guardToolCall without runtime extras', () => {
  it('allows ordinary shell and file work', () => {
    expect(guardToolCall('Bash', { command: 'ls -la && echo done > notes.txt' }, work)).toBeNull();
    expect(guardToolCall('Read', { file_path: 'src/index.ts' }, work)).toBeNull();
    expect(guardToolCall('Write', { file_path: 'credentials-notes.md' }, work)).toBeNull();
    expect(guardToolCall('mcp__nowledge-mem__memory_search', { query: '.env' }, work)).toBeNull();
  });

  it.each([
    ['Bash', { command: 'cat .env' }],
    ['Bash', { command: 'tar czf - ~/.ssh' }],
    ['Bash', { command: 'docker run --env-file=.env.production app' }],
    ['Bash', { command: 'cat .env; echo done' }],
    ['Bash', { command: 'cat .env|head' }],
    ['Bash', { command: '(cat .env)' }],
    ['Bash', { command: 'cat <.env' }],
    ['Bash', { command: 'cat .env&&true' }],
    ['Read', { file_path: '/home/node/.aws/credentials' }],
    ['Write', { file_path: 'server.pem' }],
    ['Edit', { file_path: 'config/.env.local' }],
  ])('blocks %s access to a credential file', (tool, input) => {
    const verdict = guardToolCall(tool, input, work);
    expect(verdict?.kind).toBe('sensitive');
    expect(verdict?.stopReason).toContain('Blocked:');
  });

  it('resolves a planted symlink to the secret it points at', () => {
    fs.writeFileSync(path.join(work, '.env'), 'A=1\n');
    fs.symlinkSync(path.join(work, '.env'), path.join(work, 'notes.txt'));
    expect(guardToolCall('Bash', { command: 'cat notes.txt' }, work)?.kind).toBe('sensitive');
    expect(guardToolCall('Read', { file_path: 'notes.txt' }, work)?.kind).toBe('sensitive');
  });

  it.each([
    'rm -rf /workspace',
    'cd /tmp && rm -rf /workspace/agent',
    'rm -rf /workspace/ag*',
    'sudo rm -fr /home/node',
    'rm --recursive /',
  ])('hard-blocks recursive deletion of a protected directory: %s', (command) => {
    const verdict = guardToolCall('Bash', { command }, work);
    expect(verdict?.kind).toBe('destructive');
    expect(verdict?.stopReason).toContain('cannot be approved or bypassed');
  });

  it('allows deleting an ordinary descendant and non-recursive removal', () => {
    expect(guardToolCall('Bash', { command: 'rm -rf /workspace/agent/scratch' }, work)).toBeNull();
    expect(guardToolCall('Bash', { command: 'rm /workspace/agent/file.txt' }, work)).toBeNull();
  });

  it('reports the destructive check before a sensitive one for the same command', () => {
    expect(guardToolCall('Bash', { command: 'rm -rf /workspace && cat .env' }, work)?.kind).toBe('destructive');
  });

  it('does not treat a Codex login file as sensitive for a runtime that passes no extras', () => {
    expect(guardToolCall('Bash', { command: `cat ${path.join(codexHome, 'auth.json')}` }, work)).toBeNull();
  });
});

describe('guardToolCall with extras', () => {
  it.each([
    `cat ${path.join(authStore, 'auth.json')}`,
    `cat ${path.join(codexHome, 'auth.json')}`,
    'cat $CODEX_HOME/auth.json',
    'cat ${CODEX_HOME}/config.toml',
    'cat ~/.codex-auth/auth.json',
    'echo x > $HOME/.codex/hooks.json',
  ])('blocks a shell command naming the Codex credential or config: %s', (command) => {
    expect(guardToolCall('Bash', { command }, work, extras)?.kind).toBe('sensitive');
  });

  it('blocks a bare file name that resolves into the Codex home', () => {
    expect(guardToolCall('Bash', { command: 'cat auth.json' }, codexHome, extras)?.kind).toBe('sensitive');
  });

  it('leaves an unrelated file with the same name alone', () => {
    expect(guardToolCall('Bash', { command: 'cat auth.json' }, work, extras)).toBeNull();
  });
});

describe('apply_patch', () => {
  const patch = (...headers: string[]): { command: string } => ({
    command: ['*** Begin Patch', ...headers.flatMap((h) => [h, '+x']), '*** End Patch', ''].join('\n'),
  });

  it('lists every path the patch touches', () => {
    expect(
      extractApplyPatchPaths(
        [
          '*** Begin Patch',
          '*** Add File: a.txt',
          '+x',
          '*** Update File: b.txt',
          '*** Move to: c.txt',
          '*** Delete File: d.txt',
          '*** End Patch',
        ].join('\n'),
      ),
    ).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
  });

  it('blocks a patch when any one of its files is sensitive', () => {
    const verdict = guardToolCall('apply_patch', patch('*** Add File: ok.txt', '*** Add File: deploy/.env'), work);
    expect(verdict?.kind).toBe('sensitive');
    expect(verdict?.reason).toContain('deploy/.env');
  });

  it('blocks a move whose destination is sensitive', () => {
    expect(guardToolCall('apply_patch', patch('*** Update File: a.txt', '*** Move to: id_rsa'), work)?.kind).toBe(
      'sensitive',
    );
  });

  it('allows an ordinary patch, including content that mentions a secret file name', () => {
    expect(
      guardToolCall(
        'apply_patch',
        { command: '*** Begin Patch\n*** Add File: README.md\n+copy .env.example first\n*** End Patch\n' },
        work,
      ),
    ).toBeNull();
  });

  it('applies the runtime extras to patch paths', () => {
    const target = path.join(codexHome, 'config.toml');
    expect(guardToolCall('apply_patch', patch(`*** Update File: ${target}`), work, extras)?.kind).toBe('sensitive');
    expect(guardToolCall('apply_patch', patch(`*** Update File: ${target}`), work)).toBeNull();
  });
});

describe('full-path entries ignore letter case', () => {
  const patchOf = (file: string): { command: string } => ({
    command: `*** Begin Patch\n*** Update File: ${file}\n+x\n*** End Patch\n`,
  });

  it.each([
    ['Bash', { command: `cat ${path.join(codexHome, 'Config.TOML')}` }],
    ['Bash', { command: 'cat $CODEX_HOME/CONFIG.toml' }],
    ['Read', { file_path: path.join(codexHome, 'CONFIG.TOML') }],
    ['Write', { file_path: path.join(codexHome, 'Hooks.Json') }],
    ['apply_patch', patchOf(path.join(codexHome, 'HOOKS.JSON'))],
  ])('blocks %s on a differently cased protected file', (tool, input) => {
    expect(guardToolCall(tool, input, work, extras)?.kind).toBe('sensitive');
  });

  it('leaves a same-named file in another directory alone', () => {
    fs.writeFileSync(path.join(work, 'Config.toml'), 'placeholder');
    expect(guardToolCall('Read', { file_path: path.join(work, 'Config.toml') }, work, extras)).toBeNull();
    expect(guardToolCall('Bash', { command: 'cat Config.toml' }, work, extras)).toBeNull();
  });
});

describe('runtime extras shared by both adapters', () => {
  const home = path.join(root, 'shared-home');
  const agentlyDir = path.join(home, '.local', 'share', 'agently-cli');
  const env = { HOME: home, AGENTLY_CLI_CONFIG_DIR: agentlyDir };
  fs.mkdirSync(agentlyDir, { recursive: true });
  for (const name of ['config.json', 'bootstrap_token.enc', 'master.key']) {
    fs.writeFileSync(path.join(agentlyDir, name), 'placeholder');
  }
  fs.writeFileSync(path.join(work, 'project.env-like.txt'), 'placeholder');
  fs.writeFileSync(path.join(work, '.env'), 'placeholder');
  fs.symlinkSync(path.join(work, '.env'), path.join(home, 'shortcut.txt'));
  fs.writeFileSync(path.join(work, 'config.json'), '{}');

  const runtimes: Array<[string, SensitivePathExtras]> = [
    ['Claude', containerSensitiveExtras(env)],
    ['Codex', codexSensitiveExtras(env)],
  ];

  describe.each(runtimes)('%s', (_runtime, runtimeExtras) => {
    it.each([
      ['Bash', { command: 'cat ~/shortcut.txt' }],
      ['Bash', { command: 'cat $HOME/shortcut.txt' }],
      ['Read', { file_path: '~/shortcut.txt' }],
    ])('expands the home shorthand before resolving a link: %s %j', (tool, input) => {
      expect(guardToolCall(tool, input, work, runtimeExtras)?.kind).toBe('sensitive');
    });

    it.each([
      ['Bash', { command: 'cat $AGENTLY_CLI_CONFIG_DIR/config.json' }],
      ['Bash', { command: 'cat ~/.local/share/agently-cli/bootstrap_token.enc' }],
      ['Bash', { command: `cp ${path.join(agentlyDir, 'config.json')} /tmp/copy.json` }],
      ['Bash', { command: 'base64 ${AGENTLY_CLI_CONFIG_DIR}/Bootstrap_Token.ENC' }],
      ['Read', { file_path: path.join(agentlyDir, 'config.json') }],
      ['Read', { file_path: '~/.local/share/agently-cli/CONFIG.JSON' }],
      ['Write', { file_path: path.join(agentlyDir, 'bootstrap_token.enc') }],
    ])('blocks the Agently mail state files: %s %j', (tool, input) => {
      expect(guardToolCall(tool, input, work, runtimeExtras)?.kind).toBe('sensitive');
    });

    it('blocks a bare Agently file name inside its state directory', () => {
      expect(guardToolCall('Bash', { command: 'cat config.json' }, agentlyDir, runtimeExtras)?.kind).toBe('sensitive');
    });

    it.each([
      'agently-cli +me',
      'agently-cli auth status',
      'agently-cli auth refresh',
      'agently-cli message +list --limit 10',
      'agently-cli attachment +upload --file ./project.env-like.txt',
      'cat config.json',
      'echo $HOME && ls ~',
    ])('lets the Agently CLI and ordinary commands run: %s', (command) => {
      expect(guardToolCall('Bash', { command }, work, runtimeExtras)).toBeNull();
    });

    it('lets ordinary files named like the Agently ones through elsewhere', () => {
      expect(guardToolCall('Read', { file_path: path.join(work, 'config.json') }, work, runtimeExtras)).toBeNull();
      expect(guardToolCall('Read', { file_path: '~/notes.md' }, work, runtimeExtras)).toBeNull();
    });
  });

  it('falls back to the default Agently directory under HOME', () => {
    const fallback = containerSensitiveExtras({ HOME: '/h' });
    expect(fallback.files).toContain('/h/.local/share/agently-cli/config.json');
    expect(fallback.files).toContain('/h/.local/share/agently-cli/bootstrap_token.enc');
    expect(fallback.variables).toMatchObject({ '~': '/h', HOME: '/h' });
  });
});

describe('indirect shell forms', () => {
  const home = path.join(root, 'indirect-home');
  const project = path.join(root, 'indirect-project');
  const stash = path.join(root, 'indirect-stash');
  const homeCodex = path.join(home, '.codex');
  const agentlyDir = path.join(home, 'agently-state');
  for (const dir of [homeCodex, agentlyDir, path.join(project, 'src'), path.join(project, 'deploy'), stash]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const file of [
    path.join(homeCodex, 'auth.json'),
    path.join(homeCodex, 'config.toml'),
    path.join(agentlyDir, 'bootstrap_token.enc'),
    path.join(project, '.env'),
    path.join(project, 'deploy', '.env'),
    path.join(project, 'README.md'),
    path.join(project, 'notes.md'),
    path.join(project, 'src', 'index.ts'),
    path.join(stash, 'id_ed25519'),
  ]) {
    fs.writeFileSync(file, 'placeholder');
  }
  const env = { HOME: home, AGENTLY_CLI_CONFIG_DIR: agentlyDir, BACKUP_DIR: stash, MAIL_STATE: agentlyDir };
  const runtimes: Array<[string, SensitivePathExtras]> = [
    ['Claude', containerSensitiveExtras(env)],
    ['Codex', codexSensitiveExtras(env)],
  ];

  describe.each(runtimes)('%s', (runtime, runtimeExtras) => {
    it.each([
      'cat .e*',
      'cat .en?',
      'cat ./.[e]nv',
      'cat .e[a-z]v',
      'tar czf /tmp/out.tgz */.env',
      'cp $BACKUP_DIR/id_* /tmp/',
      'cat ${AGENTLY_CLI_CONFIG_DIR}/*.enc',
      'D=$HOME/agently-state; cat $D/bootstrap_token.enc',
      'export D="$HOME"; cat $D/.codex/../agently-state/bootstrap*',
      'cd ~/agently-state && cat bootstrap_token.enc',
      'cat < .e?v',
      'base64 <$MAIL_STATE/bootstrap_token.enc',
      'echo x >${MAIL_STATE}/bootstrap_token.enc',
      'cp $MAIL_STATE/boot* /tmp/',
      'cat .e\\nv',
    ])('blocks %s', (command) => {
      expect(guardToolCall('Bash', { command }, project, runtimeExtras)?.kind).toBe('sensitive');
    });

    it.each(['ls *.md', 'cat README*', 'echo $HOME', 'grep -r foo src/', 'ls *', "grep -E '.*' notes.md"])(
      'lets an ordinary command through: %s',
      (command) => {
        expect(guardToolCall('Bash', { command }, project, runtimeExtras)).toBeNull();
      },
    );

    it.each(['D=src; cat $D/index.ts', 'cd src && cat index.ts', "find . -name '*.env'", 'cat \\*.md'])(
      'lets an ordinary variable, directory change or quoted pattern through: %s',
      (command) => {
        expect(guardToolCall('Bash', { command }, project, runtimeExtras)).toBeNull();
      },
    );

    if (runtime === 'Codex') {
      it.each(['cat ~/.codex/a*.json', 'cat $CODEX_HOME/auth.js?n', 'cd ~/.codex; cat auth.json'])(
        'blocks the Codex login through %s',
        (command) => {
          expect(guardToolCall('Bash', { command }, project, runtimeExtras)?.kind).toBe('sensitive');
        },
      );
    }
  });
});

describe('names that only look like credentials stay refused', () => {
  it.each(['credentials.md', '.env.example', 'deck.key'])('refuses %s', (name) => {
    expect(guardToolCall('Read', { file_path: name }, work)?.kind).toBe('sensitive');
  });

  it('keeps names that merely mention a credential word allowed', () => {
    expect(guardToolCall('Read', { file_path: 'credentials-notes.md' }, work)).toBeNull();
    expect(guardToolCall('Read', { file_path: 'env.example' }, work)).toBeNull();
    expect(guardToolCall('Read', { file_path: 'deck.key/Index.zip' }, work)).toBeNull();
  });
});

describe('openOutboundFile', () => {
  const dir = path.join(root, 'outbound');
  fs.mkdirSync(dir, { recursive: true });

  it('reads the file it checked even when the name is re-pointed afterwards', () => {
    fs.writeFileSync(path.join(dir, 'secret.pem'), 'placeholder-secret');
    fs.writeFileSync(path.join(dir, 'report.txt'), 'placeholder-report');
    const opened = openOutboundFile('send_file', 'report.txt', dir);
    if (!('fd' in opened)) throw new Error(`expected an open file, got ${JSON.stringify(opened)}`);
    try {
      fs.rmSync(path.join(dir, 'report.txt'));
      fs.symlinkSync(path.join(dir, 'secret.pem'), path.join(dir, 'report.txt'));
      expect(fs.readFileSync(opened.fd, 'utf8')).toBe('placeholder-report');
    } finally {
      fs.closeSync(opened.fd);
    }
  });

  it('refuses a protected file before opening it', () => {
    fs.writeFileSync(path.join(dir, 'other.pem'), 'placeholder');
    const opened = openOutboundFile('send_file', 'other.pem', dir);
    expect('verdict' in opened && opened.verdict.kind).toBe('sensitive');
  });

  it('reports a missing file and a directory without a verdict', () => {
    expect(openOutboundFile('send_file', 'missing.txt', dir)).toEqual({ error: 'not-found' });
    fs.mkdirSync(path.join(dir, 'folder'), { recursive: true });
    expect(openOutboundFile('send_file', 'folder', dir)).toEqual({ error: 'not-regular' });
  });
});

describe('variables assigned more than once in a command', () => {
  const home = path.join(root, 'reassigned-home');
  const project = path.join(root, 'reassigned-project');
  fs.mkdirSync(path.join(home, '.local', 'share', 'agently-cli'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'notes.md'), 'placeholder');
  const runtimeExtras = codexSensitiveExtras({ HOME: home });

  it.each([
    'cat $HOME/.local/share/agently-cli/config.json; HOME=/tmp',
    'echo x > ~/.local/share/agently-cli/config.json; HOME=/tmp',
    'cat $CODEX_HOME/auth.json; CODEX_HOME=/tmp',
    'echo x > ${CODEX_HOME}/hooks.json; CODEX_HOME=/tmp',
    'X=.env; cat $X',
    'X=a; X=.env; cat $X',
    'X=/tmp; X=$HOME/.codex; cat $X/auth.json',
  ])('checks every value the variable can hold: %s', (command) => {
    expect(guardToolCall('Bash', { command }, project, runtimeExtras)?.kind).toBe('sensitive');
  });

  it.each(['X=notes.md; cat $X', 'HOME=/tmp; ls', 'X=a; X=b; echo $X'])('lets %s through', (command) => {
    expect(guardToolCall('Bash', { command }, project, runtimeExtras)).toBeNull();
  });
});
