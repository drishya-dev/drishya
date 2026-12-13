// #611: Antigravity is read in the ingest workers too. Its reader keeps state (the chosen transcript, its summary, task
// logs), so what is stored, the cursor it saves and its recovery after a worker ends must all match the daemon thread's.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Observation } from '@drishya/contracts';
import type { Adapter } from '@drishya/capture-core';
import { createAntigravityAdapter } from '../../../packages/adapter-antigravity/src/index.ts';
import { App } from '../src/app.ts';

let dir: string, pooled: App, local: App, adapter: Adapter;

// Synthetic: shaped like a GitHub personal access token, which capture must never store.
const SECRET = `ghp_${'a1B2c3D4e5'.repeat(3)}abcdef`;
const row = (step_index: number, type: string, content = '', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ step_index, type, content, source: 'MODEL', status: 'DONE', created_at: '2026-12-10T10:00:00Z', tool_calls: [], ...extra }) + '\n';
const call = (name: string, args: Record<string, unknown>) => ({ name, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)])) });

function session(name: string) {
  const logs = join(dir, 'ag', 'brain', name, '.system_generated', 'logs'), tasks = join(dir, 'ag', 'brain', name, '.system_generated', 'tasks');
  mkdirSync(logs, { recursive: true });
  mkdirSync(tasks, { recursive: true });
  const journal = join(logs, 'transcript.jsonl'), taskLog = join(tasks, 'task-1.log');
  writeFileSync(journal,
    row(0, 'USER_INPUT', `deploy with ${SECRET}`, { source: 'USER_EXPLICIT' })
    + row(1, 'PLANNER_RESPONSE', 'Running it.', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })
    + row(2, 'GENERIC', 'Task ID: task-1', { status: 'RUNNING' }));
  writeFileSync(taskLog, 'first line');
  return { journal, taskLog };
}
const finish = (journal: string) => appendFileSync(journal,
  row(3, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-1', Action: 'status' })] })
  + row(4, 'GENERIC', 'Status: COMPLETED\nExit code: 0\nfinal output')
  + row(5, 'PLANNER_RESPONSE', 'Done.'));

const comparable = (observations: Observation[]) => observations.map((o) => JSON.stringify(o, (key, value) => (key === 'observedAt' ? undefined : value)));
/** By identity, without arrival order: a read resumed after a kill may cut its batches elsewhere. */
const byId = (observations: Observation[]) => comparable(observations.map((o) => ({ ...o, receivedSequence: 0 })).sort((a, b) => a.id.localeCompare(b.id)));
const both = async (run: (app: App) => Promise<unknown>) => { await run(pooled); await run(local); };
const same = (id: string) => {
  const fromWorker = pooled.store.observations(id), fromThread = local.store.observations(id);
  expect(comparable(fromWorker)).toEqual(comparable(fromThread));
  expect(pooled.store.getSources(id).map((s) => s.cursor)).toEqual(local.store.getSources(id).map((s) => s.cursor));
  expect(pooled.store.getRecording(id)!.observationCount).toBe(fromWorker.length);
  return fromWorker;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-pool-ag-'));
  pooled = new App(join(dir, 'pooled'), { ingestWorkers: 2 });
  local = new App(join(dir, 'local'), { ingestWorkers: 0 });
  for (const app of [pooled, local]) {
    const at = app.ingest.adapters.findIndex((a) => a.descriptor.id === 'antigravity');
    const made = createAntigravityAdapter([join(dir, 'ag')]);
    if (app === pooled) adapter = made;
    app.ingest.adapters.splice(at, 1, made);
  }
});

afterAll(async () => {
  await pooled.close();
  await local.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Antigravity in the ingest worker pool', () => {
  it('stores what the daemon thread stores, cursor included, without doing the reader\'s work on this thread', async () => {
    const work = (['sourceSet', 'readPath', 'checkpoint'] as const).map((method) => vi.spyOn(adapter, method));
    const { journal, taskLog } = session('same');
    let id = '';
    await both(async (app) => { id = (await app.ingest.importSource('antigravity', journal)).recordingId; });
    same(id);
    appendFileSync(taskLog, `\nsecond line ${SECRET}`);
    await both((app) => app.ingest.sync(id));
    finish(journal);
    await both((app) => app.ingest.sync(id));
    const stored = same(id);
    expect(stored.some((o) => (o.payload as { nativeTaskId?: string }).nativeTaskId === 'task-1')).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(pooled.store.getSources(id)[0]!.cursor.adapterCheckpoint).toBeDefined();
    for (const spy of work) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
  });

  it('a worker ended between reads learns the journal again and adds nothing twice', async () => {
    const { journal, taskLog } = session('restarted');
    let id = '';
    await both(async (app) => { id = (await app.ingest.importSource('antigravity', journal)).recordingId; });
    await pooled.ingestPool!.killForTest(id);
    appendFileSync(taskLog, '\nwritten while no worker ran');
    await both((app) => app.ingest.sync(id));
    await pooled.ingestPool!.killForTest(id);
    finish(journal);
    await both((app) => app.ingest.sync(id));
    const stored = same(id);
    expect(new Set(stored.map((o) => o.id)).size).toBe(stored.length);
    // Nothing is left to add once it has been read, restarted or not.
    await pooled.ingestPool!.killForTest(id);
    expect((await pooled.ingest.sync(id)).added).toBe(0);
  });

  it('a worker killed during a read resumes without a lost or repeated step', async () => {
    const { journal } = session('killed');
    let id = '';
    await both(async (app) => { id = (await app.ingest.importSource('antigravity', journal)).recordingId; });
    const filler = 'x'.repeat(2000);
    appendFileSync(journal, Array.from({ length: 4000 }, (_, i) => row(3 + i, 'PLANNER_RESPONSE', `step ${3 + i} ${filler}`)).join(''));
    const reading = pooled.ingest.sync(id).then(() => 'finished', () => 'interrupted');
    // Long enough for the first slices to have been committed, short of the whole 8 MB.
    for (let waited = 0; waited < 20_000 && pooled.store.observations(id).length < 100; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    await pooled.ingestPool!.killForTest(id);
    expect(await reading).toBe('interrupted');
    expect(pooled.ingest.health(id).state).toBe('failed');
    expect(pooled.store.observations(id).length).toBeLessThan(4000);
    await pooled.ingest.retry(id);
    expect(pooled.ingest.health(id).state).not.toBe('failed');
    await local.ingest.sync(id);
    expect(byId(pooled.store.observations(id))).toEqual(byId(local.store.observations(id)));
    const steps = pooled.store.observations(id).filter((o) => o.kind === 'checkpoint' && typeof (o.payload as { stepIndex?: unknown }).stepIndex === 'number');
    expect(steps).toHaveLength(4003);
  }, 60_000);

  it('a rescan reads the journal again to the same result, and a removed journal says so', async () => {
    const { journal } = session('rescanned');
    let id = '';
    await both(async (app) => { id = (await app.ingest.importSource('antigravity', journal)).recordingId; });
    finish(journal);
    await both((app) => app.ingest.sync(id));
    await both((app) => app.ingest.rescan(id));
    same(id);
    rmSync(journal);
    for (const app of [pooled, local]) await expect(app.ingest.rescan(id)).rejects.toThrow();
    const states = [];
    for (const app of [pooled, local]) { await app.ingest.sync(id).catch(() => undefined); states.push(app.ingest.health(id).state); }
    expect(states[0]).toBe(states[1]);
    await expect(pooled.ingest.importSource('antigravity', join(dir, 'ag', 'brain', 'absent', '.system_generated', 'logs', 'transcript.jsonl'))).rejects.toThrow();
  });
});
