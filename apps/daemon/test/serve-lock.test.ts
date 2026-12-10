import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireServeLock,
  formatCliError,
  installShutdownSignals,
  isDatabaseLockedError,
  isPidAlive,
  readServeLock,
  serveLockPath,
} from '../src/serve-lock.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drishya-serve-lock-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('serve advisory lock and error formatting (#590)', () => {
  it('writes serve.pid across startup phases and releases only its own lock', () => {
    const dir = tempDir();
    const lock = acquireServeLock(dir, 11111, () => false);
    expect(readServeLock(dir, () => true)?.info).toMatchObject({
      pid: 11111,
      phase: 'starting',
    });

    lock.update({ port: 7878, phase: 'listening' });
    expect(readServeLock(dir, () => true)?.info).toMatchObject({
      pid: 11111,
      port: 7878,
      phase: 'listening',
    });

    lock.release();
    expect(existsSync(serveLockPath(dir))).toBe(false);
  });

  it('reclaims stale serve.pid from an exited process and preserves an active owner lock', () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      serveLockPath(dir),
      JSON.stringify({ pid: 999999, port: 7878, startedAt: '2026-01-01T00:00:00.000Z', phase: 'listening' }),
    );

    // Dead PID is overwritten and owned by the new process.
    const reclaimed = acquireServeLock(dir, 22222, () => false);
    expect(readServeLock(dir, () => true)?.info.pid).toBe(22222);
    reclaimed.release();
    expect(existsSync(serveLockPath(dir))).toBe(false);

    // Live other PID is preserved when a second process tries to acquire and later releases.
    writeFileSync(
      serveLockPath(dir),
      JSON.stringify({ pid: 33333, port: 7878, startedAt: '2026-01-01T00:00:00.000Z', phase: 'listening' }),
    );
    const nonOwner = acquireServeLock(dir, 44444, (pid) => pid === 33333);
    nonOwner.update({ port: 9999 });
    nonOwner.release();
    expect(readServeLock(dir, () => true)?.info).toMatchObject({ pid: 33333, port: 7878 });
  });

  it('formats real SQLITE_BUSY database locks with active PID info or stale lock cleanup', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'drishya.db');
    const holder = new DatabaseSync(dbPath);
    const contender = new DatabaseSync(dbPath);
    holder.exec('CREATE TABLE t (x INTEGER); BEGIN EXCLUSIVE;');
    contender.exec('PRAGMA busy_timeout = 20;');

    let busyError: unknown;
    try {
      contender.exec('INSERT INTO t VALUES (1);');
    } catch (error) {
      busyError = error;
    } finally {
      try { holder.exec('ROLLBACK;'); } catch { /* ignore */ }
      holder.close();
      contender.close();
    }

    expect(isDatabaseLockedError(busyError)).toBe(true);

    // Live serve.pid owner is named in the message.
    writeFileSync(
      serveLockPath(dir),
      JSON.stringify({ pid: 55555, port: 7878, startedAt: '2026-01-01T00:00:00.000Z', phase: 'listening' }),
    );
    expect(formatCliError(busyError, dir, (pid) => pid === 55555)).toContain('active daemon PID 55555 (port 7878)');

    // Stale serve.pid is pruned and reported cleanly.
    const staleMsg = formatCliError(busyError, dir, () => false);
    expect(staleMsg).toContain('removed stale serve.pid for exited PID 55555');
    expect(existsSync(serveLockPath(dir))).toBe(false);

    // Fallback with no serve.pid still explains how to recover.
    expect(formatCliError(busyError, dir, () => false)).toContain('Wait for it to finish');
  });

  it('recognizes current process as alive via isPidAlive', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(123, () => {
      const err = new Error('eperm') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    })).toBe(true);
  });

  it('handles Ctrl+C during startup and forces exit on second signal or SIGBREAK', async () => {
    const target = new EventEmitter();
    const exits: number[] = [];
    const errors: string[] = [];
    let released = 0;
    let shutdownCalls = 0;

    const ctrl = installShutdownSignals({
      target,
      platform: 'win32',
      graceMs: 500,
      onRelease: () => { released += 1; },
      exit: (code) => { exits.push(code); },
      writeErr: (msg) => { errors.push(msg); },
    });

    // Signal arrives before startup finishes and before setShutdown is wired.
    target.emit('SIGINT');
    expect(ctrl.isInterrupted()).toBe(true);
    expect(exits).toEqual([]);

    ctrl.setShutdown(async () => {
      shutdownCalls += 1;
    });
    await ctrl.triggerShutdown(130);
    expect(shutdownCalls).toBe(1);
    expect(released).toBeGreaterThanOrEqual(1);
    expect(exits).toEqual([130]);

    // Second controller: double SIGBREAK forces immediate exit even while shutdown is pending.
    const target2 = new EventEmitter();
    const exits2: number[] = [];
    let released2 = 0;
    const ctrl2 = installShutdownSignals({
      target: target2,
      platform: 'win32',
      graceMs: 5000,
      onRelease: () => { released2 += 1; },
      exit: (code) => { exits2.push(code); },
      writeErr: () => undefined,
    });
    ctrl2.setShutdown(() => new Promise(() => undefined));
    target2.emit('SIGBREAK');
    target2.emit('SIGBREAK');
    expect(released2).toBeGreaterThanOrEqual(1);
    expect(exits2).toEqual([130]);
    ctrl2.dispose();
  });
});
