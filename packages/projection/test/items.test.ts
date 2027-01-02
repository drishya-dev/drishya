import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Store } from '../../store/src/index.ts';
import { Ingestor, defaultAdapters } from '../../ingest/src/index.ts';
import { asOfProjection, isBlobText } from '@drishya/contracts';

let dir: string, store: Store, ingest: Ingestor;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drishya-items-')); store = new Store(join(dir, 'store')); ingest = new Ingestor(store); });
afterEach(async () => { await ingest.close(); store.close(); if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); });
async function fixture(name: string) { const { recordingId } = await ingest.importSource('codex', resolve('fixtures/synthetic/codex-items', `${name}.jsonl`)); return ingest.projection(recordingId); }

it('places real commands inside the wrapper window and shows only child cards, including 441 recorded passes', async () => {
  const p = await fixture('one-command'), child = p.operations.find(op => op.parentOperationId)!;
  expect(child).toMatchObject({ kind: 'test', tool: 'CommandExecution', durationMs: 1250, status: 'ok', classification: { kind: 'captured' }, detail: { kind: 'test', command: 'pnpm test', exitCode: 0, summary: { passed: 441 } } });
  expect(child.startTime).toBeUndefined();
  expect(p.passages.flatMap(ps => ps.operationIds)).toEqual([child.id]);
  const parent = p.operations.find(op => op.id === child.parentOperationId)!;
  expect(child.startSequence).toBe(parent.startSequence + 1);
  expect(child.endSequence).toBeLessThan(parent.endSequence!);
  expect(p.links).toContainEqual(expect.objectContaining({ from: parent.id, to: child.id, basis: 'deterministic-rule', ruleVersion: 'codex-enclosing-call-v1', explanation: 'Recorded between this call and its output.' }));
  expect(asOfProjection(p, child.endSequence!).operations.find(op => op.id === child.id)?.detail).not.toHaveProperty('summary');
  const three = await fixture('three-commands');
  expect(three.passages.flatMap(ps => ps.operationIds)).toHaveLength(3);
  expect(three.operations.filter(op => op.kind === 'test')).toHaveLength(2);
  expect(three.operations.filter(op => op.parentOperationId).map(op => op.status)).toEqual(['ok', 'ok', 'error']);
});
it('keeps standalone and ambiguous items uncorrelated, and MCP source IDs enrich one operation', async () => {
  const standalone = await fixture('standalone'); expect(standalone.operations).toHaveLength(1); expect(standalone.operations[0]!.parentOperationId).toBeUndefined();
  const ambiguous = await fixture('ambiguous'); expect(ambiguous.operations).toHaveLength(3); expect(ambiguous.operations.every(op => !op.parentOperationId)).toBe(true);
  const mcp = await fixture('mcp-call'); expect(mcp.operations).toHaveLength(1); expect(mcp.operations[0]).toMatchObject({ status: 'ok', durationMs: 500, detail: { kind: 'mcp', readOnlyHint: true, input: { query: 'synthetic lookup' } } });
  expect(mcp.timeline.filter(it => it.type === 'op-end')).toHaveLength(1);
});
it('keeps the picture an MCP call returned, in either record order, and never before its record arrived', async () => {
  for (const name of ['mcp-image', 'mcp-image-first']) {
    const p = await fixture(name), op = p.operations[0]!;
    expect(p.operations).toHaveLength(1);
    expect(op.images, name).toEqual([expect.objectContaining({ sha: expect.any(String), mime: 'image/png', width: 2, height: 1 })]);
    expect(op).toMatchObject({ status: 'ok', durationMs: 250, detail: { kind: 'mcp', resultPreview: expect.stringContaining('Synthetic page text') } });
    const picture = store.observations(p.recordingId).find(o => o.kind === 'tool.result')!;
    expect(op.observationIds).toContain(picture.id);
    const ends = p.timeline.flatMap((it, step) => it.type === 'op-end' ? [step] : []);
    expect(ends).toEqual([op.endSequence]);
    // The call ends with the record that holds the picture: no earlier step may show it.
    for (let step = 1; step <= p.timeline.length; step++)
      expect(asOfProjection(p, step).operations.find(o => o.id === op.id)?.images?.length ?? 0, `${name} step ${step}`).toBe(step > op.endSequence! ? 1 : 0);
  }
});
it('resolves exact nested patch paths and retains the script without trusting a reconstructed full file', async () => {
  const p = await fixture('file-change');
  expect(p.passages.flatMap(ps => ps.operationIds)).toHaveLength(1); expect(p.operations[0]).toMatchObject({ status: 'ok', tool: 'FileChange', detail: { kind: 'edit', hunks: [{ oldStart: 1, newStart: 1 }] } });
  expect(p.operations[0]!.artifactIds.some(id => id.endsWith('_script'))).toBe(true);
  const input = readFileSync(resolve('fixtures/synthetic/codex-items/file-change.jsonl'), 'utf8').replace('"src/a.ts":', '"src/elsewhere.ts":');
  const journal = join(dir, 'mismatch.jsonl'); writeFileSync(journal, input);
  const { recordingId } = await ingest.importSource('codex', journal);
  expect(ingest.projection(recordingId).operations[0]!.status).toBe('unknown');
});

it('keeps every edit and test in mixed multi-file wrappers, while sharing one captured Script parent', async () => {
  const p = await fixture('mixed-patch-command');
  const material = p.operations.filter(op => !p.operations.some(child => child.parentOperationId === op.id));
  expect(material).toHaveLength(3);
  expect(material.filter(op => op.detail.kind === 'edit' && op.status === 'ok')).toHaveLength(2);
  expect(material.filter(op => op.detail.kind === 'test' && op.status === 'ok')).toHaveLength(1);
  expect(p.passages.flatMap(ps => ps.operationIds)).toHaveLength(3);
  const parents = new Set(material.map(op => op.parentOperationId)); expect(parents.size).toBe(1);
  const script = p.operations.find(op => parents.has(op.id))!;
  expect(script.detail).toMatchObject({ kind: 'shell', command: expect.stringContaining('tools.apply_patch') });
  const child = material.find(op => op.kind === 'test')!;
  expect(asOfProjection(p, child.endSequence! + 1).operations.some(op => op.id === script.id)).toBe(true);
});
it('keeps image paths as references, web content captured, agent identity honest and unknown shapes metadata-only', async () => {
  for (const name of ['image-view', 'image-generation', 'web-search']) {
    const p = await fixture(name); expect(p.operations).toHaveLength(1);
    expect(JSON.stringify(p)).not.toContain('data:image');
  }
  const p = await fixture('subagent');
  expect(p.agents).toContainEqual(expect.objectContaining({ address: '/root/review', model: 'synthetic-model', effort: 'high', nickname: 'Reviewer' }));
  const unknown = await fixture('unknown'); expect(unknown.operations).toHaveLength(0);
  expect(JSON.stringify(store.observations(unknown.recordingId))).not.toContain('MUST NOT PERSIST');
});
it('rescan adds typed children without duplicate cards or new historical placement from receipt sequence', async () => {
  const journal = resolve('fixtures/synthetic/codex-items/three-commands.jsonl');
  await ingest.close();
  const adapters = defaultAdapters().map(adapter => ({ ...adapter, createParser(context: Parameters<typeof adapter.createParser>[0]) {
    const parser = adapter.createParser(context); return { prime: parser.prime, parse: (record: unknown) => parser.parse(record).filter(o => o.kind !== 'item.completed') };
  } }));
  ingest = new Ingestor(store, adapters);
  const { recordingId } = await ingest.importSource('codex', journal), old = store.observations(recordingId);
  await ingest.close(); ingest = new Ingestor(store);
  expect((await ingest.importSource('codex', journal)).added).toBe(0);
  expect((await ingest.rescan(recordingId)).added).toBe(3);
  expect(store.observations(recordingId).filter(o => o.kind !== 'item.completed')).toEqual(old);
  const p = ingest.projection(recordingId); expect(p.passages.flatMap(ps => ps.operationIds)).toHaveLength(3);
  expect(p.operations.filter(op => op.parentOperationId).every(op => op.endSequence! < p.timeline.length - 1)).toBe(true);
  expect((await ingest.rescan(recordingId)).added).toBe(0);
  expect(ingest.projection(recordingId)).toEqual(p);
});

it('stores large typed output as redacted TextValue blobs before deriving previews', async () => {
  const token = `gh${'p_'}${'B'.repeat(36)}`;
  const rows = readFileSync(resolve('fixtures/synthetic/codex-items/one-command.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  rows[2].payload.item.aggregated_output = `${token}\n${'synthetic output\n'.repeat(1000)}`;
  const journal = join(dir, 'private-output.jsonl'); writeFileSync(journal, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const { recordingId } = await ingest.importSource('codex', journal);
  const item = store.observations(recordingId).find(o => o.kind === 'item.completed')!;
  const output = (item.payload as any).output;
  expect(isBlobText(output)).toBe(true);
  expect(store.blobs.get(output.$blob)).not.toContain(token);
  expect(JSON.stringify(item)).not.toContain(token);
  expect(JSON.stringify(ingest.projection(recordingId))).not.toContain(token);
});
