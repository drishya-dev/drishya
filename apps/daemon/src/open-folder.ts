// #603: shows the local diagnostics log folder in the system file manager, for Settings → About. The folder is always a
// fixed folder of Drishya's own data folder (never a path from a request), it is passed as one argument with no shell,
// and the file manager is the system's own: Explorer from the Windows folder, `open` on macOS, `xdg-open` elsewhere.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export type Launch = (command: string, args: string[], options: { stdio: 'ignore'; detached: boolean; windowsHide: boolean }) => { on(event: 'error', listener: () => void): unknown; unref(): void };

export function fileManager(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') return join(env.SystemRoot && isAbsolute(env.SystemRoot) ? env.SystemRoot : 'C:\\Windows', 'explorer.exe');
  return platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
}

/** Opens `folder` (made if missing) in the file manager. Resolves false where none could be started. */
export function openFolder(folder: string, launch: Launch = spawn as unknown as Launch, platform: string = process.platform): Promise<boolean> {
  if (!isAbsolute(folder)) return Promise.resolve(false);
  try { mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch { return Promise.resolve(false); }
  return new Promise((resolve) => {
    try {
      const child = launch(fileManager(platform), [folder], { stdio: 'ignore', detached: true, windowsHide: false });
      let failed = false;
      child.on('error', () => { failed = true; resolve(false); });
      child.unref();
      // Explorer reports success with a non-zero exit code, so only a launch error counts as a failure.
      setTimeout(() => { if (!failed) resolve(true); }, 50);
    } catch {
      resolve(false);
    }
  });
}
