import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { replaceFile } from '../src/replace-file.ts';
import { acquireServeLock, readServeLock, serveLockPath } from '../src/serve-lock.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drishya-replace-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
const refused = (code: string) => Object.assign(new Error(code), { code });

it('tries again while a reader holds the file on Windows, and only then', () => {
  const temp = join(dir, 'a.tmp'), target = join(dir, 'a');
  writeFileSync(temp, 'new'); writeFileSync(target, 'old');
  let calls = 0;
  const heldTwice = (code: string): typeof renameSync => (from, to) => { if (++calls <= 2) throw refused(code); renameSync(from, to); };
  expect(() => replaceFile(temp, target, heldTwice('EPERM'), 'linux')).toThrow('EPERM');
  expect(calls).toBe(1);
  calls = 0;
  expect(() => replaceFile(temp, target, heldTwice('ENOENT'), 'win32')).toThrow('ENOENT');
  expect(calls).toBe(1);
  calls = 0;
  replaceFile(temp, target, heldTwice('EPERM'), 'win32');
  expect(calls).toBe(3);
  expect(readFileSync(target, 'utf8')).toBe('new');
});

it('gives up after about a second when the file stays held', () => {
  const began = performance.now();
  expect(() => replaceFile('a', 'b', () => { throw refused('EBUSY'); }, 'win32')).toThrow('EBUSY');
  expect(performance.now() - began).toBeGreaterThanOrEqual(1_000);
});

// A launcher reads serve.pid every 75 ms while it waits for the new Drishya to be ready. On Windows a read at the wrong moment
// used to lose the "listening" record for good: the launcher then waited 30 s and reported "no instance started".
// These readers pause for 5 ms, 15 times as often as a launcher reads. Without any pause one can hold the file for a whole second on a slow computer.
it('never loses an update while another process keeps reading the record', async () => {
  const lock = acquireServeLock(dir), path = serveLockPath(dir);
  const readers = Array.from({ length: 4 }, () => spawn(process.execPath, ['-e', `const fs=require('fs');fs.readFileSync(process.argv[1]);const t=()=>{try{fs.readFileSync(process.argv[1])}catch{}setTimeout(t,5)};t();process.stdout.write('reading')`, path], { stdio: ['ignore', 'pipe', 'ignore'] }));
  try {
    await Promise.all(readers.map(reader => new Promise(resolve => reader.stdout.once('data', resolve))));
    const lost: number[] = [];
    for (let port = 1; port <= 300; port++) {
      lock.update({ port, phase: 'listening' });
      if (readServeLock(dir)?.info.port !== port) lost.push(port);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(lost).toEqual([]);
  } finally {
    await Promise.all(readers.map(reader => new Promise(resolve => { reader.once('exit', resolve); reader.kill(); })));
    lock.release();
  }
}, 60_000);
