// The per-process record `drishya ps` reads, when another program holds it open while Drishya saves it.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listInstances } from '../src/instances.ts';
import { readRegistry, registerInstance, type Registration } from '../src/registry.ts';

// `held` stands for another program that has the record open: every rename over it is refused.
const disk = vi.hoisted(() => ({ held: false, renames: 0 }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (from: string, to: string) => {
    disk.renames++;
    if (disk.held) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    fs.renameSync(from, to);
  } };
});

const own = `${process.pid}.json`;
const runtimeBefore = process.env.DRISHYA_RUNTIME_DIR;
let dir: string;
let registration: Registration | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-registry-'));
  process.env.DRISHYA_RUNTIME_DIR = dir;
  disk.held = false; disk.renames = 0;
});
afterEach(() => {
  registration?.remove(); registration = undefined;
  vi.restoreAllMocks(); vi.useRealTimers(); // in this order: a spy on a fake timer would put the fake one back
  if (runtimeBefore === undefined) delete process.env.DRISHYA_RUNTIME_DIR; else process.env.DRISHYA_RUNTIME_DIR = runtimeBefore;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const record = () => readRegistry(dir)[0];

describe('a listing that could not be saved', () => {
  const platform = process.platform;
  // As on Linux, where a refused rename fails at once: the second of blocking retries is not what these tests are about.
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); });

  it('is saved once the file is let go, with the newest port and kind', () => {
    registration = registerInstance('home', dir);
    disk.held = true;
    registration.update({ port: 1001 });
    vi.advanceTimersByTime(60_000);
    registration.update({ port: 1002 });
    registration.update({ kind: 'embed' });
    expect(record()).toMatchObject({ kind: 'serve' });
    expect(record()!.port).toBeUndefined();
    disk.held = false;
    vi.advanceTimersByTime(1_100); // the longest pause between two tries
    expect(record()).toMatchObject({ port: 1002, kind: 'embed' });
    expect(vi.getTimerCount()).toBe(0);
    expect(readdirSync(dir)).toEqual([own]);
  });

  it('also when it was the first one', () => {
    disk.held = true;
    registration = registerInstance('home', dir);
    expect(readdirSync(dir)).toEqual([]);
    disk.held = false;
    vi.advanceTimersByTime(1_100);
    expect(record()).toMatchObject({ pid: process.pid });
  });

  it('is never written after the instance was removed', () => {
    registration = registerInstance('home', dir);
    disk.held = true;
    registration.update({ port: 4321 });
    expect(vi.getTimerCount()).toBe(1);
    registration.remove();
    expect(vi.getTimerCount()).toBe(0);
    disk.held = false;
    registration.update({ port: 4322 });
    vi.advanceTimersByTime(60_000);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('does not keep the process alive while it waits', () => {
    const timers: NodeJS.Timeout[] = [], start = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => { const timer = start(fn, ms); timers.push(timer); return timer; }) as typeof setTimeout);
    registration = registerInstance('home', dir);
    disk.held = true;
    registration.update({ port: 4321 });
    vi.advanceTimersByTime(5_000);
    expect(timers.length).toBeGreaterThan(1);
    expect(timers.some((timer) => timer.hasRef())).toBe(false);
  });

  it('is not tried again in a folder that cannot be written, and nothing is thrown', () => {
    const file = join(dir, 'not-a-folder');
    writeFileSync(file, '');
    registration = registerInstance('home', file);
    registration.update({ port: 4321 });
    expect(vi.getTimerCount()).toBe(0);
    expect(disk.renames).toBe(0);
  });
});

// The real thing: another process has the record open, allowing reads but not a replacement, until it is told to let go.
it.runIf(process.platform === 'win32')('`drishya ps` gets the port after another program held the record for over two seconds', async () => {
  registration = registerInstance('home', dir);
  const letGo = join(dir, 'let-go');
  const script = "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); while (-not (Test-Path -LiteralPath $env:LET_GO)) { Start-Sleep -Milliseconds 20 }; $f.Close()";
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, HELD: join(dir, own), LET_GO: letGo }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const ended = new Promise((resolve) => holder.once('exit', resolve));
  const shown = async () => (await listInstances(dir, { status: async (_home, port) => ({ pid: process.pid, port, version: 't', cpuPercent: 0, rssBytes: 0, sessions: [] }),
    facts: async () => ({ program: 'node', startedMs: record()!.startedMs }) })).map((i) => [i.port, i.state]);
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const began = performance.now();
    registration.update({ port: 4321 });
    let turns = 0;
    while (performance.now() - began < 2_500) { turns++; await new Promise((resolve) => setTimeout(resolve, 20)); }
    expect(turns).toBeGreaterThan(5); // the wait after the first second does not block
    expect(await shown()).toEqual([[undefined, 'starting']]);
    writeFileSync(letGo, '');
    await ended;
    rmSync(letGo);
    await vi.waitFor(async () => expect(await shown()).toEqual([[4321, 'running']]), { timeout: 10_000, interval: 25 });
    expect(readdirSync(dir)).toEqual([own]);
  } finally {
    holder.kill(); await ended;
  }
}, 60_000);
