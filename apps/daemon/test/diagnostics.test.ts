// #603: the local diagnostics log, the handlers that keep the daemon serving, and the busy-lock retry.
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { beginTask, reportDiagnostic, tasksDuring } from '@drishya/contracts';
import { isBusyError, retryBusy } from '@drishya/store';
import { DiagnosticsLog, installDiagnostics, logDir } from '../src/diagnostics.ts';
import { restartDelay } from '../src/history.ts';
import { routeLabel } from '../src/server.ts';
import type { IncomingMessage } from 'node:http';
import { SECRET_CUTS, cutAt } from '../../../packages/privacy/test/cut-secrets.ts';

const GITHUB_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
let home: string;
const entries = (dir = home) => readFileSync(join(logDir(dir), 'drishya.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'drishya-diag-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe('the diagnostics log', () => {
  it('redacts every entry before it reaches the disk', () => {
    const log = new DiagnosticsLog(home);
    log.report('uncaught-exception', { message: `failed with ${GITHUB_TOKEN}`, stack: `Error: ${GITHUB_TOKEN}\n    at x`, nested: { apiKey: 'plain-value-123' } });
    const text = readFileSync(log.file, 'utf8');
    expect(text).not.toContain(GITHUB_TOKEN);
    expect(text).not.toContain('plain-value-123');
    expect(text).toContain('[REDACTED:github-token]');
    expect(entries()[0]).toMatchObject({ kind: 'uncaught-exception', pid: process.pid });
  });

  it.each(SECRET_CUTS)('hides a secret before it cuts a long message, stack or other field: $name', ({ secret, keep, head }) => {
    const log = new DiagnosticsLog(home);
    log.report('uncaught-exception', { message: cutAt(secret, keep, 2000), stack: cutAt(secret, keep, 6000), nested: { detail: [cutAt(secret, keep, 1000)] } });
    const text = readFileSync(log.file, 'utf8');
    expect(text).not.toContain(head);
    expect(text.match(/… \(\d+ more characters\)/g)).toHaveLength(3);
  });

  it('stays bounded: rotated files, none larger than the limit', () => {
    const log = new DiagnosticsLog(home, { maxBytes: 2048, files: 2, perMinute: 10_000 });
    for (let i = 0; i < 400; i++) log.report('task-failed', { task: `read ${i}`, message: 'x'.repeat(200) });
    const files = readdirSync(logDir(home)).filter((name) => name.endsWith('.log'));
    expect(files.sort()).toEqual(['drishya.1.log', 'drishya.2.log', 'drishya.log']);
    for (const name of files) expect(statSync(join(logDir(home), name)).size).toBeLessThanOrEqual(2048);
  });

  it('cuts very long messages and stacks so one entry stays small', () => {
    const log = new DiagnosticsLog(home);
    log.report('uncaught-exception', { message: 'm'.repeat(50_000), stack: 's'.repeat(50_000) });
    expect(statSync(log.file).size).toBeLessThan(10_000);
  });

  it('writes at most a set number of one kind per minute, then says how many it left out', () => {
    let now = 0;
    const log = new DiagnosticsLog(home, { perMinute: 3, now: () => now });
    for (let i = 0; i < 10; i++) log.report('event-loop-stall', { ms: 600 });
    now = 61_000;
    log.report('event-loop-stall', { ms: 700 });
    const stalls = entries();
    expect(stalls).toHaveLength(4);
    expect(stalls[3]).toMatchObject({ ms: 700, suppressed: 7 });
  });
});

describe('the handlers that keep the daemon serving', () => {
  it('log uncaught exceptions and unhandled rejections with what was running, and do not exit', () => {
    const target = new EventEmitter() as unknown as NodeJS.Process;
    const exits: number[] = [];
    const diagnostics = installDiagnostics(home, { target, exit: (code) => exits.push(code) });
    try {
      const done = beginTask('read rec_0000000000000001');
      (target as unknown as EventEmitter).emit('uncaughtException', new Error(`parser exploded ${GITHUB_TOKEN}`), 'uncaughtException');
      (target as unknown as EventEmitter).emit('unhandledRejection', new Error('background read rejected'), Promise.resolve());
      done();
    } finally { diagnostics.stop(); }
    const log = entries();
    expect(log.map((entry) => entry.kind)).toEqual(['started', 'uncaught-exception', 'unhandled-rejection', 'stopped']);
    expect(log[1]).toMatchObject({ message: 'parser exploded [REDACTED:github-token]', tasks: ['read rec_0000000000000001'] });
    expect(String(log[2]!.stack)).toContain('background read rejected');
    expect(exits).toEqual([]);
  });

  it('end a process that keeps throwing: past the budget it is no longer trustworthy', () => {
    const target = new EventEmitter() as unknown as NodeJS.Process;
    const exits: number[] = [];
    const diagnostics = installDiagnostics(home, { target, exit: (code) => exits.push(code), exceptionBudget: 3 });
    try { for (let i = 0; i < 3; i++) (target as unknown as EventEmitter).emit('uncaughtException', new Error(`boom ${i}`)); } finally { diagnostics.stop(); }
    expect(exits).toEqual([70]);
    expect(entries().some((entry) => entry.kind === 'exiting')).toBe(true);
  });

  it('reports a run that ended without a clean stop (a crash or a kill) at the next start', () => {
    const target = new EventEmitter() as unknown as NodeJS.Process;
    installDiagnostics(home, { target }).stop();
    // A run marker left by a process that no longer exists, as a crash or out-of-memory death leaves it.
    writeFileSync(join(logDir(home), 'run-999999.json'), JSON.stringify({ startedAt: '2026-12-10T00:00:00.000Z', lastSeenAt: '2026-12-10T01:00:00.000Z', rss: 123 }));
    installDiagnostics(home, { target }).stop();
    const previous = entries().find((entry) => entry.kind === 'previous-exit');
    expect(previous).toMatchObject({ clean: false, pid: 999999, lastSeenAt: '2026-12-10T01:00:00.000Z' });
    expect(existsSync(join(logDir(home), 'run-999999.json'))).toBe(false);
    expect(readdirSync(logDir(home)).filter((name) => name.startsWith('run-'))).toEqual([]);
  });

  it('keep a real process alive through a rejected background promise and a thrown timer callback', () => {
    const script = join(home, 'survive.mjs');
    writeFileSync(script, `
      const { installDiagnostics } = await import(${JSON.stringify(new URL('../src/diagnostics.ts', import.meta.url).href)});
      const diagnostics = installDiagnostics(process.argv[2]);
      Promise.reject(new Error('fire and forget'));
      setTimeout(() => { throw new Error('timer threw'); }, 5);
      setTimeout(() => { diagnostics.stop(); process.stdout.write('alive'); }, 100);
    `);
    const run = spawnSync(process.execPath, [script, home], { encoding: 'utf8', timeout: 20_000 });
    expect(run.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|SyntaxError/);
    expect(run.stdout).toBe('alive');
    expect(run.status).toBe(0);
    const kinds = entries().map((entry) => entry.kind);
    expect(kinds).toContain('unhandled-rejection');
    expect(kinds).toContain('uncaught-exception');
  });

  it('names the tasks that overlapped a stall', () => {
    const before = performance.now();
    const done = beginTask('graph build');
    done();
    expect(tasksDuring(before - 1, performance.now() + 1)).toContain('graph build');
  });

  it('is silent when no log is installed', () => {
    expect(() => reportDiagnostic('task-failed', { message: 'nobody listens' })).not.toThrow();
  });
});

describe('lock waits off the request thread', () => {
  const busy = () => Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });

  it('recognises busy and locked errors, including extended codes', () => {
    expect(isBusyError(busy())).toBe(true);
    expect(isBusyError(Object.assign(new Error('x'), { errcode: 517 }))).toBe(true);
    expect(isBusyError(Object.assign(new Error('x'), { errcode: 6 }))).toBe(true);
    expect(isBusyError(new Error('no such table'))).toBe(false);
  });

  it('retries with back-off between event-loop turns and logs the wait', async () => {
    const target = new EventEmitter() as unknown as NodeJS.Process;
    const diagnostics = installDiagnostics(home, { target });
    const waits: number[] = [];
    let calls = 0;
    try {
      const value = await retryBusy('test write', () => { if (++calls < 4) throw busy(); return 'written'; }, { sleep: async (ms) => { waits.push(ms); } });
      expect(value).toBe('written');
    } finally { diagnostics.stop(); }
    expect(waits).toEqual([25, 50, 100]);
    expect(entries().find((entry) => entry.kind === 'sqlite-busy')).toMatchObject({ operation: 'test write', attempts: 4, outcome: 'succeeded' });
  });

  it('throws other errors at once and gives up when the budget is spent', async () => {
    await expect(retryBusy('x', () => { throw new Error('constraint failed'); })).rejects.toThrow('constraint failed');
    let calls = 0;
    await expect(retryBusy('x', () => { calls++; throw busy(); }, { budgetMs: 100, sleep: async () => {} })).rejects.toThrow('database is locked');
    expect(calls).toBeGreaterThan(1);
  });
});

describe('worker restarts and request labels', () => {
  it('waits longer after each failure in a row, up to 30 s', () => {
    expect([0, 1, 2, 3, 10, 20].map(restartDelay)).toEqual([0, 250, 500, 1000, 30_000, 30_000]);
  });

  it('labels a request by its route, never by its ids, paths or query', () => {
    const label = (method: string, url: string) => routeLabel({ method, url } as IncomingMessage);
    expect(label('POST', '/v1/recordings/rec_0123456789abcdef/history?x=C:/secret')).toBe('POST /v1/recordings/:id/history');
    expect(label('GET', '/v1/recordings')).toBe('GET /v1/recordings');
    expect(label('GET', '/assets/index-AbC123.js')).toBe('GET /assets/:id');
  });
});
