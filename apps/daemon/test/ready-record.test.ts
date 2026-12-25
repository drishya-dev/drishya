import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDiagnosticSink } from '@drishya/contracts';
import { replaceFile } from '../src/replace-file.ts';
import { acquireServeLock, readServeLock, serveLockPath } from '../src/serve-lock.ts';

// `held` stands for another program that has serve.pid open: every rename over it is refused.
const disk = vi.hoisted(() => ({ held: false, renames: 0 }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (from: string, to: string) => {
    disk.renames++;
    if (disk.held) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    fs.renameSync(from, to);
  } };
});

const PID = 11111, OTHER = 22222;
let dir: string;
let lines: Record<string, unknown>[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-ready-'));
  disk.held = false; disk.renames = 0; lines = [];
  setDiagnosticSink({ report: (kind, fields) => { lines.push({ kind, ...fields }); } });
});
afterEach(() => {
  setDiagnosticSink(undefined);
  vi.restoreAllMocks(); vi.useRealTimers(); // in this order: a spy on a fake timer would put the fake one back
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const record = () => readServeLock(dir, () => true)?.info;
const outcomes = () => lines.map((line) => `${line.kind} ${line.outcome}`);

describe('a ready record that could not be saved', () => {
  const platform = process.platform;
  // As on Linux, where a refused rename fails at once: the second of blocking retries is not what these tests are about.
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); });

  it('is saved once the file is let go, with one log line for the wait and one for the end of it', () => {
    const lock = acquireServeLock(dir, PID, () => false);
    disk.held = true;
    lock.update({ port: 4321, phase: 'listening' });
    vi.advanceTimersByTime(60_000);
    expect(record()).toMatchObject({ pid: PID, phase: 'starting' });
    expect(outcomes()).toEqual(['ready-record waiting']);
    disk.held = false;
    vi.advanceTimersByTime(1_100); // the longest pause between two tries
    expect(record()).toMatchObject({ pid: PID, port: 4321, phase: 'listening' });
    expect(outcomes()).toEqual(['ready-record waiting', 'ready-record saved']);
    expect(vi.getTimerCount()).toBe(0);
    expect(readdirSync(dir)).toEqual(['serve.pid']);
    lock.release();
  });

  it('saves the newest of several updates, and no older one after it', () => {
    const lock = acquireServeLock(dir, PID, () => false);
    disk.held = true;
    for (const port of [1001, 1002, 1003]) { lock.update({ port, phase: 'listening' }); vi.advanceTimersByTime(500); }
    disk.held = false;
    vi.advanceTimersByTime(1_100);
    expect(record()).toMatchObject({ port: 1003, phase: 'listening' });
    lock.update({ port: 1004 });
    vi.advanceTimersByTime(60_000);
    expect(record()?.port).toBe(1004);
    expect(outcomes()).toEqual(['ready-record waiting', 'ready-record saved']);
    lock.release();
  });

  it('stops trying on release, and never makes the file again', () => {
    const lock = acquireServeLock(dir, PID, () => false);
    disk.held = true;
    lock.update({ port: 4321, phase: 'listening' });
    expect(vi.getTimerCount()).toBe(1);
    lock.release();
    expect(vi.getTimerCount()).toBe(0);
    disk.held = false;
    vi.advanceTimersByTime(60_000);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves the record alone when another Drishya has taken it over', () => {
    const lock = acquireServeLock(dir, PID, () => false);
    disk.held = true;
    lock.update({ port: 4321, phase: 'listening' });
    expect(vi.getTimerCount()).toBe(1);
    writeFileSync(serveLockPath(dir), JSON.stringify({ pid: OTHER, port: 5555, startedAt: new Date().toISOString(), phase: 'listening' }));
    disk.held = false; disk.renames = 0;
    vi.advanceTimersByTime(60_000);
    expect(disk.renames).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(lock.owned).toBe(false);
    lock.release();
    expect(record()).toMatchObject({ pid: OTHER, port: 5555 });
    expect(readdirSync(dir)).toEqual(['serve.pid']);
  });

  it('is made again when the file has disappeared meanwhile, without replacing one', () => {
    const lock = acquireServeLock(dir, PID, () => false);
    disk.held = true;
    lock.update({ port: 4321, phase: 'listening' });
    rmSync(serveLockPath(dir));
    disk.renames = 0;
    vi.advanceTimersByTime(1_100);
    expect(record()).toMatchObject({ pid: PID, port: 4321, phase: 'listening' });
    expect(disk.renames).toBe(0);
    lock.release();
  });

  it('does not keep the process alive while it waits', () => {
    const timers: NodeJS.Timeout[] = [], start = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => { const timer = start(fn, ms); timers.push(timer); return timer; }) as typeof setTimeout);
    const lock = acquireServeLock(dir, PID, () => false);
    disk.held = true;
    lock.update({ port: 4321, phase: 'listening' });
    vi.advanceTimersByTime(5_000);
    expect(timers.length).toBeGreaterThan(1);
    expect(timers.some((timer) => timer.hasRef())).toBe(false);
    lock.release();
  });
});

// With the waits themselves taken out, what is left of each retry is the random part.
it('ends each blocking wait with a random part, so retries cannot keep step with a reader', () => {
  vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
  const draw = vi.spyOn(Math, 'random').mockReturnValue(0.99);
  let calls = 0;
  const began = performance.now();
  replaceFile('a', 'b', () => { if (++calls <= 10) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }, 'win32');
  expect(performance.now() - began).toBeGreaterThanOrEqual(79); // ten times 0.99 of 8 ms
  expect(draw).toHaveBeenCalledTimes(10);
});

// The real thing: another process has the file open, allowing reads but not a replacement, until it is told to let go.
it.runIf(process.platform === 'win32')('reaches "listening" after another program held the file for over two seconds', async () => {
  const lock = acquireServeLock(dir, PID, () => false);
  const letGo = join(dir, 'let-go');
  const script = "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); while (-not (Test-Path -LiteralPath $env:LET_GO)) { Start-Sleep -Milliseconds 20 }; $f.Close()";
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, HELD: serveLockPath(dir), LET_GO: letGo }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const ended = new Promise((resolve) => holder.once('exit', resolve));
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const began = performance.now();
    lock.update({ port: 4321, phase: 'listening' });
    let turns = 0;
    while (performance.now() - began < 2_500) { turns++; await new Promise((resolve) => setTimeout(resolve, 20)); }
    expect(turns).toBeGreaterThan(5); // the wait after the first second does not block
    expect(record()).toMatchObject({ pid: PID, phase: 'starting' });
    writeFileSync(letGo, '');
    await ended;
    rmSync(letGo);
    await vi.waitFor(() => expect(record()).toMatchObject({ pid: PID, port: 4321, phase: 'listening' }), { timeout: 10_000, interval: 25 });
    expect(outcomes()).toEqual(['ready-record waiting', 'ready-record saved']);
    expect(readdirSync(dir)).toEqual(['serve.pid']);
  } finally {
    holder.kill(); await ended; lock.release();
  }
}, 60_000);
