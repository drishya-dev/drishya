// Advisory server PID tracking, clean interrupt teardown, and SQLite lock diagnostics.

import { readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerInstance } from './registry.ts';

export interface ServeLockInfo {
  pid: number;
  port?: number;
  startedAt: string;
  phase: 'starting' | 'listening';
}

export interface ServeLockHandle {
  update: (patch: Partial<ServeLockInfo>) => void;
  release: () => void;
}

export function serveLockPath(dir: string): string {
  return join(dir, 'serve.pid');
}

export function isPidAlive(pid: number, signalCheck: (pid: number, signal: 0) => void = process.kill): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    signalCheck(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

export function readServeLock(
  dir: string,
  aliveCheck: (pid: number) => boolean = isPidAlive,
): { info: ServeLockInfo; alive: boolean } | undefined {
  try {
    const raw = readFileSync(serveLockPath(dir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<ServeLockInfo> | null;
    if (!parsed || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
    const info: ServeLockInfo = {
      pid: parsed.pid,
      port: typeof parsed.port === 'number' ? parsed.port : undefined,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      phase: parsed.phase === 'listening' ? 'listening' : 'starting',
    };
    return { info, alive: aliveCheck(info.pid) };
  } catch {
    return undefined;
  }
}

function writeServeLockAtomic(dir: string, info: ServeLockInfo) {
  mkdirSync(dir, { recursive: true });
  const target = serveLockPath(dir);
  const temp = join(dir, `.serve-${info.pid}-${Date.now()}.pid.tmp`);
  writeFileSync(temp, `${JSON.stringify(info)}\n`, 'utf8');
  try {
    renameSync(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * Records this daemon PID in `<dataDir>/serve.pid` unless another live daemon already owns it.
 * Stale lock files left behind by crashed/killed processes are reclaimed automatically.
 */
export function acquireServeLock(
  dir: string,
  pid: number = process.pid,
  aliveCheck: (pid: number) => boolean = isPidAlive,
): ServeLockHandle {
  // #598: every running instance is listed for `drishya ps`, including a second one that does not own this folder's record.
  const listed = pid === process.pid ? registerInstance(dir) : undefined;
  const list = (patch: Partial<ServeLockInfo>) => listed?.update({ port: patch.port, kind: (patch as { kind?: unknown }).kind === 'embed-worker' ? 'embed' : undefined });
  const existing = readServeLock(dir, aliveCheck);
  if (existing?.alive && existing.info.pid !== pid) {
    return { update: list, release: () => listed?.remove() };
  }
  let current: ServeLockInfo = {
    pid,
    startedAt: new Date().toISOString(),
    phase: 'starting',
  };
  let owned = true;
  try {
    writeServeLockAtomic(dir, current);
  } catch {
    owned = false;
  }
  return {
    update(patch) {
      list(patch);
      if (!owned) return;
      const latest = readServeLock(dir, () => true);
      if (latest && latest.info.pid !== pid) {
        owned = false;
        return;
      }
      current = { ...current, ...patch, pid };
      try {
        writeServeLockAtomic(dir, current);
      } catch {
        // Ignore transient write errors during shutdown races.
      }
    },
    release() {
      listed?.remove();
      if (!owned) return;
      owned = false;
      const latest = readServeLock(dir, () => true);
      if (latest && latest.info.pid !== pid) return;
      try {
        rmSync(serveLockPath(dir), { force: true });
      } catch {
        // Best-effort removal on exit.
      }
    },
  };
}

export function isDatabaseLockedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { errcode?: unknown }).errcode;
  if (code === 5) return true;
  return /database is locked|SQLITE_BUSY/i.test(error.message);
}

/**
 * Turns opaque SQLite lock errors into an actionable diagnostic naming any holding daemon PID
 * and pruning stale `serve.pid` files left behind by exited processes.
 */
export function formatCliError(
  error: unknown,
  dir: string,
  aliveCheck: (pid: number) => boolean = isPidAlive,
): string {
  if (isDatabaseLockedError(error)) {
    const existing = readServeLock(dir, aliveCheck);
    if (existing?.alive && existing.info.pid !== process.pid) {
      const port = existing.info.port !== undefined ? ` (port ${existing.info.port})` : '';
      return `SQLite database in ${dir} is locked by active daemon PID ${existing.info.pid}${port}. Stop that process or wait for it to finish, then retry.`;
    }
    if (existing && !existing.alive) {
      try { rmSync(serveLockPath(dir), { force: true }); } catch { /* best-effort cleanup */ }
      return `SQLite database in ${dir} is locked by another process (removed stale serve.pid for exited PID ${existing.info.pid}). Wait for the holding process to finish or stop it, then retry.`;
    }
    return `SQLite database in ${dir} is locked by another process holding SQLite write access (for example another "drishya serve", an open embed view, "drishya import --live", or a privacy migration). Wait for it to finish or stop that process, then retry.`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface SignalTarget {
  on: (event: any, listener: (...args: any[]) => void) => unknown;
  off: (event: any, listener: (...args: any[]) => void) => unknown;
}

export interface InterruptController {
  setShutdown: (fn: () => Promise<void>) => void;
  isInterrupted: () => boolean;
  triggerShutdown: (exitCode?: number) => Promise<void>;
  dispose: () => void;
}

/**
 * Registers SIGINT/SIGTERM/SIGBREAK once the store is open, before the server starts listening, so Ctrl+C during the
 * remaining async startup closes cleanly instead of leaving an orphan holding resources, and forces exit on a second interrupt or after the shutdown grace timeout.
 */
export function installShutdownSignals(opts: {
  graceMs?: number;
  onRelease?: () => void;
  exit?: (code: number) => void;
  writeErr?: (msg: string) => void;
  target?: SignalTarget;
  platform?: NodeJS.Platform;
} = {}): InterruptController {
  const graceMs = opts.graceMs ?? 4000;
  const target = opts.target ?? process;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const writeErr = opts.writeErr ?? ((msg: string) => process.stderr.write(msg));
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', ...((opts.platform ?? process.platform) === 'win32' ? ['SIGBREAK' as const] : [])];

  let interrupted = false;
  let shuttingDown = false;
  let disposed = false;
  let shutdownFn: (() => Promise<void>) | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const sig of signals) target.off(sig, onSignal);
    target.off('exit', onExit);
  };

  const onExit = () => {
    opts.onRelease?.();
  };

  const triggerShutdown = (exitCode = 0): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      const timer = setTimeout(() => {
        dispose();
        opts.onRelease?.();
        exit(130);
      }, graceMs);
      timer.unref?.();
      try {
        await shutdownFn?.();
      } finally {
        clearTimeout(timer);
        dispose();
        opts.onRelease?.();
        exit(exitCode);
      }
    })();
    return shutdownPromise;
  };

  const onSignal = () => {
    if (disposed) return;
    if (interrupted) {
      writeErr('\ndrishya: interrupted again, forcing exit.\n');
      dispose();
      opts.onRelease?.();
      exit(130);
      return;
    }
    interrupted = true;
    if (shutdownFn && !shuttingDown) {
      void triggerShutdown(0);
    }
  };

  for (const sig of signals) target.on(sig, onSignal);
  target.on('exit', onExit);

  return {
    setShutdown(fn) {
      shutdownFn = fn;
    },
    isInterrupted() {
      return interrupted;
    },
    triggerShutdown,
    dispose,
  };
}
