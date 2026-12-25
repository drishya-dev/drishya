// Advisory server PID tracking, clean interrupt teardown, and SQLite lock diagnostics.

import { linkSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { reportDiagnostic } from '@drishya/contracts';
import { registerInstance } from './registry.ts';
import { replaceFile } from './replace-file.ts';

export interface ServeLockInfo {
  pid: number;
  port?: number;
  startedAt: string;
  phase: 'starting' | 'listening';
  /** EMBED: the one instance record per Drishya home. A `serve` stays until stopped; an embed worker stops when nobody looks. */
  kind?: 'serve' | 'embed-worker';
  instanceId?: string;
}

export interface ServeLockHandle {
  /** False when another live process already owns the record: this process must reuse that one instead of serving. */
  readonly owned: boolean;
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
      // Requests go to 127.0.0.1 at this port, so only a real port number is taken from the file.
      // The mask changes nothing after the range check; it states that only 16 bits of the file reach a request.
      port: typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65_535 ? parsed.port & 0xffff : undefined,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      phase: parsed.phase === 'listening' ? 'listening' : 'starting',
      ...(parsed.kind === 'serve' || parsed.kind === 'embed-worker' ? { kind: parsed.kind } : {}),
      ...(typeof parsed.instanceId === 'string' && /^[a-f0-9]{32}$/.test(parsed.instanceId) ? { instanceId: parsed.instanceId } : {}),
    };
    return { info, alive: aliveCheck(info.pid) };
  } catch {
    return undefined;
  }
}

function writeServeLockAtomic(dir: string, info: ServeLockInfo, replace: (temp: string, target: string) => void) {
  mkdirSync(dir, { recursive: true });
  const target = serveLockPath(dir);
  const temp = join(dir, `.serve-${info.pid}-${Date.now()}.pid.tmp`);
  writeFileSync(temp, `${JSON.stringify(info)}\n`, 'utf8');
  try {
    replace(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * Creates the record only if none exists: the content is written to a private temporary file first and then hard-linked
 * into place, so a concurrent reader never sees a half-written record and two starters cannot both win.
 */
function claimServeLock(dir: string, info: ServeLockInfo): boolean {
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.serve-${info.pid}-${Date.now()}.claim.tmp`);
  writeFileSync(temp, `${JSON.stringify(info)}\n`, 'utf8');
  try {
    linkSync(temp, serveLockPath(dir));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
  }
}

const FIRST_RETRY_MS = 100, LONGEST_RETRY_MS = 1_000;

/**
 * Records this daemon PID in `<dataDir>/serve.pid` unless another live daemon already owns it.
 * Stale lock files left behind by crashed/killed processes are reclaimed automatically.
 */
export function acquireServeLock(
  dir: string,
  pid: number = process.pid,
  aliveCheck: (pid: number) => boolean = isPidAlive,
): ServeLockHandle {
  const none: ServeLockHandle = { owned: false, update: () => undefined, release: () => undefined };
  let current: ServeLockInfo = {
    pid,
    startedAt: new Date().toISOString(),
    phase: 'starting',
  };
  let owned = false;
  for (let attempt = 0; attempt < 3 && !owned; attempt++) {
    const existing = readServeLock(dir, aliveCheck);
    if (existing?.alive && existing.info.pid !== pid) return none;
    // A record of an exited process (or of this very process) is replaced; the exclusive link decides a race.
    if (existing) {
      // Re-read first: a racing starter may have just replaced the dead record with its own live one.
      const again = readServeLock(dir, aliveCheck);
      if (again && !(again.alive && again.info.pid !== pid) && again.info.pid === existing.info.pid) { try { rmSync(serveLockPath(dir), { force: true }); } catch { /* retried below */ } }
    }
    try {
      owned = claimServeLock(dir, current);
    } catch {
      // The folder is unwritable: serve without a record rather than not at all, as before.
      owned = true;
      return { owned: true, update: () => undefined, release: () => undefined };
    }
  }
  if (!owned) return none;
  // #598: every running instance is listed for `drishya ps`.
  const listed = pid === process.pid ? registerInstance(dir) : undefined;
  const list = (patch: Partial<ServeLockInfo>) => listed?.update({ port: patch.port, kind: (patch as { kind?: unknown }).kind === 'embed-worker' ? 'embed' : undefined });

  // A record that could not be saved is tried again from a timer until it is: a launcher only finds this Drishya through it.
  // The timer always saves `current`, so the newest state wins however many updates arrived meanwhile.
  let retry: NodeJS.Timeout | undefined;
  const stopRetrying = () => { clearTimeout(retry); retry = undefined; };
  const retryLater = (since: number, delay = FIRST_RETRY_MS) => {
    retry = setTimeout(() => {
      if (saveOnce()) reportDiagnostic('ready-record', { outcome: 'saved', waitedMs: Math.round(performance.now() - since) });
      else if (owned) return retryLater(since, Math.min(LONGEST_RETRY_MS, delay * 2));
      retry = undefined;
    }, delay + Math.random() * FIRST_RETRY_MS);
    retry.unref();
  };
  /** One try without waiting. A record that has disappeared is only created, never replaced: another Drishya may be claiming it. */
  const saveOnce = (): boolean => {
    const latest = readServeLock(dir, () => true);
    if (latest && latest.info.pid !== pid) { owned = false; return false; }
    try {
      if (!latest) return claimServeLock(dir, current);
      writeServeLockAtomic(dir, current, renameSync);
      return true;
    } catch {
      return false;
    }
  };
  return {
    get owned() { return owned; },
    update(patch) {
      list(patch);
      if (!owned) return;
      const latest = readServeLock(dir, () => true);
      if (latest && latest.info.pid !== pid) {
        owned = false;
        stopRetrying();
        return;
      }
      current = { ...current, ...patch, pid };
      if (retry) return; // already waiting: the next try saves this state
      const since = performance.now();
      try {
        writeServeLockAtomic(dir, current, replaceFile);
      } catch (error) {
        reportDiagnostic('ready-record', { outcome: 'waiting', code: (error as NodeJS.ErrnoException).code, message: 'serve.pid could not be saved, often because another program has it open. Trying again until it is; other Drishya commands may not find this one before that.' });
        retryLater(since);
      }
    },
    release() {
      listed?.remove();
      stopRetrying();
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
