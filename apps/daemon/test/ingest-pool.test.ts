// #603: the ingest worker pool reads Claude Code and Codex sources off the daemon's thread. What it stores must be exactly
// what the daemon's own read stores (same observations, same redaction before persisting), its appends must be visible to
// the daemon's reads at once (blob scopes, privacy versions), and its failures must stay with the one session they hit.
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Observation } from '@drishya/contracts';
import { App } from '../src/app.ts';
import { installDiagnostics, logDir, type Diagnostics } from '../src/diagnostics.ts';
import { poolSize } from '../src/ingest-pool.ts';

let dir: string;
let pooled: App;
let local: App;
let diagnostics: Diagnostics;

// Synthetic: a token shaped like a GitHub personal access token, which capture must never store.
const SECRET = `ghp_${'a1B2c3D4e5'.repeat(3)}abcdef`;
const BIG = Array.from({ length: 1200 }, (_, i) => `line ${i} of a long tool result`).join('\n');

const rec = (session: string, uuid: string, extra: Record<string, unknown>) =>
  JSON.stringify({ uuid, sessionId: session, cwd: join(dir, 'repo'), version: '2.1.0', timestamp: `2026-12-10T10:00:${String(uuid.length).padStart(2, '0')}Z`, ...extra });

/** A session whose tool call lands in one read and its result in the next: the parser's state must carry across. */
function firstHalf(session: string) {
  return [
    rec(session, `${session}-1`, { type: 'user', message: { role: 'user', content: `deploy with ${SECRET}` } }),
    rec(session, `${session}-2`, { type: 'assistant', message: { content: [{ type: 'tool_use', id: `${session}-tool`, name: 'Bash', input: { command: 'cat big.log' } }] } }),
  ].join('\n') + '\n';
}
function secondHalf(session: string) {
  return [
    rec(session, `${session}-3`, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${session}-tool`, content: BIG }] } }),
    rec(session, `${session}-4`, { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } }),
  ].join('\n') + '\n';
}

const comparable = (observations: Observation[]) => observations.map((o) => JSON.stringify(o, (key, value) => (key === 'observedAt' ? undefined : value)));
const log = () => readFileSync(join(logDir(join(dir, 'pooled')), 'drishya.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-pool-'));
  mkdirSync(join(dir, 'repo'));
  mkdirSync(join(dir, 'journals'));
  diagnostics = installDiagnostics(join(dir, 'pooled'), { target: new EventEmitter() as unknown as NodeJS.Process, exit: () => undefined });
  pooled = new App(join(dir, 'pooled'), { ingestWorkers: 2 });
  local = new App(join(dir, 'local'), { ingestWorkers: 0 });
});

afterAll(async () => {
  await pooled.close();
  await local.close();
  diagnostics.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('the ingest worker pool', () => {
  it('stores exactly what the daemon thread stores, redacted, across reads that split a call from its result', async () => {
    expect(pooled.ingestPool).toBeDefined();
    expect(local.ingestPool).toBeUndefined();
    const path = join(dir, 'journals', 'same.jsonl');
    writeFileSync(path, firstHalf('same'));
    const a = await pooled.ingest.importSource('claude-code', path);
    const b = await local.ingest.importSource('claude-code', path);
    expect(a.recordingId).toBe(b.recordingId);
    appendFileSync(path, secondHalf('same'));
    await pooled.ingest.sync(a.recordingId);
    await local.ingest.sync(b.recordingId);

    const fromWorker = pooled.store.observations(a.recordingId);
    const fromThread = local.store.observations(b.recordingId);
    expect(fromWorker.length).toBeGreaterThan(3);
    expect(comparable(fromWorker)).toEqual(comparable(fromThread));
    // Redaction happened before anything was persisted, in the worker as on the thread.
    expect(JSON.stringify(fromWorker)).not.toContain(SECRET);
    // The call and its result were joined although they arrived in different reads.
    const result = fromWorker.find((o) => o.kind === 'tool.result');
    expect(result?.operationId).toBe(fromWorker.find((o) => o.kind === 'tool.call')?.operationId);
  });

  it("makes the worker's appends visible to this thread's caches at once (blobs, privacy versions, counts)", async () => {
    const path = join(dir, 'journals', 'blobs.jsonl');
    writeFileSync(path, firstHalf('blobs'));
    const { recordingId } = await pooled.ingest.importSource('claude-code', path);
    // Prime this thread's caches before the worker's next append changes what they should hold.
    const before = JSON.stringify(pooled.store.observations(recordingId)).match(/"\$blob":"([0-9a-f]{64})"/g) ?? [];
    expect(before).toHaveLength(0);
    pooled.store.policyVersions(recordingId);
    appendFileSync(path, secondHalf('blobs'));
    await pooled.ingest.sync(recordingId);
    const sha = /"\$blob":"([0-9a-f]{64})"/.exec(JSON.stringify(pooled.store.observations(recordingId)))?.[1];
    expect(sha).toBeDefined();
    expect(pooled.store.recordingReferencesBlob(recordingId, sha!)).toBe(true);
    expect(pooled.store.policyVersions(recordingId).length).toBeGreaterThan(0);
    expect(pooled.store.getRecording(recordingId)!.observationCount).toBe(pooled.store.observations(recordingId).length);
  });

  it('a failing read fails only its own session, which recovers with Retry', async () => {
    const broken = join(dir, 'journals', 'broken.jsonl');
    const healthy = join(dir, 'journals', 'healthy.jsonl');
    writeFileSync(broken, firstHalf('broken'));
    writeFileSync(healthy, firstHalf('healthy'));
    const first = await pooled.ingest.importSource('claude-code', broken);
    appendFileSync(broken, secondHalf('broken'));
    await pooled.ingestPool!.failNextRead(first.recordingId, 'parser exploded');
    await expect(pooled.ingest.sync(first.recordingId)).rejects.toThrow('parser exploded');
    expect(pooled.ingest.health(first.recordingId).state).toBe('failed');
    expect((await pooled.ingest.importSource('claude-code', healthy)).added).toBeGreaterThan(0);

    await pooled.ingest.retry(first.recordingId);
    expect(pooled.ingest.health(first.recordingId).state).not.toBe('failed');
    expect(pooled.store.observations(first.recordingId).some((o) => o.kind === 'tool.result')).toBe(true);
  });

  it('a killed worker fails the read in flight, is logged, and the next read restarts it from the store', async () => {
    const path = join(dir, 'journals', 'killed.jsonl');
    writeFileSync(path, firstHalf('killed'));
    const { recordingId } = await pooled.ingest.importSource('claude-code', path);
    appendFileSync(path, secondHalf('killed'));
    const reading = pooled.ingest.sync(recordingId);
    await pooled.ingestPool!.killForTest(recordingId);
    await reading.catch(() => undefined);
    await pooled.ingest.retry(recordingId);
    const observations = pooled.store.observations(recordingId);
    // The restarted worker primed its parser from the store: the result still joins its call.
    const result = observations.find((o) => o.kind === 'tool.result');
    expect(result?.operationId).toBe(observations.find((o) => o.kind === 'tool.call')?.operationId);
    expect(log().some((entry) => entry.kind === 'worker-exit' && String(entry.worker).startsWith('ingest-'))).toBe(true);
  });

  it('sizes the pool small, and lets it be turned off', () => {
    expect(poolSize({}, 16)).toBe(2);
    expect(poolSize({}, 2)).toBe(1);
    expect(poolSize({}, 1)).toBe(1);
    expect(poolSize({ DRISHYA_INGEST_WORKERS: '0' }, 16)).toBe(0);
    expect(poolSize({ DRISHYA_INGEST_WORKERS: '99' }, 16)).toBe(8);
    expect(poolSize({ DRISHYA_INGEST_WORKERS: 'lots' }, 16)).toBe(2);
  });
});
