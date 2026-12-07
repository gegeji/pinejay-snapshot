import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const dbDir = join('/tmp', `nanoclaw-live-${Date.now()}`);
mkdirSync(dbDir, { recursive: true });
spawnSync('chmod', ['777', dbDir]);
const dbPath = join(dbDir, 'live.db');

for (const journalMode of ['DELETE', 'WAL']) {
  console.log(`\n=== ${journalMode} ===`);
  rmSync(dbPath, { force: true });
  rmSync(dbPath + '-wal', { force: true });
  rmSync(dbPath + '-shm', { force: true });
  rmSync(dbPath + '-journal', { force: true });

  const db = new Database(dbPath);
  db.pragma(`journal_mode = ${journalMode}`);
  db.pragma('synchronous = FULL');
  db.exec('CREATE TABLE msgs (seq INTEGER PRIMARY KEY, content TEXT)');
  db.close();

  const contProc = spawn(
    'docker',
    [
      'run',
      '--rm',
      '-w',
      '/app',
      '-v',
      `${dbDir}:/workspace`,
      '--entrypoint',
      'node',
      'nanoclaw-agent:latest',
      '-e',
      `const Database = require('better-sqlite3');
     const db = new Database('/workspace/live.db', { readonly: true });
     db.pragma('busy_timeout = 2000');
     const stmt = db.prepare('SELECT COUNT(*) as n, MAX(seq) as hi FROM msgs');
     let count = 0;
     const timer = setInterval(() => {
       const r = stmt.get();
       console.log('poll t=' + (Date.now() % 100000) + ' count=' + r.n + ' max=' + r.hi);
       if (++count >= 10) { clearInterval(timer); db.close(); }
     }, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  contProc.stdout.on('data', (d) => process.stdout.write(`  [cont] ${d}`));
  contProc.stderr.on('data', (d) => process.stderr.write(`  [cont-err] ${d}`));

  await sleep(2000);

  for (let i = 1; i <= 8; i++) {
    const h = new Database(dbPath);
    h.pragma(`journal_mode = ${journalMode}`);
    h.pragma('synchronous = FULL');
    h.prepare('INSERT INTO msgs (seq, content) VALUES (?, ?)').run(i, `msg-${i}`);
    h.close();
    console.log(`  [host] wrote+closed seq=${i} t=${Date.now() % 100000}`);
    await sleep(1000);
  }

  await new Promise<void>((res) => contProc.once('exit', () => res()));
}

rmSync(dbDir, { recursive: true, force: true });
