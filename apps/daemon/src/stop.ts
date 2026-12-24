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

/**
 * What holds a port that is not free (0.2.1). `leftover`: the PID the system names has ended, so the system has not let go
 * of the port yet; Windows can keep listing an ended process for a few seconds after a forced stop. `stopped` says that PID
 * is the Drishya just stopped (or the one whose leftover serve.pid was found). `drishya`: another running Drishya, shown to
 * be the one that listed itself. `other`: a running program that is not a listed Drishya. `unknown`: the system named none.
 */
export type PortHolder =
  | { state: 'leftover'; pid: number; stopped: boolean }
  | { state: 'drishya'; pid: number; kind: InstanceKind; home: string }
  | { state: 'other'; pid: number; program?: string }
  | { state: 'unknown' };

/** PIDs listening on `port` in `netstat -ano` (Windows). A listening row has no remote end; its state word is translated, so it is not read. */
export function parseNetstatListeners(output: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const row = /^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s.*?(\d+)\s*$/i.exec(line);
    if (row && Number(row[1]) === port && Number(row[2]) > 0) pids.add(Number(row[2]));
  }
  return [...pids];
}

/** PIDs in `lsof -Fp` (`p1234` lines) or `ss -p` (`pid=1234`) output. */
export function parseUnixListeners(output: string): number[] {
  const pids = [...output.matchAll(/^p(\d+)$|pid=(\d+)/gm)].map((m) => Number(m[1] ?? m[2])).filter((pid) => pid > 0);
  return [...new Set(pids)];
}

/** The PIDs the system says listen on the port. Empty when it names none or will not say. */
export async function portListeners(port: number, platform: NodeJS.Platform = process.platform): Promise<number[]> {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return [];
  if (platform === 'win32') {
    const netstat = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'NETSTAT.EXE');
    return parseNetstatListeners(await run(netstat, ['-ano', '-p', 'TCP']) + await run(netstat, ['-ano', '-p', 'TCPv6']), port);
  }
  const env = { ...process.env, LC_ALL: 'C' };
  const lsof = parseUnixListeners(await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], env));
  if (lsof.length || platform !== 'linux') return lsof;
  return parseUnixListeners(await run('ss', ['-Hltnp', 'sport', '=', `:${port}`], env));
}

export interface HolderDeps {
  listeners: (port: number) => Promise<number[]>;
  alive: (pid: number) => boolean;
  facts: (pid: number) => Promise<ProcessFacts | undefined>;
  registry: () => InstanceEntry[];
}

const holderDefaults: HolderDeps = { listeners: (port) => portListeners(port), alive: (pid) => isPidAlive(pid), facts: (pid) => processFacts(pid), registry: () => readRegistry() };

/**
 * Who holds `port`. `stoppedPid` is the Drishya that was just stopped, or whose leftover serve.pid was found. Only looks:
 * nothing is ended here. A real other program is reported before a leftover, since a leftover lets go on its own.
 */
export async function findPortHolder(port: number, stoppedPid?: number, overrides: Partial<HolderDeps> = {}): Promise<PortHolder> {
  const deps = { ...holderDefaults, ...overrides };
  const holders: PortHolder[] = [];
  for (const pid of await deps.listeners(port).catch(() => [])) {
    if (!deps.alive(pid)) { holders.push({ state: 'leftover', pid, stopped: pid === stoppedPid }); continue; }
    const facts = await deps.facts(pid);
    const listed = deps.registry().find((e) => e.pid === pid);
    if (listed && ownsEntry(listed.startedMs, facts) !== 'recycled') holders.push({ state: 'drishya', pid, kind: listed.kind, home: listed.home });
    else holders.push({ state: 'other', pid, ...(facts?.program ? { program: shownName(facts.program) } : {}) });
  }
  const rank = { other: 0, drishya: 1, leftover: 2, unknown: 3 } as const;
  return holders.sort((a, b) => rank[a.state] - rank[b.state])[0] ?? { state: 'unknown' };
}

/** A program's own name for a message: no folder, no `.exe`, never its arguments (a command line can carry a secret). */
const shownName = (program: string) => program.split(' ')[0]!.split(/[\\/]/).pop()!.replace(/\.exe$/i, '');

const ANOTHER_PORT = '`drishya serve --port <number>`';

/** What `serve` says when the port it was asked for is taken. Names the port, what holds it, and the next step. */
export function heldPortMessage(port: number, holder: PortHolder): string {
  switch (holder.state) {
    case 'leftover': {
      const who = holder.stopped ? `the Drishya that was stopped (PID ${holder.pid}), which has ended`
        : `PID ${holder.pid}, which has ended (often a Drishya that was force-stopped)`;
      return `Port ${port} is still held for ${who}: the system has not let go of the port yet. Wait a few seconds and run \`drishya serve\` again, or start on another port with ${ANOTHER_PORT}.`;
    }
    case 'drishya':
      return `Port ${port} is used by another Drishya (${holder.kind}, PID ${holder.pid}, ${holder.home}). See it with \`drishya ps\` and stop it with \`drishya stop ${port}\`, or start on another port with ${ANOTHER_PORT}.`;
    case 'other':
      return `Port ${port} is in use by another program (${holder.program ? `${holder.program}, ` : ''}PID ${holder.pid}). Start on another port with ${ANOTHER_PORT}, or close that program and retry.`;
    default:
      return `Port ${port} is in use, and the system did not say by which program. If a Drishya was just force-stopped, wait a few seconds and run \`drishya serve\` again; otherwise start on another port with ${ANOTHER_PORT}.`;
  }
}

/** What `drishya stop` adds about the port of the Drishya it stopped or found gone. Empty when there is no port to report. */
export function portNote(port: number | undefined, portFree: boolean | undefined, holder: PortHolder | undefined): string {
  if (port === undefined || portFree === undefined) return '';
  if (portFree) return ` Port ${port} is free.`;
  const wait = `Wait a few seconds before starting Drishya on it again, or use ${ANOTHER_PORT}.`;
  switch (holder?.state) {
    case 'leftover':
      return holder.stopped ? ` Port ${port} is not free yet: the system still holds it for this Drishya, whose process has ended. ${wait}`
        : ` Port ${port} is not free yet: the system still holds it for PID ${holder.pid}, which has ended. ${wait}`;
    case 'drishya':
      return ` Port ${port} is now used by another Drishya (${holder.kind}, PID ${holder.pid}, ${holder.home}).`;
    case 'other':
      return ` Port ${port} is still in use by another program (${holder.program ? `${holder.program}, ` : ''}PID ${holder.pid}).`;
    default:
      return ` Port ${port} is not free yet, and the system did not say what holds it. ${wait}`;
  }
}

/** `serve`'s error for a port it could not listen on: the plain message above in place of Node's `EADDRINUSE`. Others pass through. */
export async function explainListenError(error: unknown, stoppedPid?: number, overrides: Partial<HolderDeps> = {}): Promise<unknown> {
  const { code, port } = (error ?? {}) as { code?: unknown; port?: unknown };
  if (code !== 'EADDRINUSE' || typeof port !== 'number' || port <= 0) return error;
  return new Error(heldPortMessage(port, await findPortHolder(port, stoppedPid, overrides)), { cause: error });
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
  /** Present only when the port is not free: what holds it. */
  portHolder?: PortHolder;
  reason?: 'exited' | 'recycled' | 'unreadable' | 'unverified' | 'kill-refused';
}

export interface StopDeps {
  alive: (pid: number) => boolean;
  facts: (pid: number) => Promise<ProcessFacts | undefined>;
  ask: (home: string, port: number) => Promise<boolean>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  portFree: (port: number) => Promise<boolean>;
  /** What holds a port that is not free; `stoppedPid` is the Drishya just stopped or found gone. */
  holder: (port: number, stoppedPid: number) => Promise<PortHolder>;
  platform: NodeJS.Platform;
  /** How long a `starting` instance is given to listen, an asked one to exit, and a signalled one before SIGKILL. */
  startMs: number;
  exitMs: number;
  killMs: number;
  /** How long an ended process's port is given to come free before it is reported as held. */
  portMs: number;
}

const defaults: StopDeps = {
  alive: (pid) => isPidAlive(pid),
  facts: (pid) => processFacts(pid),
  ask: async (home, port) => (await askInstance(home, port, '/v1/shutdown'))?.status === 202,
  kill: (pid, signal) => { process.kill(pid, signal); },
  portFree: (port) => isPortFree(port),
  holder: (port, stoppedPid) => findPortHolder(port, stoppedPid),
  platform: process.platform,
  startMs: 5_000,
  exitMs: 10_000,
  killMs: 5_000,
  portMs: 3_000,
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
  // A port that is not free is reported with what holds it, never as "another program" when it is this Drishya's leftover.
  const held = async (port: number): Promise<Partial<StopResult>> => ({ portFree: false, portHolder: await deps.holder(port, pid).catch((): PortHolder => ({ state: 'unknown' })) });
  const stale = (reason: 'exited' | 'recycled'): StopResult => { forget(home, pid); return { status: 'stale', ...base, reason }; };
  /** An ended Drishya's port: says nothing when it is free, as before; says what holds it when it is not. */
  const exited = async (): Promise<StopResult> => {
    const result = stale('exited');
    return port === undefined || await deps.portFree(port).catch(() => true) ? result : { ...result, ...await held(port) };
  };
  const stopped = async (method: 'request' | 'kill'): Promise<StopResult> => {
    forget(home, pid);
    if (port === undefined) return { status: 'stopped', ...base, method };
    // The system can take a moment to let go of an ended process's port.
    let free = await deps.portFree(port);
    for (const deadline = Date.now() + deps.portMs; !free && Date.now() < deadline;) { await sleep(250); free = await deps.portFree(port); }
    return { status: 'stopped', ...base, method, ...(free ? { portFree: true } : await held(port)) };
  };
  if (gone()) return exited();
  if (port !== undefined && await deps.ask(home, port).catch(() => false) && await until(gone, deps.exitMs)) return stopped('request');
  if (gone()) return exited();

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
    // After a forced stop, the system may still hold its port: say so, and what holds it. A free port changes nothing here.
    const { port } = record.info;
    if (port === undefined || await deps.portFree(port).catch(() => true)) return { status: 'stale', home, pid, kind, reason: 'exited' };
    const portHolder = await deps.holder(port, pid).catch((): PortHolder => ({ state: 'unknown' }));
    return { status: 'stale', home, pid, port, kind, reason: 'exited', portFree: false, portHolder };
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
    return `No Drishya is running for ${home}. Removed a leftover serve.pid: ${why}.${result.portFree === false ? portNote(port, false, result.portHolder) : ''}`;
  }
  if (result.status === 'failed') {
    const why = result.reason === 'unverified' ? 'it did not answer, and it cannot be confirmed as that Drishya, so it was not ended'
      : 'it did not answer, and the system would not end it';
    return `Could not stop Drishya (${who}) for ${home}: ${why}. End PID ${pid} yourself, then run \`drishya stop\` again.`;
  }
  const how = result.method === 'kill' ? ' It did not answer the shutdown request, so its process was ended.' : '';
  return `Stopped Drishya (${who}).${how}${portNote(port, result.portFree, result.portHolder)}`;
}
