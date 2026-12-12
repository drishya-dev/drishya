// `drishya stop` (#598): ends a running Drishya. It asks first, over the loopback API, with a one-use claim that only a
// process able to write that instance's data folder can make. A process is ended by its PID only as a last resort, and only
// when it is shown to be the one that listed itself or wrote `serve.pid`: a PID is reused after its process exits.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isPidAlive, readServeLock, serveLockPath } from './serve-lock.ts';
import { readRegistry, removeEntry, type InstanceEntry, type InstanceKind } from './registry.ts';
import { askInstance } from './instance-client.ts';

export type { InstanceKind };

/** What the operating system says about a live PID. Either field is absent when it will not say. */
export interface ProcessFacts { startedMs?: number; program?: string }

const run = (command: string, args: string[], env?: NodeJS.ProcessEnv) => new Promise<string>((resolve) => {
  execFile(command, args, { windowsHide: true, timeout: 10_000, env: env ?? process.env }, (error, stdout) => resolve(error ? '' : String(stdout)));
});

export async function processFacts(pid: number, platform: NodeJS.Platform = process.platform): Promise<ProcessFacts | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (platform === 'win32') {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.ProcessName; if ($p.StartTime) { $p.StartTime.ToUniversalTime().ToString('o') }`;
    return parseWindowsFacts(await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script]));
  }
  return parsePsFacts(await run('ps', ['-o', 'etime=', '-o', 'args=', '-p', String(pid)], { ...process.env, LC_ALL: 'C' }), Date.now());
}

export function parseWindowsFacts(output: string): ProcessFacts | undefined {
  const [program, started] = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!program) return undefined;
  const startedMs = started ? Date.parse(started) : Number.NaN;
  return { program, ...(Number.isFinite(startedMs) ? { startedMs } : {}) };
}

/** `ps -o etime= -o args=`: elapsed time as `[[days-]hours:]minutes:seconds`, then the command line. */
export function parsePsFacts(output: string, nowMs: number): ProcessFacts | undefined {
  const match = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.+?)\s*$/m.exec(output);
  if (!match) return undefined;
  const [, days = '0', hours = '0', minutes, seconds, program] = match;
  const elapsed = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return { startedMs: nowMs - elapsed * 1000, program };
}

const programName = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase();

/** Is this program a Node that could be Drishya? `program` is a process name (Windows) or a whole command line (`ps`). */
function runsDrishya(program: string, runtime: string): boolean {
  if (program === runtime || program.startsWith(`${runtime} `)) return true;
  return ['node', 'nodejs', 'drishya', programName(runtime)].includes(programName(program.split(' ')[0]!));
}

const CLOCK_SLACK_MS = 2_000;
const START_TO_RECORD_MS = 10 * 60_000;

/**
 * Did the process now holding the record's PID write it? Its writer started shortly before `startedAt`. A process that
 * started after the record was written, or runs another program, took the number later: `recycled`. Anything that cannot be
 * shown either way is `unknown`, and an unknown process is never ended.
 */
export function ownsRecord(startedAt: string, facts: ProcessFacts | undefined, runtime: string = process.execPath): 'owned' | 'recycled' | 'unknown' {
  if (!facts) return 'unknown';
  if (facts.program !== undefined && !runsDrishya(facts.program, runtime)) return 'recycled';
  const recorded = Date.parse(startedAt);
  if (!Number.isFinite(recorded) || facts.startedMs === undefined) return 'unknown';
  if (facts.startedMs > recorded + CLOCK_SLACK_MS) return 'recycled';
  return facts.program !== undefined && facts.startedMs >= recorded - START_TO_RECORD_MS ? 'owned' : 'unknown';
}

const IDENTITY_SLACK_MS = 5_000;

/** Is the process now holding a listed instance's PID the one that listed itself? Both start times are of one process. */
export function ownsEntry(startedMs: number, facts: ProcessFacts | undefined, runtime: string = process.execPath): 'owned' | 'recycled' | 'unknown' {
  if (!facts) return 'unknown';
  if (facts.program !== undefined && !runsDrishya(facts.program, runtime)) return 'recycled';
  if (facts.program === undefined || facts.startedMs === undefined) return 'unknown';
  return Math.abs(facts.startedMs - startedMs) <= IDENTITY_SLACK_MS ? 'owned' : 'recycled';
}

/** True when nothing accepts a connection on the loopback port. */
export function isPortFree(port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (free: boolean) => { socket.destroy(); resolve(free); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(false));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED'));
  });
}

export interface StopResult {
  status: 'stopped' | 'none' | 'stale' | 'failed';
  home: string;
  pid?: number;
  port?: number;
  kind?: InstanceKind;
  /** How it ended: it accepted the request and exited, or its process was ended. */
  method?: 'request' | 'kill';
  portFree?: boolean;
  reason?: 'exited' | 'recycled' | 'unreadable' | 'unverified' | 'kill-refused';
}

export interface StopDeps {
  alive: (pid: number) => boolean;
  facts: (pid: number) => Promise<ProcessFacts | undefined>;
  ask: (home: string, port: number) => Promise<boolean>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  portFree: (port: number) => Promise<boolean>;
  platform: NodeJS.Platform;
  /** How long a `starting` instance is given to listen, an asked one to exit, and a signalled one before SIGKILL. */
  startMs: number;
  exitMs: number;
  killMs: number;
}

const defaults: StopDeps = {
  alive: (pid) => isPidAlive(pid),
  facts: (pid) => processFacts(pid),
  ask: async (home, port) => (await askInstance(home, port, '/v1/shutdown'))?.status === 202,
  kill: (pid, signal) => { process.kill(pid, signal); },
  portFree: (port) => isPortFree(port),
  platform: process.platform,
  startMs: 5_000,
  exitMs: 10_000,
  killMs: 5_000,
};

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

/** Removes the record if it still names `pid`: a new instance may have claimed the folder meanwhile. */
function removeRecord(home: string, pid: number) {
  if (readServeLock(home, () => true)?.info.pid !== pid) return;
  try { rmSync(serveLockPath(home), { force: true }); } catch { /* the next start reclaims a dead PID's record */ }
}

/** Removes both traces of a process that is gone, or that is not Drishya. */
function forget(home: string, pid: number) {
  removeRecord(home, pid);
  removeEntry(pid);
}

function recordKind(home: string): InstanceKind {
  try { return (JSON.parse(readFileSync(serveLockPath(home), 'utf8')) as { kind?: unknown }).kind === 'embed-worker' ? 'embed' : 'serve'; }
  catch { return 'serve'; }
}

export interface Target {
  home: string;
  pid: number;
  port?: number;
  kind: InstanceKind;
  /** Judges what the system says about the PID, before it may be ended. */
  owns: (facts: ProcessFacts | undefined) => 'owned' | 'recycled' | 'unknown';
}

/** Ends one instance: asked first; its process ended only when `owns` says it is that instance. */
export async function endInstance(target: Target, overrides: Partial<StopDeps> = {}): Promise<StopResult> {
  const deps = { ...defaults, ...overrides };
  const { home, pid, port, kind } = target;
  const base = { home, pid, kind, ...(port === undefined ? {} : { port }) };
  const gone = () => !deps.alive(pid);
  const stale = (reason: 'exited' | 'recycled'): StopResult => { forget(home, pid); return { status: 'stale', ...base, reason }; };
  const stopped = async (method: 'request' | 'kill'): Promise<StopResult> => {
    forget(home, pid);
    return { status: 'stopped', ...base, method, ...(port === undefined ? {} : { portFree: await deps.portFree(port) }) };
  };
  if (gone()) return stale('exited');
  if (port !== undefined && await deps.ask(home, port).catch(() => false) && await until(gone, deps.exitMs)) return stopped('request');
  if (gone()) return stale('exited');

  const owner = target.owns(await deps.facts(pid));
  // It may have finished its own shutdown while the process was being looked up.
  if (gone()) return stopped('request');
  if (owner === 'recycled') return stale('recycled');
  if (owner === 'unknown') return { status: 'failed', ...base, reason: 'unverified' };
  try {
    deps.kill(pid, 'SIGTERM'); // Windows has no signals: this ends the process
    if (!await until(gone, deps.killMs) && deps.platform !== 'win32') {
      deps.kill(pid, 'SIGKILL');
      await until(gone, deps.killMs);
    }
  } catch {
    if (!gone()) return { status: 'failed', ...base, reason: 'kill-refused' };
  }
  return gone() ? stopped('kill') : { status: 'failed', ...base, reason: 'kill-refused' };
}

/** Stops the instance that holds `home`'s record. */
export async function stopInstance(home: string, overrides: Partial<StopDeps> = {}): Promise<StopResult> {
  const deps = { ...defaults, ...overrides };
  let record = readServeLock(home, deps.alive);
  if (!record) {
    if (!existsSync(serveLockPath(home))) return { status: 'none', home };
    try { rmSync(serveLockPath(home), { force: true }); } catch { /* best effort */ }
    return { status: 'stale', home, reason: 'unreadable' };
  }
  const pid = record.info.pid;
  const kind = recordKind(home);
  if (!record.alive) {
    forget(home, pid);
    return { status: 'stale', home, pid, kind, reason: 'exited' };
  }
  // One that is still starting has no port yet; give it a moment so it can be asked rather than ended.
  await until(() => {
    record = readServeLock(home, deps.alive) ?? record;
    return !record!.alive || record!.info.phase === 'listening';
  }, deps.startMs);
  const { port, startedAt } = record!.info;
  // Its own listing identifies it exactly; an instance from before the registry is judged by the record's time.
  const listed: InstanceEntry | undefined = readRegistry().find((e) => e.pid === pid && resolve(e.home) === resolve(home));
  return endInstance({ home, pid, port, kind, owns: (facts) => (listed ? ownsEntry(listed.startedMs, facts) : ownsRecord(startedAt, facts)) }, overrides);
}

export function describeStop(result: StopResult): string {
  const { home, pid, port, kind } = result;
  const who = [kind ?? 'serve', `PID ${pid}`, ...(port === undefined ? [] : [`port ${port}`])].join(', ');
  if (result.status === 'none') return `No Drishya is running for ${home}.`;
  if (result.status === 'stale') {
    const why = result.reason === 'recycled' ? `PID ${pid} now belongs to another program, which was not touched`
      : result.reason === 'unreadable' ? 'it could not be read' : `PID ${pid} has already exited`;
    return `No Drishya is running for ${home}. Removed a leftover serve.pid: ${why}.`;
  }
  if (result.status === 'failed') {
    const why = result.reason === 'unverified' ? 'it did not answer, and it cannot be confirmed as that Drishya, so it was not ended'
      : 'it did not answer, and the system would not end it';
    return `Could not stop Drishya (${who}) for ${home}: ${why}. End PID ${pid} yourself, then run \`drishya stop\` again.`;
  }
  const how = result.method === 'kill' ? ' It did not answer the shutdown request, so its process was ended.' : '';
  const free = port === undefined ? '' : result.portFree ? ` Port ${port} is free.` : ` Port ${port} is still in use by another program.`;
  return `Stopped Drishya (${who}).${how}${free}`;
}
