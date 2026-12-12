// `drishya stop` (#598): ends the running Drishya for one data folder. It asks first, over the loopback API, with a one-use
// claim that only a process able to write the data folder can make. A process is ended by its PID only as a last resort, and
// only when it is shown to be the one that wrote `serve.pid`: a PID is reused after its process exits.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { chmod, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isPidAlive, readServeLock, serveLockPath } from './serve-lock.ts';

const CLAIM_MS = 30_000;
const claimPath = (home: string, nonce: string) => join(home, 'control', `stop-${nonce}`);

/** A one-use proof, for the running instance of `home`, that the asker can write that folder. It is not a sign-in. */
export async function createStopClaim(home: string): Promise<{ nonce: string; dispose: () => Promise<void> }> {
  const dir = join(home, 'control');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  const nonce = randomBytes(16).toString('hex');
  await writeFile(claimPath(home, nonce), '', { flag: 'wx', mode: 0o600 });
  return { nonce, dispose: () => rm(claimPath(home, nonce), { force: true }) };
}

/** True once, for a claim made under `home` in the last 30 seconds. */
export async function consumeStopClaim(home: string, nonce: unknown, now: () => number = Date.now): Promise<boolean> {
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) return false;
  try {
    const info = await lstat(claimPath(home, nonce));
    if (!info.isFile()) return false;
    await rm(claimPath(home, nonce)); // without `force`: of two askers with one claim, only one removes it
    return now() - info.mtimeMs < CLAIM_MS;
  } catch {
    return false;
  }
}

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

/** Asks the instance on `port` to stop. True when it accepted. */
export function askShutdown(port: number, claim: string, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ claim });
    const req = request({ host: '127.0.0.1', port, path: '/v1/shutdown', method: 'POST', agent: false, timeout: timeoutMs,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      resolve(res.statusCode === 202);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end(body);
  });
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

export type InstanceKind = 'serve' | 'embed-worker';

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
  ask: async (home, port) => {
    const claim = await createStopClaim(home);
    try { return await askShutdown(port, claim.nonce); }
    finally { await claim.dispose().catch(() => undefined); }
  },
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

function recordKind(home: string): InstanceKind {
  try { return (JSON.parse(readFileSync(serveLockPath(home), 'utf8')) as { kind?: unknown }).kind === 'embed-worker' ? 'embed-worker' : 'serve'; }
  catch { return 'serve'; }
}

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
    removeRecord(home, pid);
    return { status: 'stale', home, pid, kind, reason: 'exited' };
  }
  // One that is still starting has no port yet; give it a moment so it can be asked rather than ended.
  await until(() => {
    record = readServeLock(home, deps.alive) ?? record;
    return !record!.alive || record!.info.phase === 'listening';
  }, deps.startMs);
  const port = record!.info.port;
  const base = { home, pid, kind, ...(port === undefined ? {} : { port }) };
  const stopped = async (method: 'request' | 'kill'): Promise<StopResult> => {
    removeRecord(home, pid);
    return { status: 'stopped', ...base, method, ...(port === undefined ? {} : { portFree: await deps.portFree(port) }) };
  };
  const gone = () => !deps.alive(pid);

  if (port !== undefined && await deps.ask(home, port).catch(() => false) && await until(gone, deps.exitMs)) return stopped('request');
  if (gone()) { removeRecord(home, pid); return { status: 'stale', ...base, reason: 'exited' }; }

  const owner = ownsRecord(record!.info.startedAt, await deps.facts(pid));
  // It may have finished its own shutdown while the process was being looked up.
  if (gone()) return stopped('request');
  if (owner === 'recycled') {
    removeRecord(home, pid);
    return { status: 'stale', ...base, reason: 'recycled' };
  }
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

export function describeStop(result: StopResult): string {
  const { home, pid, port, kind } = result;
  const who = [kind === 'embed-worker' ? 'embed view' : 'drishya serve', `PID ${pid}`, ...(port === undefined ? [] : [`port ${port}`])].join(', ');
  if (result.status === 'none') return `No Drishya is running for ${home}.`;
  if (result.status === 'stale') {
    const why = result.reason === 'recycled' ? `PID ${pid} now belongs to another program, which was not touched`
      : result.reason === 'unreadable' ? 'it could not be read' : `PID ${pid} has already exited`;
    return `No Drishya is running for ${home}. Removed a leftover serve.pid: ${why}.`;
  }
  if (result.status === 'failed') {
    const why = result.reason === 'unverified' ? 'it did not answer, and it cannot be confirmed as the process that wrote serve.pid, so it was not ended'
      : 'it did not answer, and the system would not end it';
    return `Could not stop Drishya (${who}) for ${home}: ${why}. End PID ${pid} yourself, then run \`drishya stop\` again.`;
  }
  const how = result.method === 'kill' ? ' It did not answer the shutdown request, so its process was ended.' : '';
  const free = port === undefined ? '' : result.portFree ? ` Port ${port} is free.` : ` Port ${port} is still in use by another program.`;
  return `Stopped Drishya (${who}).${how}${free}`;
}
