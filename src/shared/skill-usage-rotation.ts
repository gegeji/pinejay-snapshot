import fs from 'fs';
import path from 'path';

function readFrom(fd: number, start: number): Buffer {
  const size = fs.fstatSync(fd).size;
  if (size <= start) return Buffer.alloc(0);
  const buf = Buffer.alloc(size - start);
  const read = fs.readSync(fd, buf, 0, buf.length, start);
  return buf.subarray(0, read);
}

export function rotateSkillUsageLog(groupDir: string, retentionDays: number, now: Date = new Date()): number {
  const jsonlPath = path.join(groupDir, '.skill-usage.jsonl');
  let fd: number;
  try {
    fd = fs.openSync(jsonlPath, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }

  try {
    const snapshot = readFrom(fd, 0);
    const consumed = snapshot.lastIndexOf(0x0a) + 1;
    const content = snapshot.subarray(0, consumed).toString('utf8');

    const cutoffMs = now.getTime() - retentionDays * 86_400_000;
    const survivors: string[] = [];
    let dropped = 0;

    for (const line of content.split('\n')) {
      if (line.length === 0) continue;
      let entry: { ts?: unknown };
      try {
        entry = JSON.parse(line) as { ts?: unknown };
      } catch {
        survivors.push(line);
        continue;
      }

      const ts = typeof entry.ts === 'string' ? Date.parse(entry.ts) : NaN;
      if (!Number.isFinite(ts)) {
        survivors.push(line);
        continue;
      }

      if (ts >= cutoffMs) {
        survivors.push(line);
      } else {
        dropped++;
      }
    }

    if (dropped === 0) return 0;

    const tmpPath = jsonlPath + '.tmp';
    const body = survivors.length === 0 ? '' : survivors.join('\n') + '\n';
    fs.writeFileSync(tmpPath, body);
    fs.renameSync(tmpPath, jsonlPath);
    const appendedMeanwhile = readFrom(fd, consumed);
    if (appendedMeanwhile.length > 0) fs.appendFileSync(jsonlPath, appendedMeanwhile);
    return dropped;
  } finally {
    fs.closeSync(fd);
  }
}
