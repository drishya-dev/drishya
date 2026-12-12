// #598: the machine-wide registry and what `drishya ps` and `drishya stop` make of it. Everything runs in scratch folders;
// every process ended here is one this file started.
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listInstances, matchInstances, matchSessions, type Instance } from '../src/instances.ts';
import { NOTHING, clean, fit, psText, shortHome, tableRows } from '../src/ps.ts';
import { ownedByUser, readRegistry, registerInstance, registryDir } from '../src/registry.ts';
import { isPidAlive } from '../src/serve-lock.ts';
import { ownsEntry } from '../src/stop.ts';
import { keys, watchInstances, type WatchActions } from '../src/top.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'drishya-ps-')); dirs.push(dir); return dir; };
const runtimeBefore = process.env.DRISHYA_RUNTIME_DIR;
beforeEach(() => { process.env.DRISHYA_RUNTIME_DIR = join(temp(), 'run'); });
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  if (runtimeBefore === undefined) delete process.env.DRISHYA_RUNTIME_DIR; else process.env.DRISHYA_RUNTIME_DIR = runtimeBefore;
});
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

const listed = (entry: Record<string, unknown>) => {
  mkdirSync(registryDir(), { recursive: true });
  writeFileSync(join(registryDir(), `${entry.pid}.json`), JSON.stringify({ id: 'abc123', startedMs: Date.now(), home: temp(), kind: 'serve', version: 't', startedAt: new Date().toISOString(), ...entry }));
};

describe('the registry', () => {
  it('lists a process with its folder, port and kind, holds no secret, and unlists it', () => {
    const home = temp();
    const registration = registerInstance(home);
    registration.update({ port: 4321 });
    registration.update({ kind: 'embed' });
    const [entry] = readRegistry();
    expect(entry).toMatchObject({ pid: process.pid, home, port: 4321, kind: 'embed' });
    expect(entry!.id).toMatch(/^[a-f0-9]{6}$/);
    expect(Math.abs(entry!.startedMs - (Date.now() - process.uptime() * 1000))).toBeLessThan(1_000);
    const text = readFileSync(join(registryDir(), `${process.pid}.json`), 'utf8');
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['home', 'id', 'kind', 'pid', 'port', 'startedAt', 'startedMs', 'version']);
    registration.remove();
    expect(readdirSync(registryDir())).toEqual([]);
  });

  it('ignores what another user could have written, and anything that is not an entry', () => {
    expect(ownedByUser({ uid: 1000, mode: 0o100600 }, 1000)).toBe(true);
    expect(ownedByUser({ uid: 1001, mode: 0o100600 }, 1000)).toBe(false);
    expect(ownedByUser({ uid: 1000, mode: 0o040777 }, 1000)).toBe(false);
    listed({ pid: 4242 });
    expect(readRegistry()).toHaveLength(1);
    // Another account asking: a Unix owner check refuses the folder. Windows reports no owner; the profile folder guards it.
    if (process.platform !== 'win32') expect(readRegistry(registryDir(), process.getuid!() + 1)).toEqual([]);
    copyFileSync(join(registryDir(), '4242.json'), join(registryDir(), '7.json')); // a name that does not match its PID
    writeFileSync(join(registryDir(), '8.json'), '{not json');
    writeFileSync(join(registryDir(), '9.json'), JSON.stringify({ pid: 9, id: '../x', startedMs: 1, home: 'x' }));
    expect(readRegistry().map((e) => e.pid)).toEqual([4242]);
  });

  it('lives under the home folder, never in the shared temporary folder, and only its owner can write it', () => {
    for (const env of [{}, { NODE_ENV: 'test' }, { VITEST: 'true' }]) expect(registryDir(env)).toBe(join(homedir(), '.drishya', 'run'));
    registerInstance(temp()).update({ port: 4321 });
    // Windows reports no mode; there the profile folder's permissions apply.
    if (process.platform !== 'win32') {
      expect(statSync(registryDir()).mode & 0o777).toBe(0o700);
      expect(statSync(join(registryDir(), `${process.pid}.json`)).mode & 0o777).toBe(0o600);
    }
  });

  it('knows its own process from a reused PID', () => {
    const facts = { program: 'node', startedMs: 1_000_000 };
    expect(ownsEntry(1_000_900, facts)).toBe('owned');
    expect(ownsEntry(1_060_000, facts)).toBe('recycled');
    expect(ownsEntry(1_000_000, { program: 'svchost', startedMs: 1_000_000 })).toBe('recycled');
    expect(ownsEntry(1_000_000, { program: 'node' })).toBe('unknown');
    expect(ownsEntry(1_000_000, undefined)).toBe('unknown');
  });
});

describe('listInstances', () => {
  const status = async () => undefined;

  it('removes an entry whose process has exited or whose PID was reused, and keeps one that does not answer', async () => {
    listed({ pid: 11, id: 'aaaaaa', port: 4000 });
    listed({ pid: 12, id: 'bbbbbb', port: 4001, startedMs: 1_000 });
    listed({ pid: 13, id: 'cccccc', port: 4002, startedMs: 5_000_000 });
    const found = await listInstances(temp(), { alive: (pid) => pid !== 11, facts: async () => ({ program: 'node', startedMs: 5_000_000 }), status });
    expect(found.map((i) => [i.id, i.state])).toEqual([['cccccc', 'not-answering']]);
    expect(readRegistry().map((e) => e.pid)).toEqual([13]);
  });

  it('takes an instance at its word only when it answers for that PID', async () => {
    listed({ pid: 14, port: 4000, startedMs: 5_000 });
    const found = await listInstances(temp(), { alive: () => true, facts: async () => ({ program: 'node', startedMs: 5_000 }),
      status: async () => ({ pid: 99, port: 4000, version: 'x', cpuPercent: 1, rssBytes: 1, sessions: [] }) });
    expect(found[0]!.state).toBe('not-answering');
  });
});

const instance = (over: Partial<Instance> = {}): Instance => ({
  id: 'a1b2c3', pid: 100, home: join(tmpdir(), 'one'), port: 4000, kind: 'serve', version: 't', startedAt: '2026-12-12T10:00:00.000Z', startedMs: 1,
  state: 'running', cpuPercent: 1.4, rssBytes: 90 * 1024 * 1024,
  sessions: [{ id: 'rec_0123456789abcdef', harness: 'claude-code', title: 'Fix the parser', project: 'demo', lastActivity: '2026-12-12T10:04:00.000Z' }],
  ...over,
});
const now = Date.parse('2026-12-12T10:05:00.000Z');

describe('what `drishya ps` prints', () => {
  it('shows each instance with what it follows, within the width', () => {
    const rows = tableRows([instance(), instance({ id: 'd4e5f6', kind: 'embed', port: undefined, state: 'starting', sessions: [] })], { width: 90, now });
    expect(rows.every((r) => r.text.length <= 90)).toBe(true);
    const text = rows.map((r) => r.text).join('\n');
    expect(text).toContain('a1b2c3  serve 4000  5m      1%    90 MB');
    expect(text).toContain('01234567 claude-code Fix the parser');
    expect(text).toContain('demo 1 min ago');
    expect(text).toContain('d4e5f6  embed -     5m      starting');
    expect(rows.filter((r) => r.session)).toHaveLength(1);
    expect(psText([], { width: 90, now })).toBe(NOTHING);
  });

  it('lets no title or path drive the terminal', () => {
    expect(clean('a\x1b[2Jb\x1b]0;title\x07c\r\nd\u202ee')).toBe('abc d e');
    const text = psText([instance({ sessions: [{ id: 'rec_x', harness: 'codex', title: '\x1b[31mred\x07', lastActivity: '' }] })], { width: 80, now });
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
    expect(shortHome(join('/home/a', '.drishya'), join('/home/a'))).toMatch(/^~.\.drishya$/);
    expect(fit('/a/very/long/folder/name', 8, 'end')).toBe('…er/name');
    expect(fit('abc', 5)).toBe('abc  ');
  });

  it('finds what a person typed: an id, a port, a folder, a session', () => {
    const all = [instance(), instance({ id: 'd4e5f6', port: 4001, home: join(tmpdir(), 'two') })];
    expect(matchInstances(all, 'D4E5F6')).toEqual([all[1]]);
    expect(matchInstances(all, '4000')).toEqual([all[0]]);
    expect(matchInstances(all, join(tmpdir(), 'two'))).toEqual([all[1]]);
    expect(matchInstances(all, '4999')).toEqual([]);
    expect(matchSessions(all, '0123')).toHaveLength(2);
    expect(matchSessions(all, 'rec_0123456789abcdef')).toHaveLength(2);
    expect(matchSessions(all, '012')).toEqual([]);
  });
});

describe('the watch view', () => {
  const terminal = () => {
    const input = Object.assign(new EventEmitter(), { setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn() });
    let screen = '';
    const output = { columns: 90, rows: 20, write: (text: string) => { screen = text.startsWith('\x1b[H') ? text : screen + text; return true; } };
    return { input, output, screen: () => screen, type: (text: string) => input.emit('data', Buffer.from(text)) };
  };
  const actions = () => ({
    list: vi.fn(async () => [instance()]),
    stop: vi.fn(async (i: Instance) => `Stopped ${i.id}.`),
    unfollow: vi.fn(async (_i: Instance, id: string) => `Unfollowed ${id}.`),
  }) satisfies WatchActions;
  const open = (a: WatchActions) => {
    const t = terminal();
    return { t, running: watchInstances(a, { input: t.input as never, output: t.output, intervalMs: 60_000 }) };
  };

  it('reads arrow keys and control characters', () => {
    expect(keys('\x1b[A\x1b[Bq\x03')).toEqual(['up', 'down', 'q', 'interrupt']);
  });

  it('stops the selected session or instance, and all only after y', async () => {
    const a = actions();
    const { t, running } = open(a);
    await vi.waitFor(() => expect(t.screen()).toContain('a1b2c3'));
    expect(t.input.setRawMode).toHaveBeenCalledWith(true);

    t.type('\x1b[B'); t.type('s');
    await vi.waitFor(() => expect(t.screen()).toContain('Unfollowed rec_0123456789abcdef.'));
    expect(a.stop).not.toHaveBeenCalled();

    t.type('\x1b[A'); t.type('s');
    await vi.waitFor(() => expect(t.screen()).toContain('Stopped a1b2c3.'));

    a.stop.mockClear();
    t.type('S');
    expect(t.screen()).toContain('Stop all 1 Drishya? y / n');
    t.type('n');
    expect(t.screen()).toContain('Nothing was stopped.');
    expect(a.stop).not.toHaveBeenCalled();
    t.type('S'); t.type('y');
    await vi.waitFor(() => expect(a.stop).toHaveBeenCalledTimes(1));

    t.type('q');
    await running;
    expect(t.input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(t.screen()).toContain('\x1b[?1049l');
    expect(t.input.listenerCount('data')).toBe(0);
  });

  it('restores the terminal on Ctrl+C, also while asking', async () => {
    const { t, running } = open(actions());
    await vi.waitFor(() => expect(t.screen()).toContain('a1b2c3'));
    t.type('S'); t.type('\x03');
    await running;
    expect(t.input.setRawMode).toHaveBeenLastCalledWith(false);
  });
});

describe('drishya ps and stop, from the command line', () => {
  const env = (home: string) => ({ ...process.env, DRISHYA_HOME: home, DRISHYA_TOKEN: '' });
  const run = (home: string, ...args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: env(home), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.once('close', (code) => resolve({ code, out }));
  });
  const serve = async (home: string) => {
    const child = spawn(process.execPath, [cli, 'serve', '--no-open', '--port', '0'], { env: env(home), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    const exited = new Promise<number | null>((ok) => child.once('exit', ok));
    await vi.waitFor(() => expect(out).toContain('Data:'), { timeout: 30_000, interval: 50 });
    return { child, exited, port: Number(/127\.0\.0\.1:(\d+)/.exec(out)![1]), out: () => out };
  };

  it('lists the instances of every data folder, stops one by port, and stops the rest', async () => {
    const one = join(temp(), 'one'), two = join(temp(), 'two'), elsewhere = temp();
    expect((await run(elsewhere, 'ps')).out.trim()).toBe(NOTHING);
    const first = await serve(one), second = await serve(two);

    const table = await run(elsewhere, 'status');
    expect(table.code).toBe(0);
    expect(table.out).toContain(String(first.port));
    expect(table.out).toContain(String(second.port));
    expect(table.out).toContain('following no session');
    const all = JSON.parse((await run(elsewhere, 'ps', '--json')).out) as Instance[];
    expect(all.map((i) => [i.home, i.port, i.state])).toEqual([[one, first.port, 'running'], [two, second.port, 'running']]);
    // `top` and `ps --watch` without a terminal print the table once.
    expect((await run(elsewhere, 'top')).out).toContain(String(first.port));

    expect((await run(elsewhere, 'stop')).out).toContain('Running on other data folders: 2. See them with `drishya ps`.');
    const refused = await run(elsewhere, 'stop', '--all');
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('--yes');
    const byPort = await run(elsewhere, 'stop', String(first.port));
    expect(byPort.out).toContain(`port ${first.port}`);
    expect(await first.exited).toBe(0);
    expect(isPidAlive(second.child.pid!)).toBe(true);

    const rest = await run(elsewhere, 'stop', '--all', '--yes');
    expect(rest.code).toBe(0);
    expect(await second.exited).toBe(0);
    expect(readRegistry()).toEqual([]);
    expect((await run(elsewhere, 'stop', '--all', '--yes')).out.trim()).toBe(NOTHING);
  }, 120_000);

  it('a second serve on one folder reuses the first, says how to see and stop it, and stop ends it', async () => {
    const home = join(temp(), 'home');
    const first = await serve(home), second = await serve(home);
    expect(await second.exited).toBe(0);
    expect(second.out()).toContain('drishya ps');
    expect(second.out()).toContain('drishya stop');
    expect(JSON.parse((await run(temp(), 'ps', '--json')).out)).toHaveLength(1);
    expect((await run(home, 'stop')).code).toBe(0);
    expect(await first.exited).toBe(0);
    expect(readRegistry()).toEqual([]);
  }, 120_000);
});
