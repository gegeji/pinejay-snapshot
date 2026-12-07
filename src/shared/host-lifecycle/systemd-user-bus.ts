import fs from 'node:fs';

export function systemdUserBusEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
  stat: (path: string) => { isDirectory(): boolean; uid: number } | undefined = (path) =>
    fs.statSync(path, { throwIfNoEntry: false }),
): NodeJS.ProcessEnv {
  if (env.XDG_RUNTIME_DIR || uid === undefined) return env;
  const runtimeDir = `/run/user/${uid}`;
  const entry = stat(runtimeDir);
  if (!entry?.isDirectory() || entry.uid !== uid) return env;
  return { ...env, XDG_RUNTIME_DIR: runtimeDir };
}
