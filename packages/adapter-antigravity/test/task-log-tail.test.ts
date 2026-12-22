// 0.2.1 task-log cap: a background task log larger than 256 KiB shows its newest 256 KiB, so output written after
// the first 256 KiB keeps appearing, and every read stays one bounded read. Synthetic logs only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { RawObservation } from '@drishya/capture-core';
import { createParser } from '../src/index.ts';
import { liveParser } from '../src/live.ts';
import { OUTPUT_LIMIT, omittedMarker, readOutput } from '../src/tasks.ts';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe scratch cleanup');
    await rm(root, { recursive: true, force: true });
  }
});

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), 'ag-task-tail-')); roots.push(root);
  const tasks = join(root, 'brain', 'one', '.system_generated', 'tasks');
  await mkdir(tasks, { recursive: true });
  return { root, log: join(tasks, 'task-1.log') };
}
/** `count` numbered lines of exactly `width` bytes each, newline included. */
const lines = (from: number, count: number, width = 64) => Array.from({ length: count }, (_, i) => `line ${String(from + i).padStart(8, '0')} `.padEnd(width - 1, '.') + '\n').join('');
const tail = (root: string, log: string, limit?: number) => readOutput(root, 'one', log, limit, { tail: true });
const shown = (text: string) => Buffer.byteLength(text.slice(text.indexOf('\n') + 1));

describe('Antigravity task-log reads past the cap', () => {
  it('reads a small log whole, with no marker', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'first\nsecond\n');
    expect(await tail(root, log)).toMatchObject({ available: true, text: 'first\nsecond\n', bytes: 13, truncated: false });
    expect(await tail(root, log)).not.toHaveProperty('omittedBytes');
  });

  it('reads a log of exactly the limit whole', async () => {
    const { root, log } = await scratch();
    const body = lines(0, OUTPUT_LIMIT / 64);
    expect(Buffer.byteLength(body)).toBe(OUTPUT_LIMIT);
    await writeFile(log, body);
    const result = await tail(root, log);
    expect(result).toMatchObject({ available: true, bytes: OUTPUT_LIMIT, truncated: false });
    expect(result.available && result.text === body).toBe(true);
  });

  it('one byte past the limit shows the newest whole lines behind a marker, within the limit', async () => {
    const { root, log } = await scratch();
    const body = 'x' + lines(0, OUTPUT_LIMIT / 64);
    await writeFile(log, body);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    // The byte before the window is the 'x', so the first, partial line is dropped and line 1 is the first shown.
    expect(result.omittedBytes).toBe(1 + 64);
    expect(result.text).toBe(omittedMarker(65, OUTPUT_LIMIT + 1) + body.slice(65));
    expect(result).toMatchObject({ truncated: true, bytes: OUTPUT_LIMIT + 1 });
    expect(shown(result.text)).toBeLessThanOrEqual(OUTPUT_LIMIT);
  });

  it('keeps the first shown line when the window already starts at a whole line', async () => {
    const { root, log } = await scratch();
    const body = lines(0, OUTPUT_LIMIT / 64 + 3);
    await writeFile(log, body);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    expect(result.omittedBytes).toBe(3 * 64);
    expect(result.text.split('\n')[1]).toBe(lines(3, 1).trimEnd());
    expect(shown(result.text)).toBe(OUTPUT_LIMIT);
  });

  it('starts a log with no line breaks at a whole character and holds back an unfinished one', async () => {
    const { root, log } = await scratch();
    await writeFile(log, Buffer.concat([Buffer.from('é'.repeat(OUTPUT_LIMIT)), Buffer.from([0xe2, 0x82])]));
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    expect(result.text).not.toContain('\uFFFD');
    expect(result.text.slice(result.text.indexOf('\n') + 1)).toMatch(/^é+$/);
    expect(shown(result.text)).toBeLessThanOrEqual(OUTPUT_LIMIT);
  });

  it('keeps the first-bytes read for persisted step output', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'head' + 'y'.repeat(OUTPUT_LIMIT));
    const result = await readOutput(root, 'one', log);
    expect(result.available && result.text.startsWith('head') && result.text.length === OUTPUT_LIMIT).toBe(true);
    expect(result).toMatchObject({ truncated: true });
    expect(result).not.toHaveProperty('omittedBytes');
  });
});

describe('Antigravity live task logs past the cap', () => {
  async function live() {
    const { root, log } = await scratch();
    const ctx = { recordingId: 'r', sourceId: 's', sourcePath: join(root, 'brain', 'one', '.system_generated', 'logs', 'transcript.jsonl') };
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const parser = liveParser(createParser(ctx), ctx, root, 'one', () => undefined, () => 2);
    const ingest = async (row: Record<string, unknown>) => { await parser.prepare?.(row); return parser.parse(row); };
    await ingest({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('synthetic build') } }] });
    await ingest({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Running in background with Task ID: task-1' });
    const receipts = async () => { now += 1000; return ((await parser.refresh?.()) ?? []).filter((r: RawObservation) => r.payload.nativeTaskId === 'task-1'); };
    return { log, receipts };
  }
  const textOf = (raws: RawObservation[]) => { expect(raws).toHaveLength(1); return String(raws[0]!.payload.text); };

  it('a log that grows past the limit across refreshes keeps showing its new output', async () => {
    const { log, receipts } = await live();
    await writeFile(log, lines(0, 2000) + 'MARK-A\n');
    const first = textOf(await receipts());
    expect(first.startsWith('line 00000000')).toBe(true);
    expect(first).toContain('MARK-A');
    expect(await receipts()).toEqual([]); // unchanged file: no read, no new receipt (#593)

    await appendFile(log, lines(2000, 5000) + 'MARK-B\n');
    const second = await receipts();
    const text = textOf(second);
    expect(text.startsWith('[Earlier output not shown: the first ')).toBe(true);
    expect(text.trimEnd().endsWith('MARK-B')).toBe(true);
    expect(text).not.toContain('MARK-A');
    expect(shown(text)).toBeLessThanOrEqual(OUTPUT_LIMIT);
    expect(second[0]!.availability).toBe('partial');
    expect(second[0]!.payload.outputSource).toMatchObject({ truncated: true, bytes: 7000 * 64 + 14, omittedBytes: expect.any(Number) });

    await appendFile(log, 'MARK-C\n');
    expect(textOf(await receipts()).trimEnd().endsWith('MARK-B\nMARK-C')).toBe(true);
  });

  it('a log truncated or replaced by a small one is read whole again', async () => {
    const { log, receipts } = await live();
    await writeFile(log, lines(0, 6000));
    expect(textOf(await receipts())).toContain('Earlier output not shown');
    await writeFile(log, 'restarted\n');
    const after = await receipts();
    expect(textOf(after)).toBe('restarted\n');
    expect(after[0]!.payload.outputSource).toMatchObject({ truncated: false, bytes: 10 });
    expect(after[0]!.payload.outputSource).not.toHaveProperty('omittedBytes');
  });
});
