import fs from 'fs';
import path from 'path';

export interface HeartbeatWriteInput {
  incarnationId: string;
  startedAt: string;
  now?: Date;
}

export function writeHeartbeatFile(filePath: string, input: HeartbeatWriteInput): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmpPath,
    JSON.stringify({
      incarnation_id: input.incarnationId,
      started_at: input.startedAt,
      last_seen_at: (input.now ?? new Date()).toISOString(),
    }),
  );
  fs.renameSync(tmpPath, filePath);
}
