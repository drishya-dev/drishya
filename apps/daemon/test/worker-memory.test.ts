// #632: a worker that reaches its heap limit. The limit fits the computer and grows after it has been reached, the request
// in flight fails with a message a person can act on (HTTP 503, only that request), the exit is logged, the next request
// is served by a worker with more room, and many large sessions read at once do not end a worker.
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../src/app.ts';
import { installDiagnostics, logDir, type Diagnostics } from '../src/diagnostics.ts';
import { errorBody } from '../src/server.ts';
import { HEAP, HeapBudget, OUT_OF_MEMORY, outOfMemoryError, stopMb, v8LimitMb, type HeapPolicy } from '../src/worker-limits.ts';
import { WorkerSlot } from '../src/worker-slot.ts';

let dir: string;
let diagnostics: Diagnostics;
const log = () => readFileSync(join(logDir(join(dir, 'data')), 'drishya.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-heap-'));
  diagnostics = installDiagnostics(join(dir, 'data'), { target: new EventEmitter() as unknown as NodeJS.Process, exit: () => undefined });
});
afterAll(() => { diagnostics.stop(); rmSync(dir, { recursive: true, force: true }); });

describe('the heap limit of a worker', () => {
  const policy: HeapPolicy = { env: 'TEST_HEAP_MB', baseMb: 256, share: 0.2, ceilingMb: 2048 };

  it('fits the computer: a share of its memory, between the base and the most it may have', () => {
    expect(new HeapBudget(policy, {}, 1_000).limitMb).toBe(256); // small computer: the base (an upper bound of 400 MB allows it)
    expect(new HeapBudget(policy, {}, 4_000).limitMb).toBe(800);
    expect(new HeapBudget(policy, {}, 64_000).limitMb).toBe(2048); // never above the ceiling
    expect(new HeapBudget(policy, {}, 400).limitMb).toBe(160); // a tiny one: no more than 40% of it
  });

  it('is replaced by an environment value, and grows by half again after a worker has reached it, up to the most', () => {
    const budget = new HeapBudget(policy, { TEST_HEAP_MB: '100' }, 8_000);
    expect(budget.limitMb).toBe(100);
    expect(budget.grow()).toBe(true);
    expect(budget.limitMb).toBe(150);
    const small = new HeapBudget(policy, { TEST_HEAP_MB: '1500' }, 4_000); // the most here is 40% of 4,000 = 1,600
    expect(small.grow()).toBe(true);
    expect(small.limitMb).toBe(1600);
    expect(small.canGrow).toBe(false);
    expect(small.grow()).toBe(false);
    expect(small.limitMb).toBe(1600);
  });

  it('is larger than the 384 MB the history worker had when it ran out on real sessions of about 1 GB', () => {
    expect(new HeapBudget(HEAP.history, {}, 8_000).limitMb).toBeGreaterThanOrEqual(768);
  });

  it('turns a worker that ran out into a message that says what happens next', () => {
    const cause = Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: OUT_OF_MEMORY });
    const grew = errorBody(outOfMemoryError('history', 768, 1152, cause));
    expect(grew.status).toBe(503);
    expect(grew.body).toMatchObject({ workerFailed: true, error: expect.stringMatching(/history worker ran out of memory at 768 MB.*1152 MB; try again/) });
    expect(errorBody(outOfMemoryError('history', 3072, undefined, cause)).body.error).toMatch(/most Drishya gives it/);
  });
});

describe('a worker that reaches its heap limit', () => {
  // Left to V8's own limit, both ways of filling the heap could end this whole process (seen on macOS and Linux in CI, and
  // 11 times of 12 on Windows with large JSON.parse steps). If the test runner dies here, that is back.
  it.each(['hold', 'parse'])('fails what was asked of it, is logged, and the next request is served by a worker with more room (%s)', async (method) => {
    const limits: HeapPolicy = { env: 'TEST_HEAP_MB', baseMb: 48, share: 0, ceilingMb: 512 };
    const slot = new WorkerSlot({ name: `memory-${method}`, entry: 'unused', entryUrl: new URL('./memory-worker.fixture.ts', import.meta.url), heap: limits }, new HeapBudget(limits, {}, 100_000));
    try {
      expect(await slot.request('ping', {})).toBe('pong');
      expect(slot.heapLimitMb).toBe(48);
      const failure = await slot.request(method, { mb: 4000 }).then(() => undefined, (error: Error & { code?: string }) => error);
      expect(failure?.code).toBe(OUT_OF_MEMORY);
      expect(failure?.message).toMatch(new RegExp(`memory-${method} worker ran out of memory at 48 MB.*72 MB; try again`));
      expect(slot.heapLimitMb).toBe(72);
      expect(await slot.request('ping', {})).toBe('pong'); // restarted with 72 MB; the process never stopped
      const exit = log().find((entry) => entry.kind === 'worker-exit' && entry.worker === `memory-${method}`);
      expect(exit).toMatchObject({ outOfMemory: true, heapLimitMb: 48, nextHeapLimitMb: 72, code: OUT_OF_MEMORY });
    } finally { await slot.close(); }
  }, 30_000);
});

describe('a busy worker within its heap limit', () => {
  // The two used to be the same number, so a worker using all of its limit was sometimes stopped for garbage V8 was about to collect.
  it.each([48, 256, 768, 3072])('has room for its garbage below the point where it is stopped, and for one large step above it (%i MB)', (limitMb) => {
    const garbagePeak = (limitMb + v8LimitMb(limitMb)) / 2; // V8 starts to collect halfway from what is in use to its limit
    expect(stopMb(limitMb) - garbagePeak).toBeGreaterThanOrEqual(256); // it goes on allocating while V8 collects
    expect(v8LimitMb(limitMb) - stopMb(limitMb)).toBeGreaterThanOrEqual(256);
  });

  it('is not stopped for the garbage it makes', async () => {
    const limits: HeapPolicy = { env: 'TEST_HEAP_MB', baseMb: 256, share: 0, ceilingMb: 512 };
    const slot = new WorkerSlot({ name: 'memory-churn', entry: 'unused', entryUrl: new URL('./memory-worker.fixture.ts', import.meta.url), heap: limits }, new HeapBudget(limits, {}, 100_000));
    try {
      expect(await slot.request('churn', { mb: 240 })).toBeGreaterThan(0);
      expect(slot.heapLimitMb).toBe(256);
    } finally { await slot.close(); }
  }, 30_000);
});

describe('many large sessions at once', () => {
  it('are all imported and opened without a worker ending, and a history worker that does run out is replaced with a larger one', async () => {
    process.env.DRISHYA_HISTORY_HEAP_MB = '768'; // a known start, whatever this computer's memory
    const app = new App(join(dir, 'many'), { ingestWorkers: 2 });
    delete process.env.DRISHYA_HISTORY_HEAP_MB;
    const ws = join(dir, 'repo');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(dir, 'journals'), { recursive: true });
    const bulk = 'x'.repeat(4096);
    const sessions = Array.from({ length: 10 }, (_, n) => {
      const path = join(dir, 'journals', `big-${n}.jsonl`);
      const lines: string[] = [];
      for (let i = 0; i < 400; i++) {
        const base = { sessionId: `big-${n}`, cwd: ws, version: '2.1.0', timestamp: '2026-12-10T10:00:00Z' };
        lines.push(JSON.stringify({ ...base, uuid: `u-${n}-${i}`, type: 'user', message: { role: 'user', content: `prompt ${i} ${bulk}` } }));
        lines.push(JSON.stringify({ ...base, uuid: `a-${n}-${i}`, type: 'assistant', message: { content: [{ type: 'text', text: `answer ${i} ${bulk}` }] } }));
      }
      writeFileSync(path, lines.join('\n') + '\n');
      return path;
    });
    try {
      const before = log().filter((entry) => entry.kind === 'worker-exit').length;
      const imported = await Promise.all(sessions.map((path) => app.ingest.importSource('claude-code', path)));
      expect(imported.every((result) => result.added >= 800)).toBe(true);
      const pages = await Promise.all(imported.map((result) => app.history.page(result.recordingId, { count: 10 })));
      expect(pages.every((page) => page.projection.passages.length > 0)).toBe(true);
      expect(log().filter((entry) => entry.kind === 'worker-exit').length).toBe(before);

      // The history worker runs out while one of those sessions is being read: that read fails with the 503 message and
      // the next one is served by a replacement with a larger limit.
      const history = app.history as unknown as { worker: EventEmitter & { terminate(): Promise<number> }; heap: HeapBudget };
      const limit = history.heap.limitMb;
      const inFlight = app.history.page(imported[0]!.recordingId, { count: 5 }).then(() => undefined, (error: Error) => error);
      await new Promise((resolve) => setImmediate(resolve)); // the request is in flight
      history.worker.emit('error', Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: OUT_OF_MEMORY }));
      const failed = await inFlight;
      expect(errorBody(failed)).toMatchObject({ status: 503, body: { workerFailed: true } });
      expect(history.heap.limitMb).toBeGreaterThan(limit);
      const again = await app.history.page(imported[1]!.recordingId, { count: 5 });
      expect(again.projection.passages.length).toBeGreaterThan(0);
      expect(log().some((entry) => entry.kind === 'worker-exit' && entry.worker === 'history' && entry.outOfMemory === true && entry.heapLimitMb === limit)).toBe(true);
    } finally { await app.close(); }
  }, 120_000);
});
