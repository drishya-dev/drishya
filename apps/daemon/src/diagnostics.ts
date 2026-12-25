// #603: the local diagnostics log. When Drishya lags, stops answering or dies, this file says what happened and what was
// running: uncaught exceptions and rejected promises (with their stack), worker exits, event-loop stalls, SQLite lock waits,
// memory peaks and the unclean end of an earlier run.
//
// It is local only. Nothing reads it except the person (Settings → About → Open log folder), nothing sends it anywhere,
// and there is no telemetry. Every entry passes the capture redaction before it is written, the same boundary journal
// content passes before SQLite (constraint 3). It is bounded: a few rotated files of at most 1 MiB each.

import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { activeTasks, errorFields, setDiagnosticSink, tasksDuring, type DiagnosticKind, type DiagnosticSink } from '@drishya/contracts';
import { redactText, redactThenCut, sanitize } from '@drishya/privacy';

export const LOG_FILE = 'drishya.log';
const MiB = 1024 * 1024;

export function logDir(dataDir: string): string {
  return join(dataDir, 'logs');
}

export interface DiagnosticsLogOptions {
  /** One file grows to at most this many bytes before it is rotated (default 1 MiB). */
  maxBytes?: number;
  /** Rotated files kept besides the current one (default 3), so the log never holds more than (files + 1) × maxBytes. */
  files?: number;
  /** At most this many entries of one kind per minute; the rest are counted and the count is written with the next one. */
  perMinute?: number;
  now?: () => number;
}

/** Strings are cut so one entry stays a few KiB however large the error that produced it. */
const LIMITS: Record<string, number> = { stack: 6000, message: 2000 };
function bounded(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    const max = LIMITS[key] ?? 1000;
    // Hide secrets first: a cut can leave a secret's front half, too short for redaction to know.
    return value.length > max ? `${redactThenCut(value, max)}… (${value.length - max} more characters)` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => bounded(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 32).map(([k, v]) => [k, bounded(v, k)]));
  return value;
}

export class DiagnosticsLog implements DiagnosticSink {
  readonly dir: string;
  readonly file: string;
  private readonly maxBytes: number;
  private readonly files: number;
  private readonly perMinute: number;
  private readonly now: () => number;
  private size = -1;
  private window = new Map<string, { start: number; count: number; suppressed: number }>();

  constructor(dataDir: string, opts: DiagnosticsLogOptions = {}) {
    this.dir = logDir(dataDir);
    this.file = join(this.dir, LOG_FILE);
    this.maxBytes = opts.maxBytes ?? MiB;
    this.files = opts.files ?? 3;
    this.perMinute = opts.perMinute ?? 30;
    this.now = opts.now ?? Date.now;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  report(kind: DiagnosticKind, fields: Record<string, unknown>): void {
    const now = this.now();
    let slot = this.window.get(kind);
    if (!slot || now - slot.start >= 60_000) {
      slot = { start: now, count: 0, suppressed: slot?.suppressed ?? 0 };
      this.window.set(kind, slot);
    }
    if (++slot.count > this.perMinute) { slot.suppressed++; return; }
    const suppressed = slot.suppressed;
    slot.suppressed = 0;
    // The capture policy runs on every value (secret keys, token shapes, private keys) before anything reaches the disk.
    const clean = sanitize(bounded({ ...fields, ...(suppressed ? { suppressed } : {}) }) as Record<string, unknown>).value;
    this.write(JSON.stringify({ time: new Date(now).toISOString(), pid: process.pid, kind, ...clean }) + '\n');
  }

  private write(line: string): void {
    try {
      if (this.size < 0) this.size = sizeOf(this.file);
      const bytes = Buffer.byteLength(line);
      if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
      appendFileSync(this.file, line, { mode: 0o600 });
      this.size += bytes;
    } catch {
      this.size = -1; // a full disk or a removed folder: try again on the next entry, never throw
      try { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); } catch { /* nothing more to do */ }
    }
  }

  private rotate(): void {
    rmSync(this.rotated(this.files), { force: true });
    for (let n = this.files - 1; n >= 1; n--) moveIfPresent(this.rotated(n), this.rotated(n + 1));
    renameSync(this.file, this.rotated(1));
    this.size = 0;
  }

  private rotated(n: number): string {
    return join(this.dir, `drishya.${n}.log`);
  }
}

export interface DiagnosticsOptions extends DiagnosticsLogOptions {
  version?: string;
  /** A pause of the event loop at least this long is written down with what was running (default 500 ms). */
  stallMs?: number;
  /** Below this the resident memory is not worth a line (default 512 MiB). */
  memoryFloorBytes?: number;
  memorySampleMs?: number;
  /** This many uncaught exceptions within a minute end the process: it is no longer trustworthy (default 10). */
  exceptionBudget?: number;
  /** A detached instance has no terminal: its stderr goes to a file, so what reaches stderr is redacted first. */
  redactStderr?: boolean;
  exit?: (code: number) => void;
  target?: NodeJS.Process;
}

export interface LoopStats { p50: number; p99: number; max: number; mean: number; count: number }

export interface Diagnostics {
  log: DiagnosticsLog;
  /** Event-loop delay since the last reset, in milliseconds. For benchmarks and the periodic summary. */
  loopStats(reset?: boolean): LoopStats;
  /** Writes `stopped` and removes this run's marker, so the next start does not report an unclean exit. */
  stop(): void;
}

const RUN_PREFIX = 'run-';

/** A marker per running process. One left behind by a process that is gone means that run ended without a clean stop. */
function previousRuns(dir: string, self: number): { file: string; info: Record<string, unknown> }[] {
  const found: { file: string; info: Record<string, unknown> }[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return found; }
  for (const name of names) {
    const match = /^run-(\d+)\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid !== self && alive(pid)) continue;
    const file = join(dir, name);
    let info: Record<string, unknown> = { pid };
    try { info = { pid, ...(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) }; } catch { /* a torn marker still says the run ended */ }
    found.push({ file, info });
  }
  return found;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

let installed: Diagnostics | undefined;

/**
 * Starts the local log for this process and the handlers that keep it serving. Once per process: the serving daemon calls
 * it, tests and one-shot commands do not (a test runner must keep its own handling of uncaught errors).
 */
export function installDiagnostics(dataDir: string, opts: DiagnosticsOptions = {}): Diagnostics {
  if (installed) return installed;
  const target = opts.target ?? process;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const log = new DiagnosticsLog(dataDir, opts);
  setDiagnosticSink(log);

  for (const run of previousRuns(log.dir, process.pid)) {
    log.report('previous-exit', { clean: false, ...run.info });
    rmSync(run.file, { force: true });
  }
  const marker = join(log.dir, `${RUN_PREFIX}${process.pid}.json`);
  const started = new Date().toISOString();
  const beat = () => {
    const memory = process.memoryUsage();
    try { writeFileSync(marker, JSON.stringify({ startedAt: started, lastSeenAt: new Date().toISOString(), rss: memory.rss, heapUsed: memory.heapUsed, version: opts.version }), { mode: 0o600 }); } catch { /* best effort */ }
  };
  beat();
  log.report('started', { version: opts.version, node: process.version, platform: process.platform, arch: process.arch });

  // ── survive instead of dying ──
  const exceptions: number[] = [];
  const budget = opts.exceptionBudget ?? 10;
  const onException = (error: unknown, origin?: string) => {
    log.report('uncaught-exception', { origin, ...errorFields(error), tasks: activeTasks() });
    const now = Date.now();
    exceptions.push(now);
    while (exceptions.length && now - exceptions[0]! > 60_000) exceptions.shift();
    if (exceptions.length >= budget) {
      log.report('exiting', { reason: `${exceptions.length} uncaught exceptions within a minute`, code: 70 });
      exit(70);
    }
  };
  const onRejection = (reason: unknown) => {
    log.report('unhandled-rejection', { ...errorFields(reason), tasks: activeTasks() });
  };
  target.on('uncaughtException', onException);
  target.on('unhandledRejection', onRejection);

  // ── stalls ──
  // The histogram gives the distribution; the drift timer catches each long pause as it ends, while the tasks that ran
  // during it are still remembered.
  const stallMs = opts.stallMs ?? 500;
  const histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const tick = 100;
  let last = performance.now();
  const drift = setInterval(() => {
    const now = performance.now();
    const lag = now - last - tick;
    last = now;
    if (lag >= stallMs) log.report('event-loop-stall', { ms: Math.round(lag), tasks: tasksDuring(now - lag - tick, now), rss: process.memoryUsage().rss });
  }, tick);
  drift.unref();
  const loopStats = (reset = false): LoopStats => {
    const ms = (ns: number) => Math.round(ns / 1e5) / 10;
    const stats = { p50: ms(histogram.percentile(50)), p99: ms(histogram.percentile(99)), max: ms(histogram.max), mean: Number.isFinite(histogram.mean) ? ms(histogram.mean) : 0, count: histogram.count };
    if (reset) histogram.reset();
    return stats;
  };
  const summary = setInterval(() => {
    const stats = loopStats(true);
    if (stats.p99 >= 100) log.report('event-loop-summary', { windowMinutes: 10, ...stats });
  }, 10 * 60_000);
  summary.unref();

  // ── memory ──
  const floor = opts.memoryFloorBytes ?? 512 * MiB;
  let peak = 0;
  const sample = setInterval(() => {
    const memory = process.memoryUsage();
    if (memory.rss >= floor && memory.rss >= Math.max(peak * 1.25, floor)) {
      peak = memory.rss;
      log.report('memory-peak', { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external, arrayBuffers: memory.arrayBuffers, tasks: activeTasks() });
    }
  }, opts.memorySampleMs ?? 15_000);
  sample.unref();
  const beats = setInterval(beat, 30_000);
  beats.unref();

  if (opts.redactStderr) {
    const write = process.stderr.write.bind(process.stderr);
    let written = 0;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      // The file behind it is bounded too: past 1 MiB in one run, further output is dropped (the log keeps the facts).
      const text = redactText(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')).text;
      written += Buffer.byteLength(text);
      if (written > MiB) { const done = rest.find((r) => typeof r === 'function') as (() => void) | undefined; done?.(); return true; }
      return (write as (c: string, ...r: unknown[]) => boolean)(text, ...rest);
    }) as typeof process.stderr.write;
  }

  installed = {
    log,
    loopStats,
    stop() {
      clearInterval(drift); clearInterval(summary); clearInterval(sample); clearInterval(beats);
      histogram.disable();
      target.off('uncaughtException', onException);
      target.off('unhandledRejection', onRejection);
      log.report('stopped', {});
      rmSync(marker, { force: true });
      setDiagnosticSink(undefined);
      installed = undefined;
    },
  };
  return installed;
}

/**
 * Where a detached instance sends its stderr (#595's embed worker): a file in the log folder, reset at each start, so a
 * fatal error the process could not log itself (out of memory) is still on disk. Returns an open descriptor for `spawn`.
 * The instance runs with `redactStderr`, so JavaScript output reaches it redacted; V8's own fatal lines carry no content.
 */
export function stderrFile(dataDir: string): number {
  const dir = logDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'stderr.log');
  // The previous instance's last words are kept as one rotated copy, bounded like the log. Renamed without a check
  // first (nothing to rename is simply ENOENT), so there is no window between a look and the move.
  try { renameSync(file, join(dir, 'stderr.1.log')); } catch { /* none yet, or best effort */ }
  const fd = openSync(file, 'w', 0o600);
  return fd;
}

/** Size of a file, 0 when there is none: one call, so nothing can change between a look and the answer. */
function sizeOf(file: string): number {
  try { return statSync(file).size; } catch (error) { if ((error as { code?: unknown }).code === 'ENOENT') return 0; throw error; }
}

function moveIfPresent(from: string, to: string): void {
  try { renameSync(from, to); } catch (error) { if ((error as { code?: unknown }).code !== 'ENOENT') throw error; }
}

export function closeStderrFile(fd: number): void {
  try { closeSync(fd); } catch { /* already closed */ }
}
