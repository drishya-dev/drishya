// 0.2.1: what `serve` and `drishya stop` say when a port is not free. After a forced stop Windows can keep listing the
// ended process on its port for a few seconds; that is a Drishya leftover, never "another program". Nothing here ends a
// process: every PID is made up, and every lookup is a stand-in.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { InstanceEntry } from '../src/registry.ts';
import { serveLockPath } from '../src/serve-lock.ts';
import {
  describeStop, endInstance, explainListenError, findPortHolder, heldPortMessage, parseNetstatListeners, parseUnixListeners, portNote,
  stopInstance, type HolderDeps, type PortHolder, type StopDeps,
} from '../src/stop.ts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'drishya-held-port-')); dirs.push(dir); return dir; };

const STARTED = Date.parse('2026-12-22T04:00:00.000Z');
const entry = (pid: number, over: Partial<InstanceEntry> = {}): InstanceEntry => ({
  id: 'a1b2c3', pid, startedMs: STARTED, home: 'C:\\scratch\\other', port: 7878, kind: 'embed', version: '0.2.1', startedAt: new Date(STARTED).toISOString(), ...over,
});
/** A system that names `pids` on the port; `running` are alive, with what Get-Process or `ps` would say about them. */
const system = (pids: number[], running: Record<number, { program: string; startedMs?: number }> = {}, listed: InstanceEntry[] = []): Partial<HolderDeps> => ({
  listeners: async () => pids,
  alive: (pid) => pid in running,
  facts: async (pid) => running[pid] && { startedMs: STARTED, ...running[pid] },
  registry: () => listed,
});

describe('reading which PID listens on a port', () => {
  it('reads netstat -ano, whatever language its state column is in', () => {
    const netstat = [
      'Active Connections',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:47811        0.0.0.0:0              LISTENING       32688',
      '  TCP    0.0.0.0:47811          0.0.0.0:0              ABHÖREN         4100',
      '  TCP    [::]:47811             [::]:0                 LISTENING       4100',
      '  TCP    127.0.0.1:47811        127.0.0.1:54133        ESTABLISHED     32688',
      '  TCP    127.0.0.1:47811        127.0.0.1:55576        TIME_WAIT       0',
      '  TCP    127.0.0.1:478110       0.0.0.0:0              LISTENING       99',
      '  TCP    127.0.0.1:7878         0.0.0.0:0              LISTENING       77',
    ].join('\r\n');
    expect(parseNetstatListeners(netstat, 47811)).toEqual([32688, 4100]);
    expect(parseNetstatListeners(netstat, 7878)).toEqual([77]);
    expect(parseNetstatListeners(netstat, 1234)).toEqual([]);
    expect(parseNetstatListeners('', 47811)).toEqual([]);
  });

  it('reads lsof -Fp and ss -p', () => {
    expect(parseUnixListeners('p812\nf20\np812\np901\n')).toEqual([812, 901]);
    expect(parseUnixListeners('LISTEN 0 511 127.0.0.1:47811 0.0.0.0:* users:(("node",pid=1234,fd=20))\n')).toEqual([1234]);
    expect(parseUnixListeners('LISTEN 0 511 127.0.0.1:47811 0.0.0.0:*\n')).toEqual([]); // another user's: no PID shown
  });
});

describe('which holder a taken port has', () => {
  it('is a Drishya leftover when the PID the system names has ended', async () => {
    expect(await findPortHolder(7878, 32688, system([32688]))).toEqual({ state: 'leftover', pid: 32688, stopped: true });
    expect(await findPortHolder(7878, undefined, system([32688]))).toEqual({ state: 'leftover', pid: 32688, stopped: false });
  });

  it('is another Drishya when the PID is one that listed itself', async () => {
    const listed = [entry(5150)];
    expect(await findPortHolder(7878, 32688, system([5150], { 5150: { program: 'node' } }, listed)))
      .toEqual({ state: 'drishya', pid: 5150, kind: 'embed', home: 'C:\\scratch\\other' });
  });

  it('is another program when the PID runs something else, or reused a listed Drishya\'s number', async () => {
    expect(await findPortHolder(7878, 32688, system([4], { 4: { program: 'System' } }))).toEqual({ state: 'other', pid: 4, program: 'System' });
    expect(await findPortHolder(7878, undefined, system([812], { 812: { program: '/usr/bin/python3 -m http.server 7878' } })))
      .toEqual({ state: 'other', pid: 812, program: 'python3' }); // the program's name only, never its arguments
    expect(await findPortHolder(7878, undefined, system([5150], { 5150: { program: 'svchost' } }, [entry(5150)]))).toMatchObject({ state: 'other', pid: 5150 });
    expect(await findPortHolder(7878, undefined, system([5150], { 5150: { program: 'node', startedMs: STARTED + 60_000 } }, [entry(5150)]))).toMatchObject({ state: 'other' });
  });

  it('names a real other program before a leftover, which lets go on its own', async () => {
    expect(await findPortHolder(7878, 32688, system([32688, 4100], { 4100: { program: 'nginx' } }))).toEqual({ state: 'other', pid: 4100, program: 'nginx' });
  });

  it('is unknown when the system names no PID, or the lookup fails', async () => {
    expect(await findPortHolder(7878, 32688, system([]))).toEqual({ state: 'unknown' });
    expect(await findPortHolder(7878, 32688, { ...system([]), listeners: async () => { throw new Error('no netstat'); } })).toEqual({ state: 'unknown' });
  });

  it('only looks: it never ends anything', async () => {
    const kill = vi.spyOn(process, 'kill');
    await findPortHolder(7878, 32688, system([32688, 4100], { 4100: { program: 'nginx' } }));
    expect(kill).not.toHaveBeenCalled();
    kill.mockRestore();
  });
});

describe('what serve says', () => {
  const holders: Record<string, PortHolder> = {
    stopped: { state: 'leftover', pid: 32688, stopped: true },
    ended: { state: 'leftover', pid: 32688, stopped: false },
    drishya: { state: 'drishya', pid: 5150, kind: 'embed', home: 'C:\\scratch\\other' },
    other: { state: 'other', pid: 4100, program: 'nginx' },
    unnamed: { state: 'other', pid: 4100 },
    unknown: { state: 'unknown' },
  };

  it('names the port, what holds it and the next step', () => {
    expect(heldPortMessage(7878, holders.stopped!)).toBe('Port 7878 is still held for the Drishya that was stopped (PID 32688), which has ended: the system has not let go of the port yet. Wait a few seconds and run `drishya serve` again, or start on another port with `drishya serve --port <number>`.');
    expect(heldPortMessage(7878, holders.ended!)).toBe('Port 7878 is still held for PID 32688, which has ended (often a Drishya that was force-stopped): the system has not let go of the port yet. Wait a few seconds and run `drishya serve` again, or start on another port with `drishya serve --port <number>`.');
    expect(heldPortMessage(7878, holders.drishya!)).toBe('Port 7878 is used by another Drishya (embed, PID 5150, C:\\scratch\\other). See it with `drishya ps` and stop it with `drishya stop 7878`, or start on another port with `drishya serve --port <number>`.');
    expect(heldPortMessage(7878, holders.other!)).toBe('Port 7878 is in use by another program (nginx, PID 4100). Start on another port with `drishya serve --port <number>`, or close that program and retry.');
    expect(heldPortMessage(7878, holders.unnamed!)).toBe('Port 7878 is in use by another program (PID 4100). Start on another port with `drishya serve --port <number>`, or close that program and retry.');
    expect(heldPortMessage(7878, holders.unknown!)).toBe('Port 7878 is in use, and the system did not say by which program. If a Drishya was just force-stopped, wait a few seconds and run `drishya serve` again; otherwise start on another port with `drishya serve --port <number>`.');
  });

  it('never blames another program for a Drishya leftover, or for a Drishya', () => {
    for (const name of ['stopped', 'ended', 'drishya', 'unknown']) expect(heldPortMessage(7878, holders[name]!)).not.toContain('another program');
  });

  it('replaces only a taken port\'s error, keeping the original as its cause', async () => {
    const taken = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:7878'), { code: 'EADDRINUSE', port: 7878 });
    const explained = await explainListenError(taken, 32688, system([32688])) as Error;
    expect(explained.message).toBe(heldPortMessage(7878, holders.stopped!));
    expect(explained.cause).toBe(taken);
    const denied = Object.assign(new Error('listen EACCES'), { code: 'EACCES', port: 80 });
    expect(await explainListenError(denied, undefined, system([1]))).toBe(denied);
    expect(await explainListenError('boom')).toBe('boom');
  });
});

describe('what drishya stop says about the port', () => {
  it('says free only when it is free, and otherwise what holds it', () => {
    expect(portNote(7878, true, undefined)).toBe(' Port 7878 is free.');
    expect(portNote(7878, false, { state: 'leftover', pid: 32688, stopped: true })).toBe(' Port 7878 is not free yet: the system still holds it for this Drishya, whose process has ended. Wait a few seconds before starting Drishya on it again, or use `drishya serve --port <number>`.');
    expect(portNote(7878, false, { state: 'leftover', pid: 9, stopped: false })).toBe(' Port 7878 is not free yet: the system still holds it for PID 9, which has ended. Wait a few seconds before starting Drishya on it again, or use `drishya serve --port <number>`.');
    expect(portNote(7878, false, { state: 'drishya', pid: 5150, kind: 'serve', home: '/tmp/x' })).toBe(' Port 7878 is now used by another Drishya (serve, PID 5150, /tmp/x).');
    expect(portNote(7878, false, { state: 'other', pid: 4100, program: 'nginx' })).toBe(' Port 7878 is still in use by another program (nginx, PID 4100).');
    expect(portNote(7878, false, { state: 'unknown' })).toBe(' Port 7878 is not free yet, and the system did not say what holds it. Wait a few seconds before starting Drishya on it again, or use `drishya serve --port <number>`.');
    expect(portNote(undefined, undefined, undefined)).toBe('');
  });

  /** A hung Drishya at PID 32688 on port 7878, ended by `drishya stop`; the port then answers as `free` says, call by call. */
  const ended = (free: boolean[], holder: PortHolder) => {
    let alive = true;
    const portFree = vi.fn(async () => (free.length > 1 ? free.shift()! : free[0]!)); // the last answer repeats
    const holderFn = vi.fn(async () => holder);
    const deps: Partial<StopDeps> = {
      alive: () => alive, ask: async () => false, facts: async () => ({ program: 'node', startedMs: STARTED }),
      kill: () => { alive = false; }, portFree, holder: holderFn, startMs: 0, exitMs: 50, killMs: 200, portMs: 600,
    };
    const home = temp();
    return { holderFn, portFree, run: () => endInstance({ home, pid: 32688, port: 7878, kind: 'serve', owns: () => 'owned' }, deps) };
  };

  it('waits a moment for the port of an ended process, then says it is free', async () => {
    const { run, holderFn, portFree } = ended([false, false, true], { state: 'unknown' });
    const result = await run();
    expect(result).toMatchObject({ status: 'stopped', method: 'kill', portFree: true });
    expect(result).not.toHaveProperty('portHolder');
    expect(portFree).toHaveBeenCalledTimes(3);
    expect(holderFn).not.toHaveBeenCalled();
    expect(describeStop(result)).toBe('Stopped Drishya (serve, PID 32688, port 7878). It did not answer the shutdown request, so its process was ended. Port 7878 is free.');
  });

  it('says the port is still held for this Drishya, never by another program, when the system keeps it', async () => {
    const { run, holderFn } = ended([false], { state: 'leftover', pid: 32688, stopped: true });
    const result = await run();
    expect(holderFn).toHaveBeenCalledWith(7878, 32688);
    expect(result).toMatchObject({ status: 'stopped', portFree: false, portHolder: { state: 'leftover', pid: 32688, stopped: true } });
    expect(describeStop(result)).toBe('Stopped Drishya (serve, PID 32688, port 7878). It did not answer the shutdown request, so its process was ended. Port 7878 is not free yet: the system still holds it for this Drishya, whose process has ended. Wait a few seconds before starting Drishya on it again, or use `drishya serve --port <number>`.');
    expect(describeStop(result)).not.toContain('another program');
  });

  it('names another program that holds the port', async () => {
    const { run } = ended([false], { state: 'other', pid: 4100, program: 'nginx' });
    expect(describeStop(await run())).toContain('Port 7878 is still in use by another program (nginx, PID 4100).');
  });

  it('adds nothing to a leftover serve.pid when its port is free, and says what holds it when not', async () => {
    const record = (home: string) => { mkdirSync(home, { recursive: true }); writeFileSync(serveLockPath(home), JSON.stringify({ pid: 32688, startedAt: new Date(STARTED).toISOString(), phase: 'listening', port: 7878 })); };
    const free = temp();
    record(free);
    const calm = await stopInstance(free, { alive: () => false, portFree: async () => true, holder: async () => { throw new Error('not asked'); } });
    expect(calm).toEqual({ status: 'stale', home: free, pid: 32688, kind: 'serve', reason: 'exited' });
    expect(describeStop(calm)).toBe(`No Drishya is running for ${free}. Removed a leftover serve.pid: PID 32688 has already exited.`);

    const held = temp();
    record(held);
    const holder = vi.fn(async (): Promise<PortHolder> => ({ state: 'leftover', pid: 32688, stopped: true }));
    const result = await stopInstance(held, { alive: () => false, portFree: async () => false, holder });
    expect(holder).toHaveBeenCalledWith(7878, 32688);
    expect(result).toMatchObject({ status: 'stale', reason: 'exited', port: 7878, portFree: false, portHolder: { state: 'leftover' } });
    expect(describeStop(result)).toBe(`No Drishya is running for ${held}. Removed a leftover serve.pid: PID 32688 has already exited. Port 7878 is not free yet: the system still holds it for this Drishya, whose process has ended. Wait a few seconds before starting Drishya on it again, or use \`drishya serve --port <number>\`.`);
  });
});
