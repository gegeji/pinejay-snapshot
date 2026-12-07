interface ErrnoLike {
  code?: unknown;
  message?: unknown;
}

export function isLegitimateDbMissing(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as ErrnoLike;
  const code = e.code;
  if (code === 'ENOENT' || code === 'SQLITE_CANTOPEN') return true;
  // better-sqlite3 in some failure paths throws a generic Error whose only
  // signal is the message text; "unable to open" is the missing-file case,
  // and SQLITE_CORRUPT has its own distinct message.
  //
  // A missing parent directory is checked by better-sqlite3 in JS before it
  // reaches SQLite: it throws a plain TypeError with no `code` and the wording
  // "Cannot open database because the directory does not exist".
  const message = typeof e.message === 'string' ? e.message : '';
  return /unable to open database file/i.test(message) || /directory does not exist/i.test(message);
}

export function isLegitimateFileMissing(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const code = (err as ErrnoLike).code;
  return code === 'ENOENT';
}
