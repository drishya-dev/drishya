// #598: every running Drishya of this person, whichever data folder it uses, so `drishya ps` can find them all. One small
// file per process in a folder only its owner can write. It names a process, its folder and its port, and holds no secret:
// asking an instance anything still takes a claim in that instance's own data folder.

import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { VERSION } from './version.ts';
import { replaceFile } from './replace-file.ts';

export type InstanceKind = 'serve' | 'embed';

export interface InstanceEntry {
  /** Six hex characters: what a person types to stop this one. Longer than any port number. */
  id: string;
  pid: number;
  /** When the process started, as the process itself measured it. A reused PID has another start time. */
  startedMs: number;
  home: string;
  port?: number;
  kind: InstanceKind;
  version: string;
  startedAt: string;
}

/**
 * One folder for the whole user account, independent of `DRISHYA_HOME`. It is under the home folder and not under AppData,
 * which Windows redirects privately for processes started by a packaged (Store) app: those would be invisible to a terminal.
 * It is never in the shared temporary folder, where another account could make it first. Tests name their own folder.
 */
export function registryDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.DRISHYA_RUNTIME_DIR ? resolve(env.DRISHYA_RUNTIME_DIR) : join(homedir(), '.drishya', 'run');
}

/**
 * Is this folder or file ours alone to write? On Unix it must be owned by this user and closed to group and other writers.
 * Windows reports no owner here; there the folder's place inside the user's profile is what keeps others out.
 */
export function ownedByUser(stats: Pick<Stats, 'uid' | 'mode'>, uid: number | undefined = process.getuid?.()): boolean {
  return uid === undefined || (stats.uid === uid && (stats.mode & 0o022) === 0);
}

const entryPath = (dir: string, pid: number) => join(dir, `${pid}.json`);

/** False when the finished record could not be put in place, on Windows because another program has the old one open. Throws when the folder cannot be written. */
function write(dir: string, entry: InstanceEntry, replace: (temp: string, target: string) => void): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  const temp = `${entryPath(dir, entry.pid)}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  try { replace(temp, entryPath(dir, entry.pid)); return true; }
  catch { try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ } return false; }
}

const FIRST_RETRY_MS = 100, LONGEST_RETRY_MS = 1_000;

export interface Registration {
  update: (patch: { port?: number; kind?: InstanceKind }) => void;
  remove: () => void;
}

/** Lists this process. Best effort throughout: a registry that cannot be written never stops Drishya from starting. */
export function registerInstance(home: string, dir: string = registryDir()): Registration {
  let entry: InstanceEntry | undefined = {
    id: randomBytes(3).toString('hex'),
    pid: process.pid,
    startedMs: Math.round(Date.now() - process.uptime() * 1000),
    home: resolve(home),
    kind: 'serve',
    version: VERSION,
    startedAt: new Date().toISOString(),
  };
  // A refused save is tried again from a timer until it succeeds, as for `serve.pid`: nothing else would ever write the port.
  // The timer always saves `entry` as it is then, so the newest state wins. A folder that cannot be written is not tried again.
  let retry: NodeJS.Timeout | undefined;
  const save = (replace: (temp: string, target: string) => void, delay = FIRST_RETRY_MS) => {
    if (!entry) return;
    try { if (write(dir, entry, replace)) return; } catch { return; } // not listed
    retry = setTimeout(() => { retry = undefined; save(renameSync, Math.min(LONGEST_RETRY_MS, delay * 2)); }, delay + Math.random() * FIRST_RETRY_MS);
    retry.unref();
  };
  save(replaceFile);
  return {
    update(patch) {
      if (!entry) return;
      entry = { ...entry, ...(patch.port === undefined ? {} : { port: patch.port }), ...(patch.kind ? { kind: patch.kind } : {}) };
      if (!retry) save(replaceFile); // otherwise the next try saves this state
    },
    remove() {
      if (!entry) return;
      clearTimeout(retry);
      removeEntry(entry.pid, dir);
      entry = undefined;
    },
  };
}

export function removeEntry(pid: number, dir: string = registryDir()) {
  try { rmSync(entryPath(dir, pid), { force: true }); } catch { /* the next reader tries again */ }
}

function parse(text: string): InstanceEntry | undefined {
  const e = JSON.parse(text) as Partial<InstanceEntry> | null;
  if (!e || !Number.isInteger(e.pid) || e.pid! <= 0 || typeof e.id !== 'string' || !/^[a-f0-9]{6}$/.test(e.id)) return undefined;
  if (typeof e.home !== 'string' || !e.home || !Number.isFinite(e.startedMs)) return undefined;
  const port = Number.isInteger(e.port) && e.port! > 0 && e.port! < 65536 ? e.port : undefined;
  return { id: e.id, pid: e.pid!, startedMs: e.startedMs!, home: e.home, ...(port === undefined ? {} : { port }), kind: e.kind === 'embed' ? 'embed' : 'serve',
    version: typeof e.version === 'string' ? e.version.slice(0, 40) : '', startedAt: typeof e.startedAt === 'string' ? e.startedAt : '' };
}

/** The listed instances, alive or not. A folder or file another user could have written is ignored. */
export function readRegistry(dir: string = registryDir(), uid: number | undefined = process.getuid?.()): InstanceEntry[] {
  let names: string[];
  try {
    if (!ownedByUser(lstatSync(dir), uid)) return [];
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: InstanceEntry[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const stats = lstatSync(join(dir, name));
      if (!stats.isFile() || stats.size > 4096 || !ownedByUser(stats, uid)) continue;
      const entry = parse(readFileSync(join(dir, name), 'utf8'));
      if (entry && name === `${entry.pid}.json`) entries.push(entry);
    } catch { /* being written or removed */ }
  }
  return entries;
}
