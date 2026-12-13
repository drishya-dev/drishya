// #598: `drishya stop`. It asks the running instance to stop, and ends a process by PID only when that process is shown to
// be the one that wrote serve.pid. Every process ended here is one this file started, in scratch data folders.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { isPidAlive, serveLockPath } from '../src/serve-lock.ts';
import {
  describeStop, isPortFree, ownsRecord, parsePsFacts, parseWindowsFacts, processFacts, stopInstance, type ProcessFacts, type StopDeps,
} from '../src/stop.ts';
import { controlClaimPath, consumeControlClaim, createControlClaim } from '../src/claim.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'drishya-stop-')); dirs.push(dir); return dir; };
const record = (home: string, info: Record<string, unknown>) => {
  mkdirSync(home, { recursive: true });
  writeFileSync(serveLockPath(home), JSON.stringify({ pid: 4242, startedAt: new Date().toISOString(), phase: 'listening', ...info }));
};
/** A Node process of this test's own, standing in for whatever holds a PID. */
const idle = async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  children.push(child);
  await new Promise((ok) => child.once('spawn', ok));
  return child;
};
afterEach(() => { for (const child of children.splice(0)) child.kill('SIGKILL'); });
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

describe('does this process own the record', () => {
  const recorded = '2026-12-01T10:00:00.000Z';
  const at = (offsetMs: number, program = 'node'): ProcessFacts => ({ program, startedMs: Date.parse(recorded) + offsetMs });

  it('is the writer when a Node started shortly before the record', () => {
    expect(ownsRecord(recorded, at(-800))).toBe('owned');
    expect(ownsRecord(recorded, at(1_500))).toBe('owned'); // `ps` reports whole seconds
    expect(ownsRecord(recorded, at(-800, 'drishya'))).toBe('owned');
    expect(ownsRecord(recorded, at(-800, '/usr/local/bin/node /usr/lib/drishya/cli.ts serve'))).toBe('owned');
    expect(ownsRecord(recorded, at(-800, '/Applications/Some App/bin/node serve'), '/Applications/Some App/bin/node')).toBe('owned');
  });

  it('is a recycled PID when the process started after the record, or runs another program', () => {
    expect(ownsRecord(recorded, at(60_000))).toBe('recycled');
    expect(ownsRecord(recorded, at(-800, 'svchost'))).toBe('recycled');
    expect(ownsRecord(recorded, { program: 'explorer' })).toBe('recycled');
    expect(ownsRecord(recorded, at(-800, '/usr/bin/vim notes.txt'))).toBe('recycled');
  });

  it('is unknown, so never ended, when it cannot be shown', () => {
    expect(ownsRecord(recorded, undefined)).toBe('unknown');
    expect(ownsRecord(recorded, { program: 'node' })).toBe('unknown');
    expect(ownsRecord(recorded, { startedMs: Date.parse(recorded) })).toBe('unknown');
    expect(ownsRecord('', at(-800))).toBe('unknown');
    expect(ownsRecord(recorded, at(-60 * 60_000))).toBe('unknown');
  });

  it('reads what Windows and `ps` report', () => {
    expect(parseWindowsFacts('node\r\n2026-12-01T09:59:59.5000000Z\r\n')).toEqual({ program: 'node', startedMs: Date.parse('2026-12-01T09:59:59.500Z') });
    expect(parseWindowsFacts('svchost\r\n')).toEqual({ program: 'svchost' });
    expect(parseWindowsFacts('')).toBeUndefined();
    expect(parsePsFacts('      01:05 node cli.ts serve\n', 100_000)).toEqual({ program: 'node cli.ts serve', startedMs: 35_000 });
    expect(parsePsFacts(' 2-03:00:01 node\n', 200_000_000)?.startedMs).toBe(200_000_000 - (2 * 86_400 + 3 * 3_600 + 1) * 1000);
    expect(parsePsFacts('', 0)).toBeUndefined();
  });

  it('recognises this very process from the operating system', async () => {
    const facts = await processFacts(process.pid);
    const recordedAt = new Date(Date.now() - process.uptime() * 1000 + 500).toISOString();
    expect(ownsRecord(recordedAt, facts)).toBe('owned');
    expect(ownsRecord(new Date(Date.now() - 24 * 3_600_000).toISOString(), facts)).toBe('recycled');
  }, 20_000);
});

describe('the one-use claim', () => {
  it('works once, under its own folder and port, and not after it expires', async () => {
    const home = temp();
    const claim = await createControlClaim(home, 4000);
    expect(await consumeControlClaim(temp(), 4000, claim.nonce)).toBe(false);
    expect(await consumeControlClaim(home, 4001, claim.nonce)).toBe(false); // sent to the wrong listener, it is good for nothing else
    expect(await consumeControlClaim(home, 4000, claim.nonce)).toBe(true);
    expect(await consumeControlClaim(home, 4000, claim.nonce)).toBe(false);

    const old = await createControlClaim(home, 4000);
    const past = new Date(Date.now() - 60_000);
    utimesSync(controlClaimPath(home, 4000, old.nonce), past, past);
    expect(await consumeControlClaim(home, 4000, old.nonce)).toBe(false);
  });

  it('refuses anything that is not a claim secret', async () => {
    const home = temp();
    writeFileSync(join(home, 'target'), '');
    for (const nonce of [undefined, 7, '', '../target', 'a'.repeat(63), 'A'.repeat(64), 'a'.repeat(64)]) expect(await consumeControlClaim(home, 4000, nonce)).toBe(false);
    expect(existsSync(join(home, 'target'))).toBe(true);
  });
});

describe('stopInstance', () => {
  const quick = (over: Partial<StopDeps> = {}) => {
    const kill = vi.fn();
    return { kill, deps: { alive: () => true, facts: async () => undefined, ask: async () => false, kill, portFree: async () => true, startMs: 0, exitMs: 100, killMs: 100, ...over } satisfies Partial<StopDeps> };
  };

  it('says nothing is running when there is no record', async () => {
    const home = temp();
    const result = await stopInstance(home);
    expect(result).toEqual({ status: 'none', home });
    expect(describeStop(result)).toBe(`No Drishya is running for ${home}.`);
  });

  it('removes the record of a process that has exited, without ending anything', async () => {
    const home = temp();
    record(home, { port: 4000 });
    const { kill, deps } = quick({ alive: () => false });
    const result = await stopInstance(home, deps);
    expect(result).toMatchObject({ status: 'stale', reason: 'exited', pid: 4242 });
    expect(describeStop(result)).toContain('PID 4242 has already exited');
    expect(existsSync(serveLockPath(home))).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it('removes a record it cannot read', async () => {
    const home = temp();
    writeFileSync(serveLockPath(home), '{not json');
    expect(await stopInstance(home)).toEqual({ status: 'stale', home, reason: 'unreadable' });
    expect(existsSync(serveLockPath(home))).toBe(false);
  });

  it('leaves a recycled PID alone and removes its record', async () => {
    const home = temp(), other = await idle();
    // The record is from before this process existed, as after a crash and a reboot.
    record(home, { pid: other.pid, port: 1, startedAt: new Date(Date.now() - 3_600_000).toISOString() });
    const result = await stopInstance(home, { startMs: 0 });
    expect(result).toMatchObject({ status: 'stale', reason: 'recycled', pid: other.pid });
    expect(describeStop(result)).toContain('belongs to another program, which was not touched');
    expect(existsSync(serveLockPath(home))).toBe(false);
    expect(isPidAlive(other.pid!)).toBe(true);
    expect(other.exitCode).toBeNull();
  }, 30_000);

  it('ends a hung instance that is shown to own the record, only after asking', async () => {
    const home = temp(), hung = await idle();
    record(home, { pid: hung.pid, port: 1, kind: 'embed-worker' });
    const exited = new Promise((ok) => hung.once('exit', ok));
    const ask = vi.fn(async () => false);
    const result = await stopInstance(home, { ask, startMs: 0 });
    await exited;
    expect(ask).toHaveBeenCalledWith(home, 1);
    expect(result).toMatchObject({ status: 'stopped', method: 'kill', kind: 'embed', pid: hung.pid, port: 1, portFree: true });
    expect(describeStop(result)).toContain(`Stopped Drishya (embed, PID ${hung.pid}, port 1).`);
    expect(existsSync(serveLockPath(home))).toBe(false);
  }, 30_000);

  it('ends nothing when the owner cannot be shown, and keeps the record', async () => {
    const home = temp();
    record(home, { port: 4000 });
    const { kill, deps } = quick();
    const result = await stopInstance(home, deps);
    expect(result).toMatchObject({ status: 'failed', reason: 'unverified' });
    expect(describeStop(result)).toContain('was not ended');
    expect(existsSync(serveLockPath(home))).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });

  it('reports a process the system will not end', async () => {
    const home = temp();
    record(home, { port: 4000 });
    const { deps } = quick({ facts: async () => ({ program: 'node', startedMs: Date.now() - 500 }), kill: () => { throw new Error('EPERM'); } });
    expect(await stopInstance(home, deps)).toMatchObject({ status: 'failed', reason: 'kill-refused' });
    expect(existsSync(serveLockPath(home))).toBe(true);
  });
});

describe('drishya stop', () => {
  const env = (home: string) => ({ ...process.env, DRISHYA_HOME: home, DRISHYA_TOKEN: '' });
  const run = (home: string, ...args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: env(home), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.once('close', (code) => resolve({ code, out }));
  });

  it('stops a running serve, frees its port, and is calm when nothing runs', async () => {
    const home = join(temp(), 'home');
    const server = spawn(process.execPath, [cli, 'serve', '--no-open', '--port', '0'], { env: env(home), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(server);
    let out = '';
    server.stdout.on('data', (c) => (out += c));
    server.stderr.on('data', (c) => (out += c));
    const exited = new Promise<number | null>((ok) => server.once('exit', ok));
    await vi.waitFor(() => expect(out).toContain('Data:'), { timeout: 30_000, interval: 50 });
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(out)![1]);
    expect(await isPortFree(port)).toBe(false);

    const stopped = await run(home, 'stop', '--json');
    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.out)).toEqual([{ status: 'stopped', home, pid: server.pid, port, kind: 'serve', method: 'request', portFree: true }]);
    expect(await exited).toBe(0);
    expect(existsSync(serveLockPath(home))).toBe(false);
    expect(await isPortFree(port)).toBe(true);

    const again = await run(home, 'stop');
    expect(again.code).toBe(0);
    expect(again.out.trim()).toBe(`No Drishya is running for ${home}.`);
  }, 60_000);

  it('does not stop another instance that took the port of a dead record', async () => {
    let requests = 0;
    const other = createServer((_req, res) => { requests++; res.writeHead(401).end(); });
    await new Promise<void>((ok) => other.listen(0, '127.0.0.1', ok));
    const home = temp();
    record(home, { pid: 2 ** 22 + 11, port: (other.address() as { port: number }).port });
    expect(await stopInstance(home)).toMatchObject({ status: 'stale', reason: 'exited' });
    expect(requests).toBe(0);
    expect(other.listening).toBe(true);
    await new Promise((ok) => other.close(ok));
  });
});
