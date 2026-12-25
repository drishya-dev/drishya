import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '@drishya/store';
import { Ingestor } from '../src/index.ts';
import { projectionDigest, reduce } from '@drishya/projection';
import { createAntigravityAdapter } from '../../adapter-antigravity/src/index.ts';
import { delegationThread } from '../../../apps/daemon/src/delegation-thread.ts';
import { DatabaseSync } from 'node:sqlite';

let dir: string, journal: string, store: Store, ingest: Ingestor;
const row = (step_index: number, type: string, content = '', extra: Record<string, unknown> = {}) => ({ step_index, type, content, source: 'MODEL', status: 'DONE', created_at: '2026-11-14T00:00:00Z', tool_calls: [], ...extra });
const line = (value: unknown) => JSON.stringify(value) + '\n';
const call = (name: string, args: Record<string, unknown>) => ({ name, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)])) });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-ag-live-test-'));
  journal = join(dir, 'brain', 'parent', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(join(journal, '..'), { recursive: true });
  store = new Store(join(dir, 'store')); ingest = new Ingestor(store, [createAntigravityAdapter([dir])]);
});
afterEach(async () => {
  await ingest.close(); store.close();
  if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe scratch cleanup');
  rmSync(dir, { recursive: true, force: true });
});

it('captures growing logs without another journal line, seals before persistence and preserves the original RUNNING receipt', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: task-1', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-1.log'); mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, 'first line');
  const result = await ingest.importSource('antigravity', journal), cursor = store.getSources(result.recordingId)[0]!.cursor.offset;
  const canary = 'ghp_' + '1'.repeat(36); appendFileSync(log, '\nsecond line\n' + canary);
  expect((await ingest.sync(result.recordingId)).added).toBeGreaterThan(0);
  expect(store.getSources(result.recordingId)[0]!.cursor.offset).toBe(cursor);
  const observations = store.observationsOfKinds(result.recordingId, ['tool.result']);
  expect(observations.some(o => o.source.recordId === 'parent:1' && (o.payload as any).status === 'running')).toBe(true);
  expect(JSON.stringify(observations)).not.toContain(canary);
  const op = ingest.projection(result.recordingId).operations[0]!;
  expect(op.run?.backgroundTaskId).toBe('task-1');
  expect(op.detail.kind === 'shell' && op.detail.outputPreview).toContain('second line');
  expect(op.status).toBe('unknown');
  expect(store.search(result.recordingId, 'second')).toHaveLength(1);
  expect((await ingest.sync(result.recordingId)).added).toBe(0);
  expect(readFileSync(log, 'utf8')).toContain(canary); // The native file is never rewritten.
});

it('uses exact manage_task completion, clears its gap and restores correlation after restart', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: 2', { status: 'RUNNING' })));
  const result = await ingest.importSource('antigravity', journal);
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-2.log'); mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, 'initial captured output');
  await ingest.sync(result.recordingId);
  await ingest.close(); ingest = new Ingestor(store, [createAntigravityAdapter([dir])]);
  appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-2', Action: 'status' })] })) + line(row(3, 'GENERIC', 'Status: COMPLETED\nExit code: 0\nfinal output')));
  await ingest.sync(result.recordingId);
  const p = ingest.projection(result.recordingId), shell = p.operations.find(o => o.tool === 'run_command')!;
  expect(shell.status).toBe('ok');
  expect(shell.detail.kind === 'shell' && shell.detail.outputPreview).toContain('final output');
  expect(p.links.some(l => l.relation === 'tool-result' && l.explanation?.includes('background task id'))).toBe(true);
  expect(store.observationsOfKinds(result.recordingId, ['capture.gap']).filter(o => o.operationId?.includes(':0:call:'))).toHaveLength(0);
});

it('does not duplicate an unchanged file snapshot after unrelated steps or a restart', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: 3', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-3.log'); mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, 'same captured bytes');
  const result = await ingest.importSource('antigravity', journal);
  const count = () => store.observationsOfKinds(result.recordingId, ['tool.result']).filter(o => (o.payload as any).resultUpdate).length;
  expect(count()).toBe(1);
  appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', 'An unrelated answer'))); await ingest.sync(result.recordingId);
  expect(count()).toBe(1);
  await ingest.close(); ingest = new Ingestor(store, [createAntigravityAdapter([dir])]);
  expect((await ingest.sync(result.recordingId)).added).toBe(0); expect(count()).toBe(1);
  appendFileSync(log, '\nnew captured bytes'); await ingest.sync(result.recordingId);
  expect(count()).toBe(2);
  expect(ingest.projection(result.recordingId).operations[0]!.detail.kind).toBe('shell');
});

it('keeps checking a terminal task when its log arrives late, including after restart', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: 4', { status: 'RUNNING' })) + line(row(2, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-4', Action: 'status' })] })) + line(row(3, 'GENERIC', 'Status: COMPLETED\nExit code: 0')));
  const result = await ingest.importSource('antigravity', journal);
  await ingest.close(); ingest = new Ingestor(store, [createAntigravityAdapter([dir])]);
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-4.log'); mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, 'late final captured output');
  await ingest.sync(result.recordingId);
  const op = ingest.projection(result.recordingId).operations.find(o => o.tool === 'run_command')!;
  expect(op.detail.kind === 'shell' && op.detail.outputPreview).toContain('late final captured output'); expect(op.status).toBe('ok');
});

it('marks a bounded background-output artifact partial rather than complete', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: 5', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-5.log'); mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, ('x'.repeat(63) + '\n').repeat(300 * 16));
  const result = await ingest.importSource('antigravity', journal), p = ingest.projection(result.recordingId), op = p.operations[0]!;
  const artifactId = op.detail.kind === 'shell' ? op.detail.outputArtifactId : undefined;
  const artifact = p.artifacts.find(a => a.id === artifactId);
  expect(artifact?.availability).toBe('partial');
});

it('opens an imported child only through the recorded result-step metadata and exact parent identity', async () => {
  const metadata = join(dir, 'brain', 'parent', '.system_generated', 'subagents'); mkdirSync(metadata, { recursive: true });
  writeFileSync(join(metadata, 'child.json'), JSON.stringify({ conversationId: 'child', spawnStepIndex: 1, subagentDescriptor: { typeName: 'reviewer' } }));
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('invoke_subagent', { Prompt: 'Review synthetic file', TypeName: 'reviewer' })] })) + line(row(1, 'GENERIC', 'Spawn recorded')));
  const child = join(dir, 'brain', 'child', '.system_generated', 'logs', 'transcript.jsonl'); mkdirSync(join(child, '..'), { recursive: true }); writeFileSync(child, line(row(0, 'USER_INPUT', 'Synthetic child', { source: 'USER_EXPLICIT' })));
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db')); db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,workspace_uris TEXT,parent_conversation_id TEXT,agent_name TEXT)'); db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run('child', 'Synthetic child', '[]', 'parent', 'reviewer'); db.close();
  const childImport = await ingest.importSource('antigravity', child), parentImport = await ingest.importSource('antigravity', journal), p = ingest.projection(parentImport.recordingId), spawn = p.operations[0]!;
  expect(spawn.detail.kind === 'spawn' && spawn.detail.childAgentId).toContain('child');
  expect(delegationThread(store, p, spawn.id)?.child?.recordingId).toBe(childImport.recordingId);
  expect(p.agents.some(a => a.id.endsWith('.agent:child'))).toBe(true);
  writeFileSync(join(metadata, 'child.json'), JSON.stringify({ conversationId: 'child', spawnStepIndex: 1, state: 'COMPLETED', subagentDescriptor: { typeName: 'reviewer' } }));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
  try {
    await ingest.sync(parentImport.recordingId);
    expect(store.observationsOfKinds(parentImport.recordingId, ['agent.spawn'])).toHaveLength(1);
    expect((store.observationsOfKinds(parentImport.recordingId, ['agent.spawn'])[0]!.payload as any).nativeState).toBe('COMPLETED');
  } finally { clock.mockRestore(); }
});

it('waits for a complete last line and consumes only the appended suffix on restart', async () => {
  writeFileSync(journal, line(row(0, 'USER_INPUT', 'First', { source: 'USER_EXPLICIT' })));
  const result = await ingest.importSource('antigravity', journal);
  const before = store.getSources(result.recordingId)[0]!.cursor.offset, pending = line(row(1, 'PLANNER_RESPONSE', 'Whole reply'));
  appendFileSync(journal, pending.slice(0, -3));
  expect((await ingest.sync(result.recordingId, { acceptUnterminated: false })).added).toBe(0);
  expect(store.getSources(result.recordingId)[0]!.cursor.offset).toBe(before);
  await ingest.close(); ingest = new Ingestor(store, [createAntigravityAdapter([dir])]);
  appendFileSync(journal, pending.slice(-3)); await ingest.sync(result.recordingId, { acceptUnterminated: false });
  expect(ingest.projection(result.recordingId).prose.map(p => p.text)).toContain('Whole reply');
  expect((await ingest.sync(result.recordingId)).added).toBe(0);
});

it('retains valid journal records when asynchronous side-file preparation or refresh fails', async () => {
  await ingest.close(); const adapter = createAntigravityAdapter([dir]), create = adapter.createParser.bind(adapter);
  adapter.createParser = ctx => ({ ...create(ctx), prepare: async () => { throw new Error('Synthetic supplemental read failure'); }, refresh: async () => { throw new Error('Synthetic supplemental refresh failure'); } });
  ingest = new Ingestor(store, [adapter]);
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', 'The valid recorded answer')));
  const result = await ingest.importSource('antigravity', journal);
  expect(ingest.projection(result.recordingId).prose.map(p => p.text)).toContain('The valid recorded answer');
  expect(store.observationsOfKinds(result.recordingId, ['capture.gap']).length).toBeGreaterThan(0);
  expect(ingest.health(result.recordingId).state).not.toBe('failed');
});

it('preserves multiple exact children without selecting just one as the spawn owner', async () => {
  const metadata = join(dir, 'brain', 'parent', '.system_generated', 'subagents'); mkdirSync(metadata, { recursive: true });
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('invoke_subagent', { Prompt: 'Two independent synthetic reviews' })] })) + line(row(1, 'GENERIC', 'Spawns recorded')));
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db')); db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,workspace_uris TEXT,parent_conversation_id TEXT,agent_name TEXT)');
  const imported: string[] = [];
  for (const id of ['first', 'second']) {
    writeFileSync(join(metadata, `${id}.json`), JSON.stringify({ conversationId: id, spawnStepIndex: 1, subagentDescriptor: { typeName: id } }));
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(id, 'Synthetic child', '[]', 'parent', id);
  }
  db.close();
  for (const id of ['first', 'second']) {
    const path = join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, line(row(0, 'USER_INPUT', 'Synthetic child', { source: 'USER_EXPLICIT' })));
    imported.push((await ingest.importSource('antigravity', path)).recordingId);
  }
  const result = await ingest.importSource('antigravity', journal), p = ingest.projection(result.recordingId), spawn = p.operations[0]!;
  expect(spawn.detail.kind === 'spawn' && spawn.detail.childAgentId).toBeUndefined();
  expect(p.links.filter(l => l.relation === 'spawned')).toHaveLength(2);
  const thread = delegationThread(store, p, spawn.id)!;
  expect(thread.child).toBeUndefined(); expect(thread.identity).toBe('captured');
  expect(thread.children?.map(c => c.recordingId).sort()).toEqual(imported.sort());
});

it('a followed (live) recording serves the same projection as a full rebuild when a step is journalled again in place', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: task-1', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-1.log'); mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, 'first line');
  const result = await ingest.importSource('antigravity', journal);
  store.updateRecordingMeta(result.recordingId, { live: true });
  ingest.projection(result.recordingId);
  const rebuild = () => projectionDigest(reduce(result.recordingId, [...store.orderedObservations(result.recordingId)], store.blobs, { adapters: ingest.descriptors, live: true, ordered: true }));
  const steps: (() => void)[] = [
    () => appendFileSync(journal, line(row(1, 'GENERIC', 'Task ID: task-1', { status: 'DONE' }))),
    () => appendFileSync(log, '\nsecond line\n'),
    () => appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', 'later prose'))),
  ];
  for (const step of steps) {
    step();
    await ingest.sync(result.recordingId);
    expect(projectionDigest(ingest.projection(result.recordingId))).toBe(rebuild());
  }
});

it('does not re-emit blobbed terminal task receipts after restart and stops polling once settled (#591)', async () => {
  const bigStatus = 'Status: COMPLETED\nExit code: 0\n' + 'x'.repeat(16 * 1024);
  writeFileSync(
    journal,
    line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] }))
      + line(row(1, 'GENERIC', 'Task ID: task-blob', { status: 'RUNNING' }))
      + line(row(2, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-blob', Action: 'status' })] }))
      + line(row(3, 'GENERIC', bigStatus)),
  );
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-blob.log');
  mkdirSync(join(log, '..'), { recursive: true });
  writeFileSync(log, 'final output line');

  const result = await ingest.importSource('antigravity', journal);
  await ingest.close();
  ingest = new Ingestor(store, [createAntigravityAdapter([dir])]);
  expect((await ingest.sync(result.recordingId)).added).toBe(0);
  expect((await ingest.sync(result.recordingId)).added).toBe(0);

  // Appending to an already-settled terminal task log after settling avoids idle polling churn.
  const count = () => store.observationsOfKinds(result.recordingId, ['tool.result']).filter(o => (o.payload as any).resultUpdate).length;
  const before = count();
  appendFileSync(log, '\ntoo late after settle');
  expect((await ingest.sync(result.recordingId)).added).toBe(0);
  expect(count()).toBe(before);
});

describe('quiet background task logs cost one stat, not a read (#591)', () => {
  afterEach(() => { vi.useRealTimers(); });
  const quietLog = (text: string) => {
    writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: task-7', { status: 'RUNNING' })));
    const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-7.log');
    mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, text);
    const old = new Date(Date.now() - 3_600_000); utimesSync(log, old, old);
    return { log, old };
  };
  const updates = (id: string) => store.observationsOfKinds(id, ['tool.result']).filter(o => (o.payload as any).resultUpdate).length;

  it('shows a late write within one quiet interval of its file changing, and a touched file at once after that', async () => {
    const { log } = quietLog('first line');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const result = await ingest.importSource('antigravity', journal);
    await ingest.sync(result.recordingId); // first look reads the file once
    const first = updates(result.recordingId);
    expect(first).toBe(1);
    await ingest.sync(result.recordingId); // unchanged: one stat, then an hour-old log is looked at every 5 s
    appendFileSync(log, '\nlate line');
    expect((await ingest.sync(result.recordingId)).added).toBe(0);
    vi.setSystemTime(Date.now() + 6_000);
    expect((await ingest.sync(result.recordingId)).added).toBeGreaterThan(0);
    expect(updates(result.recordingId)).toBe(first + 1);
    // The change put the task back in the fast tier: the next write shows on the very next turn.
    appendFileSync(log, '\nand another');
    expect((await ingest.sync(result.recordingId)).added).toBeGreaterThan(0);
  });

  it('reads a log only when its size or modified time moves', async () => {
    const { log, old } = quietLog('aaaa\n');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const result = await ingest.importSource('antigravity', journal);
    await ingest.sync(result.recordingId);
    await ingest.sync(result.recordingId);
    vi.setSystemTime(Date.now() + 6_000);
    writeFileSync(log, 'bbbb\n'); utimesSync(log, old, old); // same size, same modified time: indistinguishable by stat, so not read
    expect((await ingest.sync(result.recordingId)).added).toBe(0);
    vi.setSystemTime(Date.now() + 6_000);
    utimesSync(log, new Date(), new Date()); // the modified time moved: read
    expect((await ingest.sync(result.recordingId)).added).toBeGreaterThan(0);
  });
});

it('tracks rewriteVersion on in-place Antigravity updates and stays incremental on pure tail appends (#591)', async () => {
  writeFileSync(journal, line(row(0, 'USER_INPUT', 'First question', { source: 'USER_EXPLICIT' })) + line(row(1, 'PLANNER_RESPONSE', 'Working')));
  const result = await ingest.importSource('antigravity', journal);
  store.updateRecordingMeta(result.recordingId, { live: true });
  ingest.projection(result.recordingId);
  const beforeRewrites = store.rewriteVersion(result.recordingId);
  const beforeAppends = ingest.foldStats.appended;

  // Pure tail append stays incremental with no rewrite bump.
  appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', 'Second answer')));
  await ingest.sync(result.recordingId);
  ingest.projection(result.recordingId);
  expect(store.rewriteVersion(result.recordingId)).toBe(beforeRewrites);
  expect(ingest.foldStats.appended).toBeGreaterThan(beforeAppends);

  // In-place step update bumps rewriteVersion cleanly.
  appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', 'Updated second answer')));
  await ingest.sync(result.recordingId);
  expect(store.rewriteVersion(result.recordingId)).toBe(beforeRewrites + 1);
});

describe('a live Antigravity fold is not rebuilt by rows that change nothing before them (#591)', () => {
  afterEach(() => { vi.useRealTimers(); });
  const rebuild = (id: string) => projectionDigest(reduce(id, [...store.orderedObservations(id)], store.blobs, { adapters: ingest.descriptors, live: true, ordered: true }));
  const noFinalResult = (id: string) => ingest.projection(id).gaps.filter(gap => gap.detail?.includes('without a final result')).length;

  it('adds the missing-result notice late and withdraws it in place when the background result arrives', async () => {
    writeFileSync(journal, line(row(0, 'USER_INPUT', 'First question', { source: 'USER_EXPLICIT' })) + line(row(1, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(2, 'GENERIC', 'Task ID: task-3', { status: 'RUNNING' })));
    const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-3.log');
    mkdirSync(join(log, '..'), { recursive: true }); writeFileSync(log, 'working');
    const result = await ingest.importSource('antigravity', journal), id = result.recordingId;
    store.updateRecordingMeta(id, { live: true });
    await ingest.sync(id);
    ingest.projection(id);
    const built = ingest.foldStats.rebuilt, appends = ingest.foldStats.appended, rewrites = store.rewriteVersion(id);

    // The next turn starts while the command is still running: its notice belongs to an older step.
    appendFileSync(journal, line(row(3, 'PLANNER_RESPONSE', 'Meanwhile')) + line(row(4, 'USER_INPUT', 'Next question', { source: 'USER_EXPLICIT' })));
    await ingest.sync(id);
    expect(noFinalResult(id)).toBe(1);
    expect(projectionDigest(ingest.projection(id))).toBe(rebuild(id));

    appendFileSync(journal, line(row(5, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-3', Action: 'status' })] })) + line(row(6, 'GENERIC', 'Task ID: task-3\nStatus: DONE')));
    await ingest.sync(id);
    appendFileSync(log, '\ndone'); await ingest.sync(id);
    expect(noFinalResult(id)).toBe(0);
    expect(projectionDigest(ingest.projection(id))).toBe(rebuild(id));
    expect(store.rewriteVersion(id)).toBe(rewrites);
    expect(ingest.foldStats.rebuilt).toBe(built);
    expect(ingest.foldStats.appended).toBeGreaterThan(appends);
  });

  it('does not rewrite the session header when only the recorded step count moves', async () => {
    const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,workspace_uris TEXT,parent_conversation_id TEXT,agent_name TEXT,step_count INTEGER)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)').run('parent', 'Synthetic', '[]', null, null, 1);
    writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', 'Working')));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const result = await ingest.importSource('antigravity', journal), id = result.recordingId;
    await ingest.sync(id);
    const rewrites = store.rewriteVersion(id);
    db.exec('UPDATE conversation_summaries SET step_count = 2'); db.close();
    vi.setSystemTime(Date.now() + 6_000); // past the summary cache
    appendFileSync(journal, line(row(1, 'PLANNER_RESPONSE', 'Still working')));
    await ingest.sync(id);
    expect(store.rewriteVersion(id)).toBe(rewrites);
  });
});

it('stores a long running log at a bounded rate, and its end at once', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'serve' })] })) + line(row(1, 'GENERIC', 'Task ID: 5', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-5.log'); mkdirSync(join(log, '..'), { recursive: true });
  writeFileSync(log, 'request handled\n'.repeat(10_000)); // 160 KB: 10 s between looks
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
  const result = await ingest.importSource('antigravity', journal);
  const count = () => store.observationsOfKinds(result.recordingId, ['tool.result']).filter(o => (o.payload as any).resultUpdate).length;
  expect(count()).toBe(1);
  // Five seconds of looks every 100 ms at a log that grows each time: none of them stores the 160 KB again.
  for (let i = 0; i < 50; i++) { now += 100; appendFileSync(log, `line ${i}\n`); await ingest.sync(result.recordingId); }
  expect(count()).toBe(1);
  now += 6000; await ingest.sync(result.recordingId); expect(count()).toBe(2); // then the newest text, although the log is quiet
  appendFileSync(log, 'last words\n');
  appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-5', Action: 'status' })] })) + line(row(3, 'GENERIC', 'Status: COMPLETED\nExit code: 0\nfinal output')));
  now += 100; await ingest.sync(result.recordingId); expect(count()).toBe(3);
  expect(ingest.projection(result.recordingId).operations[0]!.status).toBe('ok');
  vi.restoreAllMocks();
});

// #639 review: a log past the 256 KiB read limit shows its newest part, which changes with every write. It must still be
// stored at the bounded rate above, not whole at every look (Yash measured 100 results and 31 MiB for 100 looks).
it('stores a log past the read limit at the same bounded rate while it grows', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'serve' })] })) + line(row(1, 'GENERIC', 'Task ID: 6', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-6.log'); mkdirSync(join(log, '..'), { recursive: true });
  writeFileSync(log, 'request handled\n'.repeat(20_000)); // 320 KB, past the limit
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
  const result = await ingest.importSource('antigravity', journal);
  const stored = () => store.observationsOfKinds(result.recordingId, ['tool.result']).filter(o => (o.payload as any).resultUpdate);
  const storeBytes = (folder: string): number => readdirSync(folder, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? storeBytes(join(folder, entry.name)) : statSync(join(folder, entry.name)).size), 0);
  expect(stored()).toHaveLength(1);
  expect((stored()[0]!.payload as any).outputSource).toMatchObject({ truncated: true, omittedBytes: expect.any(Number) });
  const before = storeBytes(join(dir, 'store'));
  // 100 looks, 10 a second, at a log that grows by about 7 KB in all.
  for (let i = 0; i < 100; i++) { now += 100; appendFileSync(log, `GET /item/${String(i).padStart(3, '0')} 200 in 4 ms ${'.'.repeat(40)}\n`); await ingest.sync(result.recordingId); }
  const added = stored().length - 1, bytes = storeBytes(join(dir, 'store')) - before;
  // About 16 KB is stored a second: 10 s of looks at a 256 KiB part allow no new result, not one per look.
  expect(added).toBe(0);
  expect(bytes).toBeLessThan(1024 * 1024);
  now += 7000; await ingest.sync(result.recordingId); expect(stored()).toHaveLength(2); // then the newest text, about 16 s after the last
  expect((stored()[1]!.payload as any).outputSource.bytes).toBe(statSync(log).size);
  vi.restoreAllMocks();
});

// #639 review: output that ends inside a secret keeps a front half too short for redaction to know, and it was stored and
// shown. Made-up secrets only; checked on what the store and the projection hold, not on what the reader returns.
describe('output that ends inside a secret is never stored', () => {
  const secrets: [string, string][] = [
    ['Authorization: Bearer ', 'FakeBearerForTests-0123456789.abcdefXYZ'],
    ['AWS_SECRET_ACCESS_KEY = ', 'FakeAwsSecretForTests/0123456789+abcdXYZ'],
    ['API_KEY="', 'FakeQuotedValueForTests-0123456789abcdXYZ"'],
    ['token is ', 'ghp_FakeTokenForTests0123456789abcdefghijkl'],
    ['jwt ', 'eyJhbGciOiJGQUtFIn0.eyJzdWIiOiJmYWtlLXRlc3QifQ.FakeSignatureForTests0123456789'],
  ];
  const system = () => join(dir, 'brain', 'parent', '.system_generated');
  const raw = (folder: string): string => readdirSync(folder, { withFileTypes: true }).map(entry => entry.isDirectory() ? raw(join(folder, entry.name)) : readFileSync(join(folder, entry.name), 'latin1')).join('\n');
  /** Every byte in the store folder, and everything the projection serves. */
  const held = (id: string) => raw(join(dir, 'store')) + JSON.stringify([...store.orderedObservations(id)]) + JSON.stringify(ingest.projection(id));

  it.each(secrets)('a step output cut at the read limit inside "%s…"', async (label, secret) => {
    const output = join(system(), 'steps', '1', 'output.txt'); mkdirSync(join(output, '..'), { recursive: true });
    const half = secret.slice(0, 12), end = 'last whole line\n' + label + half;
    writeFileSync(output, 'x\n'.repeat(128 * 1024).slice(0, 256 * 1024 - end.length - 1) + '\n' + end + secret.slice(12) + '\nafter\n');
    writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', `Full output: ${output.replaceAll('\\', '/')}`)));
    const all = held((await ingest.importSource('antigravity', journal)).recordingId);
    expect(all).toContain('last whole line');
    expect(all).not.toContain(half);
  });

  it.each(secrets)('a running task log read inside "%s…", then finished', async (label, secret) => {
    writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'echo synthetic' })] })) + line(row(1, 'GENERIC', 'Task ID: 8', { status: 'RUNNING' })));
    const log = join(system(), 'tasks', 'task-8.log'), half = secret.slice(0, 12); mkdirSync(join(log, '..'), { recursive: true });
    writeFileSync(log, 'first whole line\n' + label + half);
    const id = (await ingest.importSource('antigravity', journal)).recordingId;
    expect(held(id)).toContain('first whole line');
    expect(held(id)).toContain('The last line is still being written.');
    expect(held(id)).not.toContain(half);
    // The task ends without a last line break: its last line is then shown in full, with the whole secret redacted.
    appendFileSync(log, secret.slice(12) + ' last words');
    appendFileSync(journal, line(row(2, 'PLANNER_RESPONSE', '', { tool_calls: [call('manage_task', { TaskId: 'task-8', Action: 'status' })] })) + line(row(3, 'GENERIC', 'Status: COMPLETED\nExit code: 0')));
    await ingest.sync(id);
    expect(held(id)).not.toContain(half);
    const op = ingest.projection(id).operations.find(o => o.tool === 'run_command')!, preview = op.detail.kind === 'shell' ? op.detail.outputPreview ?? '' : '';
    expect(preview).toContain('[REDACTED:');
    expect(preview.trimEnd().endsWith('last words')).toBe(true);
    expect(preview).not.toContain('still being written');
  });

  it('does not store or re-read a long running log at every look while only its unfinished line grows', async () => {
    writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'serve' })] })) + line(row(1, 'GENERIC', 'Task ID: 9', { status: 'RUNNING' })));
    const log = join(system(), 'tasks', 'task-9.log'); mkdirSync(join(log, '..'), { recursive: true });
    writeFileSync(log, 'request handled\n'.repeat(10_000)); // 160 KB: 10 s between looks
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
    const id = (await ingest.importSource('antigravity', journal)).recordingId;
    const count = () => store.observationsOfKinds(id, ['tool.result']).filter(o => (o.payload as any).resultUpdate).length;
    appendFileSync(log, '.'); now += 11_000; await ingest.sync(id); expect(count()).toBe(2); // the note appears once
    appendFileSync(log, '.'); now += 11_000; await ingest.sync(id); expect(count()).toBe(2); // a longer unfinished line is not news
    appendFileSync(log, ' done\n'); now += 100; await ingest.sync(id); expect(count()).toBe(2); // and the log was read a moment ago
    now += 11_000; await ingest.sync(id); expect(count()).toBe(3);
    vi.restoreAllMocks();
  });
});

// A newest part with no line break is left out (#639 review), so only a short note is stored. Its byte count changes with
// every write, so the wait must come from the size of the part that was read, not from the length of the note.
it('stores the note for a left-out log at the same bounded rate while it grows', async () => {
  writeFileSync(journal, line(row(0, 'PLANNER_RESPONSE', '', { tool_calls: [call('run_command', { CommandLine: 'serve' })] })) + line(row(1, 'GENERIC', 'Task ID: 7', { status: 'RUNNING' })));
  const log = join(dir, 'brain', 'parent', '.system_generated', 'tasks', 'task-7.log'); mkdirSync(join(log, '..'), { recursive: true });
  writeFileSync(log, 'progress '.repeat(40_000)); // 360 KB on one line
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
  const result = await ingest.importSource('antigravity', journal);
  const stored = () => store.observationsOfKinds(result.recordingId, ['tool.result']).filter(o => (o.payload as any).resultUpdate);
  expect(stored()).toHaveLength(1);
  expect((stored()[0]!.payload as any).outputSource).toMatchObject({ truncated: true, bytes: 360_000, omittedBytes: 360_000 });
  for (let i = 0; i < 100; i++) { now += 100; appendFileSync(log, 'progress '); await ingest.sync(result.recordingId); }
  expect(stored()).toHaveLength(1);
  now += 7000; await ingest.sync(result.recordingId); expect(stored()).toHaveLength(2);
  vi.restoreAllMocks();
});
