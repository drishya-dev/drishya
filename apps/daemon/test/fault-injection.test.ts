// #603 Accept: fault injection. A throwing parser, a forced SQLITE_BUSY, a killed worker and a rejected background
// promise are each logged, the rest of Drishya keeps working, and the affected session shows its failure with Retry.
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../../packages/adapter-claude/src/index.ts';
import { createAntigravityAdapter } from '../../../packages/adapter-antigravity/src/index.ts';
import type { Adapter } from '@drishya/capture-core';
import { App } from '../src/app.ts';
import { installDiagnostics, logDir, type Diagnostics } from '../src/diagnostics.ts';
import { startServer, type RunningServer } from '../src/server.ts';

let dir: string;
let ws: string;
let app: App;
let server: RunningServer;
let diagnostics: Diagnostics;
let parserFails = false;

const journal = (name: string, prompt: string) => {
  const path = join(dir, 'journals', `${name}.jsonl`);
  const rec = (uuid: string, extra: Record<string, unknown>) => JSON.stringify({ uuid, sessionId: name, cwd: ws, version: '2.1.0', timestamp: '2026-12-10T10:00:00Z', ...extra });
  writeFileSync(path, [
    rec(`${name}-1`, { type: 'user', message: { role: 'user', content: prompt } }),
    rec(`${name}-2`, { type: 'assistant', message: { content: [{ type: 'text', text: `Answer to ${prompt}` }] } }),
  ].join('\n') + '\n');
  return path;
};
const antigravityJournal = (name: string) => {
  const path = join(dir, 'ag', 'brain', name, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(join(path, '..'), { recursive: true });
  const row = (step_index: number, type: string, content: string, source: string) => JSON.stringify({ step_index, type, content, source, status: 'DONE', created_at: '2026-12-10T10:00:00Z', tool_calls: [] });
  writeFileSync(path, [row(0, 'USER_INPUT', `prompt ${name}`, 'USER_EXPLICIT'), row(1, 'PLANNER_RESPONSE', `answer ${name}`, 'MODEL')].join('\n') + '\n');
  return path;
};
const log = () => readFileSync(join(logDir(join(dir, 'data')), 'drishya.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
const read = async (response: Response): Promise<any> => response.json();
const api = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, { ...init, headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-faults-'));
  ws = join(dir, 'repo');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(dir, 'journals'));
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
  diagnostics = installDiagnostics(join(dir, 'data'), { target: new EventEmitter() as unknown as NodeJS.Process, exit: () => undefined });
  app = new App(join(dir, 'data'));
  // The Claude reader, made to fail on demand: its parser cannot be created for the session under test.
  const index = app.ingest.adapters.findIndex((adapter) => adapter.descriptor.id === 'claude-code');
  const failing: Adapter = { ...claudeAdapter, createParser: (ctx) => { if (parserFails && ctx.sourcePath.includes('broken')) throw new Error('parser exploded'); return claudeAdapter.createParser(ctx); } };
  app.ingest.adapters.splice(index, 1, failing);
  app.ingest.adapters.splice(app.ingest.adapters.findIndex((adapter) => adapter.descriptor.id === 'antigravity'), 1, createAntigravityAdapter([join(dir, 'ag')]));
  server = await startServer({ app, port: 0, uiDir: join(dir, 'no-ui'), watchRoots: [] });
});

afterAll(async () => {
  await server.close();
  await app.close();
  diagnostics.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('a throwing parser', () => {
  it('fails only its own session, which shows the failure and recovers with Retry', async () => {
    parserFails = true;
    const broken = journal('broken', 'first');
    const healthy = journal('healthy', 'second');
    await expect(app.ingest.importSource('claude-code', broken)).rejects.toThrow('parser exploded');
    const ok = await app.ingest.importSource('claude-code', healthy);
    expect(ok.added).toBeGreaterThan(0);

    const recordings = (await read(await api('/v1/recordings'))).recordings as { id: string; sourcePath: string; health: { state: string; error?: { message: string } } }[];
    const failed = recordings.find((r) => r.sourcePath === broken)!;
    expect(failed.health.state).toBe('failed');
    expect(failed.health.error?.message).toContain('parser exploded');
    expect(recordings.find((r) => r.sourcePath === healthy)!.health.state).not.toBe('failed');
    expect(log().some((entry) => entry.kind === 'task-failed' && entry.task === 'read' && entry.recordingId === failed.id)).toBe(true);

    parserFails = false;
    const retried = await api(`/v1/recordings/${failed.id}/retry`, { method: 'POST', body: '{}' });
    expect(retried.status).toBe(200);
    const body = await read(retried);
    expect(body.added).toBeGreaterThan(0);
    expect(body.health.state).not.toBe('failed');
  });
});

describe('a forced SQLITE_BUSY', () => {
  it('refuses a write quickly instead of freezing, keeps answering, and the write succeeds once the lock is gone', async () => {
    const other = new DatabaseSync(join(dir, 'data', 'drishya.db'));
    other.exec('BEGIN IMMEDIATE');
    try {
      const began = performance.now();
      const refused = await api('/v1/working-locations', { method: 'PUT', body: JSON.stringify({ sessions: [] }) });
      expect(refused.status).toBe(503);
      expect(refused.headers.get('retry-after')).toBe('1');
      expect((await read(refused)).busy).toBe(true);
      expect(performance.now() - began).toBeLessThan(2000);
      const health = await api('/v1/health');
      expect(health.status).toBe(200);
      expect((await api('/v1/recordings')).status).toBe(200);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect((await api('/v1/working-locations', { method: 'PUT', body: JSON.stringify({ sessions: [] }) })).status).toBe(200);
    expect(log().some((entry) => entry.kind === 'sqlite-busy' && entry.outcome === 'request-refused')).toBe(true);
  });

  it('makes capture wait between event-loop turns and then complete, instead of failing the import', async () => {
    const path = journal('waits', 'third');
    const other = new DatabaseSync(join(dir, 'data', 'drishya.db'));
    other.exec('BEGIN IMMEDIATE');
    let held = true;
    const unlock = () => { if (!held) return; held = false; other.exec('ROLLBACK'); other.close(); };
    const release = setTimeout(unlock, 400);
    try {
      const ticks: number[] = [];
      const timer = setInterval(() => ticks.push(performance.now()), 20);
      const result = await app.ingest.importSource('claude-code', path);
      clearInterval(timer);
      expect(result.added).toBeGreaterThan(0);
      // The event loop kept turning while the import waited for the lock.
      expect(ticks.length).toBeGreaterThan(5);
    } finally { clearTimeout(release); unlock(); }
    expect(log().some((entry) => entry.kind === 'sqlite-busy' && entry.outcome === 'succeeded')).toBe(true);
  });
});

describe('a killed worker', () => {
  it('the history worker is restarted on the next request, and its exit is logged', async () => {
    const id = (await read(await api('/v1/recordings'))).recordings[0].id as string;
    expect((await api(`/v1/recordings/${id}/history`, { method: 'POST', body: '{}' })).status).toBe(200);
    await (app.history as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();
    const again = await api(`/v1/recordings/${id}/history`, { method: 'POST', body: '{}' });
    expect(again.status).toBe(200);
    expect(log().some((entry) => entry.kind === 'worker-exit' && entry.worker === 'history')).toBe(true);
  });

  it('the compute worker fails the request in flight, is logged, and builds the map on the next request', async () => {
    const pending = app.compute.graph(ws);
    await app.compute.killForTest();
    await expect(pending).rejects.toThrow(/exited/);
    const graph = JSON.parse(await app.compute.graph(ws)) as { nodes: { path: string }[] };
    expect(graph.nodes.some((node) => node.path === 'src/a.ts')).toBe(true);
    expect(log().some((entry) => entry.kind === 'worker-exit' && entry.worker === 'compute')).toBe(true);
  });
});

describe('a rejected background promise', () => {
  it('in the follow loop is logged and shown on that session; the loop keeps following', async () => {
    const path = journal('followed', 'fourth');
    const { recordingId } = await app.ingest.importSource('claude-code', path);
    const getSources = app.store.getSources.bind(app.store);
    let failures = 1;
    app.store.getSources = ((id: string) => { if (id === recordingId && failures-- > 0) throw new Error('store went away'); return getSources(id); }) as typeof app.store.getSources;
    try {
      app.ingest.startLive(recordingId);
      await app.ingest.liveTurn(recordingId);
      expect(app.ingest.health(recordingId).state).toBe('failed');
      expect(log().some((entry) => entry.kind === 'task-failed' && entry.task === 'follow' && entry.recordingId === recordingId)).toBe(true);
      // The next look succeeds on its own: the follow did not die with the rejection.
      writeFileSync(path, readFileSync(path, 'utf8') + JSON.stringify({ uuid: 'followed-3', sessionId: 'followed', cwd: ws, version: '2.1.0', timestamp: '2026-12-10T10:01:00Z', type: 'user', message: { role: 'user', content: 'more' } }) + '\n');
      const deadline = Date.now() + 5000;
      while (app.ingest.health(recordingId).state === 'failed' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(app.ingest.health(recordingId).state).not.toBe('failed');
    } finally {
      app.store.getSources = getSources;
      await app.ingest.stopLive(recordingId);
    }
  });
});

// #611: the same faults for Antigravity, whose reader now runs in an ingest worker too.
describe('Antigravity in an ingest worker', () => {
  it('a failing read fails only its own session, which recovers with Retry', async () => {
    const path = antigravityJournal('ag-broken');
    const { recordingId } = await app.ingest.importSource('antigravity', path);
    appendFileSync(path, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'more', source: 'MODEL', status: 'DONE', tool_calls: [] }) + '\n');
    await app.ingestPool!.failNextRead(recordingId, 'antigravity parser exploded');
    await expect(app.ingest.sync(recordingId)).rejects.toThrow('antigravity parser exploded');
    expect(app.ingest.health(recordingId).state).toBe('failed');
    expect(log().some((entry) => entry.kind === 'task-failed' && entry.task === 'read' && entry.recordingId === recordingId)).toBe(true);
    expect((await app.ingest.importSource('antigravity', antigravityJournal('ag-healthy'))).added).toBeGreaterThan(0);
    const retried = await read(await api(`/v1/recordings/${recordingId}/retry`, { method: 'POST', body: '{}' }));
    expect(retried.added).toBeGreaterThan(0);
    expect(retried.health.state).not.toBe('failed');
  });

  it('a followed session keeps being followed after its worker is killed', async () => {
    const path = antigravityJournal('ag-killed');
    const { recordingId } = await app.ingest.importSource('antigravity', path);
    app.ingest.startLive(recordingId, 50);
    try {
      await app.ingest.liveTurn(recordingId);
      const before = app.store.countObservations(recordingId);
      await app.ingestPool!.killForTest(recordingId);
      appendFileSync(path, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'after the worker ended', source: 'MODEL', status: 'DONE', tool_calls: [] }) + '\n');
      const deadline = Date.now() + 8000;
      while (app.store.countObservations(recordingId) === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(app.store.countObservations(recordingId)).toBeGreaterThan(before);
      expect(app.ingest.health(recordingId).state).not.toBe('failed');
    } finally { await app.ingest.stopLive(recordingId); }
  });

  it('waits for a locked database between turns and then completes', async () => {
    const path = antigravityJournal('ag-waits');
    const other = new DatabaseSync(join(dir, 'data', 'drishya.db'));
    other.exec('BEGIN IMMEDIATE');
    let held = true;
    const unlock = () => { if (!held) return; held = false; other.exec('ROLLBACK'); other.close(); };
    const release = setTimeout(unlock, 400);
    try {
      expect((await app.ingest.importSource('antigravity', path)).added).toBeGreaterThan(0);
    } finally { clearTimeout(release); unlock(); }
  });
});
