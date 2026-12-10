import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Observation } from '@drishya/contracts';
import { Store } from '../src/index.ts';
import { PRIVACY_POLICY_VERSION } from '../../privacy/src/index.ts';
import { orderObservations } from '../../projection/src/reduce.ts';

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-store-'));
  store = new Store(dir);
});

it('finds beyond a source page with bounded locations and single-use immutable cursors', () => {
  const { sha } = store.blobs.put(Array.from({ length: 30_000 }, (_, n) => `line ${n}${n === 22_345 ? ' distant NEEDLE' : ''}`).join('\n'));
  let result = store.blobs.findLines(sha, 'needle')!;
  expect(result.matches).toEqual([]); expect(result.continuation).toBeDefined();
  const used = result.continuation!;
  result = store.blobs.findLines(sha, 'needle', 0, used)!;
  expect(store.blobs.findLines(sha, 'needle', 0, used)?.reason).toBe('continuation-expired');
  result = store.blobs.findLines(sha, 'needle', 0, result.continuation)!;
  expect(result.matches).toEqual([22_345]); expect(result.continuation).toBeUndefined();
});

it('resumes an oversized line without unbounded memory or pretending it was searched completely', () => {
  const { sha } = store.blobs.put('x'.repeat(5 * 1024 * 1024) + '\nneedle after a huge line\n');
  const first = store.blobs.findLines(sha, 'needle')!;
  expect(first.matches).toEqual([]); expect(first.continuation).toBeDefined();
  const next = store.blobs.findLines(sha, 'needle', 0, first.continuation)!;
  expect(next.matches).toEqual([1]); expect(next.skippedLines).toBe(1);
  expect(next.continuation).toBeUndefined();
});

it('bounds match batches and rejects a cursor used for another blob/query', () => {
  const first = store.blobs.put('needle\n'.repeat(120)), second = store.blobs.put('other\n');
  const result = store.blobs.findLines(first.sha, 'needle')!;
  expect(result.matches).toHaveLength(50);
  expect(store.blobs.findLines(second.sha, 'needle', 0, result.continuation)?.available).toBe(false);
  expect(store.blobs.findLines(first.sha, 'other', 0, result.continuation)?.available).toBe(false);
  expect(store.blobs.findLines(first.sha, 'needle', 0, result.continuation)?.matches[0]).toBe(50);
  expect(() => store.blobs.findLines(first.sha, '', 0)).toThrow('Invalid stored search');
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const cursor = { offset: 1, generation: 0, fingerprint: 'f' };
function obs(id: string): Omit<Observation, 'receivedSequence'> {
  return {
    id,
    recordingId: 'rec_a',
    source: { adapterId: 'claude-code', adapterVersion: '0', sourceId: 'src_a', generation: 0, byteOffset: 0, part: 0 },
    observedAt: '2026-10-03T00:00:00Z',
    agentId: 'agent:main',
    kind: 'message.user',
    payload: { text: id },
    privacyPolicyVersion: 'p3',
    redactions: [],
    availability: 'complete',
  };
}
function seed() {
  store.upsertRecording({ id: 'rec_a', adapterId: 'claude-code', harness: 'claude-code', sourcePath: join(dir, 'a.jsonl') });
  store.upsertSource({ id: 'src_a', recordingId: 'rec_a', path: join(dir, 'a.jsonl'), role: 'main', cursor });
}

it('reuses blob references from appended rows read through a separate connection', () => {
  seed();
  const original = 'original output '.repeat(4096);
  const appended = 'appended output '.repeat(4096);
  store.appendObservations('rec_a', 'src_a', cursor, [{ ...obs('first'), kind: 'tool.result', payload: { text: original } }]);
  store.upsertRecording({ id: 'rec_b', adapterId: 'claude-code', harness: 'claude-code', sourcePath: join(dir, 'b.jsonl') });
  const reader = new Store(dir, { readOnly: true });
  try {
    const scope = reader.blobsFor(['rec_a']);
    const first = reader.observations('rec_a')[0]!;
    const firstRef = (first.payload as { text: { $blob: string } }).text;
    expect(scope.captured(firstRef.$blob) === original).toBe(true);

    store.appendObservations('rec_a', 'src_a', cursor, [{ ...obs('second'), kind: 'tool.result', payload: { text: appended } }]);
    const prepare = vi.spyOn(reader.db, 'prepare');
    const sha = reader.withAppendedObservations('rec_a', first.receivedSequence, 1, ([second]) => {
      const { $blob } = (second!.payload as { text: { $blob: string } }).text;
      expect(scope.captured($blob) === appended).toBe(true);
      return $blob;
    });
    expect(prepare).not.toHaveBeenCalledWith(expect.stringContaining('body LIKE ?'));
    expect(scope.captured(sha) === appended).toBe(true);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining('body LIKE ?'));
    const unrelated = reader.withAppendedObservations('rec_a', first.receivedSequence, 1,
      () => reader.blobsFor(['rec_b']).captured(sha));
    expect(unrelated).toBeUndefined();
  } finally {
    reader.close();
  }
});

// B1b (audit A07): a monotonic revision, committed with the data it describes, lets a viewer that
// missed notifications tell exactly which recordings changed.
describe('recording revisions', () => {
  it('recovers a main workspace after title-only metadata without taking a companion root', () => {
    seed();
    store.appendObservations('rec_a', 'src_a', cursor, [
      {...obs('title'),kind:'session.meta',payload:{title:'Named first',titleRank:2}},
      {...obs('child'),kind:'session.meta',agentId:'agent:child',workspaceRoot:'/unrelated',payload:{cwd:'/unrelated'}},
      {...obs('root'),kind:'session.meta',workspaceRoot:'/repo',payload:{cwd:'/repo'}},
    ]);
    expect(store.captureMetadata('rec_a')).toEqual({title:'Named first',workspaceRoot:'/repo'});
  });
  it('keeps late captured titles without reducing the whole recording', () => {
    seed();
    store.appendObservations('rec_a', 'src_a', cursor, [obs('prompt'),
      { ...obs('m1'), kind: 'session.meta', payload: { title: 'Initial', titleRank: 1, cwd: '/repo' } },
      { ...obs('m2'), kind: 'session.meta', payload: { title: 'Named session', titleRank: 2 } },
      { ...obs('m3'), kind: 'session.meta', payload: { title: 'Lower priority', titleRank: 1 } }]);
    expect(store.captureMetadata('rec_a')).toEqual({ title: 'Named session', workspaceRoot: '/repo' });
  });
  it('streams repeatable source-clock order, including missing and backwards timestamps', () => {
    seed();
    const records = [
      { ...obs('o1'), sourceTime: '2026-10-05T12:00:02Z' },
      { ...obs('o2'), sourceTime: '2026-10-05T12:00:01Z' },
      obs('o3'),
      { ...obs('o4'), sourceTime: 'invalid' },
      { ...obs('o5'), source: { ...obs('o5').source, sourceId: 'src_b' } },
      { ...obs('o6'), sourceTime: '2026-10-05T12:00:01.123999Z' },
      { ...obs('o7'), sourceTime: '2026-10-05T12:00:01.123001Z' },
      { ...obs('o8'), sourceTime: '2026-10-05T12:00:01.999999Z' },
    ];
    store.appendObservations('rec_a', 'src_a', cursor, records);
    const expected = orderObservations(store.observations('rec_a'));
    const reader = store.orderedObservations('rec_a');
    expect([...reader]).toEqual(expected);
    store.upsertRecording({ id: 'rec_b', adapterId: 'codex', harness: 'codex', sourcePath: join(dir, 'b.jsonl') });
    store.upsertSource({ id: 'src_b', recordingId: 'rec_b', path: join(dir, 'b.jsonl'), role: 'main', cursor });
    store.appendObservations('rec_b', 'src_b', cursor, [{ ...obs('b1'), recordingId: 'rec_b', sourceTime: '2026-10-05T12:00:01Z' }]);
    expect([...store.orderedObservations(['rec_a', 'rec_b'])]).toEqual(orderObservations([...store.observations('rec_a'), ...store.observations('rec_b')]));
    expect([...reader]).toEqual(expected);
  });
  it('increments once per commit that adds observations, and not for duplicates', () => {
    seed();
    expect(store.getRecording('rec_a')!.revision).toBe(0);
    store.appendObservations('rec_a', 'src_a', cursor, [obs('o1'), obs('o2')]);
    expect(store.getRecording('rec_a')!.revision).toBe(1);
    store.appendObservations('rec_a', 'src_a', cursor, [obs('o1')]); // already stored
    expect(store.getRecording('rec_a')!.revision).toBe(1);
    store.appendObservations('rec_a', 'src_a', cursor, [obs('o3')]);
    expect(store.revisions()).toEqual({ rec_a: 2 });
  });

  it('survives a restart', () => {
    seed();
    store.appendObservations('rec_a', 'src_a', cursor, [obs('o1')]);
    store.close();
    store = new Store(dir);
    expect(store.getRecording('rec_a')!.revision).toBe(1);
  });
  it('backfills the reader clock without changing original source timestamps', () => {
    seed();
    store.appendObservations('rec_a', 'src_a', cursor, [{ ...obs('migration'), sourceTime: '2026-10-05T12:00:01.123999Z' }]);
    const captured = store.observations('rec_a');
    store.db.exec('ALTER TABLE observations DROP COLUMN clock_time');
    store.close(); store = new Store(dir);
    expect([...store.orderedObservations('rec_a')]).toEqual(captured);
    expect(store.db.prepare('SELECT clock_time FROM observations').get()?.clock_time).toBe('2026-10-05T12:00:01.123Z');
  });

  it('adds the column to a store created before revisions existed', () => {
    seed();
    store.db.exec('ALTER TABLE recordings DROP COLUMN revision');
    store.close();
    store = new Store(dir);
    expect(store.getRecording('rec_a')!.revision).toBe(0);
    store.appendObservations('rec_a', 'src_a', cursor, [obs('o1')]);
    expect(store.getRecording('rec_a')!.revision).toBe(1);
  });
});

// B2 (audit A15): artifact text is read in bounded line ranges, without loading and splitting the
// whole blob on every request, and the response says exactly what it returned.
describe('bounded blob reads', () => {
  const same = (text: string, start: number, count: number) => text.split('\n').slice(start, start + count).join('\n');

  it('returns exactly the lines a split would, for edge cases', () => {
    for (const text of ['', 'one', 'one\n', 'a\nb\nc', 'a\r\nb\r\n', 'ünï\ncödé\n✓ done', '\n\n\n']) {
      const { sha } = store.blobs.put(text);
      for (const [start, count] of [[0, 1], [0, 100], [1, 1], [2, 5], [10, 3]] as const) {
        const r = store.blobs.readLines(sha, start, count)!;
        expect(r.text).toBe(same(text, start, count));
        expect(r.totalLines).toBe(text.split('\n').length);
        expect(r.totalBytes).toBe(Buffer.byteLength(text));
      }
    }
  });

  it('reads a later range of a large blob without rescanning it', () => {
    const text = Array.from({ length: 100_000 }, (_, i) => `line ${i} ${'x'.repeat(i % 40)}`).join('\n');
    const { sha } = store.blobs.put(text);
    const first = store.blobs.readLines(sha, 50_000, 3)!; // builds the line index once
    expect(first.text).toBe(same(text, 50_000, 3));
    const before = store.blobs.stats.bytesRead;
    const second = store.blobs.readLines(sha, 90_000, 5)!;
    expect(second.text).toBe(same(text, 90_000, 5));
    expect(second.hasMore).toBe(true);
    const read = store.blobs.stats.bytesRead - before;
    expect(read).toBeLessThanOrEqual(2 * 64 * 1024); // a seek and a chunk or two, not a full read
    expect(read).toBeLessThan(second.totalBytes / 10);
  });

  it('caps one response by bytes and says so', () => {
    const text = Array.from({ length: 1000 }, () => 'y'.repeat(100)).join('\n');
    const { sha } = store.blobs.put(text);
    const r = store.blobs.readLines(sha, 0, 1000, 5000)!;
    expect(r.truncated).toBe(true);
    expect(r.returnedLines).toBeLessThan(1000);
    expect(r.text).toBe(same(text, 0, r.returnedLines));
    expect(r.hasMore).toBe(true);
  });

  it('reports a missing blob as unavailable rather than empty', () => {
    expect(store.blobs.readLines('0'.repeat(64), 0, 10)).toBeUndefined();
  });
});

// P2-A: the reading boundary is local, moves only on an explicit mark, keeps the previous mark
// for undo, and goes with the recording when it is forgotten.
describe('reading boundaries', () => {
  it('migrates either prior version-3 layout without losing the other feature', () => {
    store.db.exec("DROP TABLE reading_boundaries; UPDATE meta SET value='3' WHERE key='schema_version'");
    store.close();
    store = new Store(dir);
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name='reading_boundaries'").get()).toBeDefined();
    store.db.exec("ALTER TABLE observations DROP COLUMN clock_time; UPDATE meta SET value='3' WHERE key='schema_version'");
    store.close();
    store = new Store(dir);
    expect(store.db.prepare('PRAGMA table_info(observations)').all().some((row) => row.name === 'clock_time')).toBe(true);
    expect(store.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value).toBe('5');
  });
  it('stores a mark with its previous value and removes it with the recording', () => {
    seed();
    expect(store.getBoundary('rec_a')).toBeUndefined();
    store.setBoundary('rec_a', 4, 1);
    expect(store.getBoundary('rec_a')).toMatchObject({ sequence: 4, previousSequence: undefined, revision: 1 });
    store.setBoundary('rec_a', 9, 2);
    expect(store.getBoundary('rec_a')).toMatchObject({ sequence: 9, previousSequence: 4, revision: 2 });
    store.deleteRecording('rec_a');
    expect(store.getBoundary('rec_a')).toBeUndefined();
  });
});

// PERF-2: the recordings list asks for policy versions on every poll; the answer is cached and grown
// on append rather than recomputed by scanning every stored body.
describe('policy versions', () => {
  it('grows with appended observations and forgets a deleted recording', () => {
    seed();
    store.appendObservations('rec_a', 'src_a', cursor, [obs('v1')]);
    expect(store.policyVersions('rec_a')).toEqual(['p3']);
    store.appendObservations('rec_a', 'src_a', cursor, [{ ...obs('v2'), privacyPolicyVersion: 'p4' }]);
    expect(store.policyVersions('rec_a').sort()).toEqual(['p3', 'p4']);
    store.appendObservations('rec_a', 'src_a', cursor, [{ ...obs('v2'), privacyPolicyVersion: 'p9' }]); // duplicate id: not stored
    expect(store.policyVersions('rec_a').sort()).toEqual(['p3', 'p4']);
    store.deleteRecording('rec_a');
    expect(store.policyVersions('rec_a')).toEqual([]);
  });
});


it('continues oversized UTF-8 lines without losing original bytes or the final newline', () => {
  const original = 'header\r\n' + '😀दृश्य@'.repeat(180_000) + '\r\nlast sibling\n';
  const {sha} = store.blobs.put(original);
  expect(store.blobs.readLines(sha,0,200)?.truncated).toBe(true);
  let start=0,restored='';
  for(let calls=0;calls<100;calls++) {
    const chunk=store.blobs.readTextChunk(sha,start)!;
    expect(chunk.start).toBe(start);expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(256*1024);
    expect(chunk.text).not.toContain('�');restored+=chunk.text;
    if(!chunk.hasMore)break;
    expect(chunk.next).toBeGreaterThan(start);start=chunk.next;
  }
  expect(restored).toBe(original);
  expect(store.blobs.readTextChunk('invalid',0)).toBeUndefined();
  expect(()=>store.blobs.readTextChunk(sha,-1)).toThrow('Invalid text chunk range');
  expect(()=>store.blobs.readTextChunk(sha,0,1024*1024)).toThrow('Invalid text chunk range');
});

describe('privacy policy upgrade scrub (SEC-2)', () => {
  it('re-redacts existing p3 observations, blobs, previews, titles, caches and FTS index on open without leaving raw bytes on disk', () => {
    const rnd = (n: number, a = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY') => Array.from({ length: n }, (_, i) => a[(i * 7 + 3) % a.length]).join('');
    const pypi = 'py' + 'pi-' + 'AgE' + rnd(70);
    const gl = 'gl' + 'pat-' + rnd(24);
    const sg = 'S' + 'G.' + rnd(22) + '.' + rnd(43);
    const azure = 'AccountKey=' + rnd(64) + '==';
    const bigPayload = 'harmless header\n'.repeat(1200) + `TOKEN=${pypi}\nGITLAB=${gl}\n`;
    const bigPadPrefix = 'A'.repeat(100) + ' ' + pypi;

    seed();
    store.upsertRecording({ id: 'rec_straddle', adapterId: 'claude-code', harness: 'claude-code', sourcePath: join(dir, 's.jsonl') });
    store.upsertSource({ id: 'src_s', recordingId: 'rec_straddle', path: join(dir, 's.jsonl'), role: 'main', cursor });

    store.appendObservations('rec_a', 'src_a', cursor, [
      { ...obs('inline-sec'), payload: { text: `use ${pypi} and ${sg} and ${azure}` } },
      { ...obs('blob-sec'), kind: 'tool.result', payload: { text: bigPayload } },
    ]);
    store.appendObservations('rec_straddle', 'src_s', cursor, [
      { ...obs('s1'), recordingId: 'rec_straddle', payload: { text: bigPadPrefix } },
    ]);
    store.updateRecordingMeta('rec_a', { title: `Setup ${pypi}` });
    store.updateRecordingMeta('rec_straddle', { title: bigPadPrefix.slice(0, 120) });
    store.addBookmark('rec_a', 1, `check ${gl}`);
    store.putProjection('rec_a', 'r39', 2, JSON.stringify({ leak: pypi }));
    store.putGenerated('rec_a', 'k1', { summary: sg });
    store.putGraph('/repo', 'g1', JSON.stringify({ root: '/repo', note: pypi }));
    mkdirSync(join(dir, 'history'), { recursive: true });
    writeFileSync(join(dir, 'history', 'index.db'), pypi);

    const oldBlobRef = (store.observations('rec_a')[1]!.payload as { text: { $blob: string } }).text.$blob;

    // Simulate pre-p4 database state before closing
    store.db.prepare("DELETE FROM meta WHERE key = 'privacy_policy_version'").run();
    store.close();

    // Reopen Store: triggers upgradePrivacyPolicy() automatically
    store = new Store(dir);

    expect(store.policyVersions('rec_a')).toEqual([PRIVACY_POLICY_VERSION]);
    expect(store.policyVersions('rec_straddle')).toEqual([PRIVACY_POLICY_VERSION]);

    const cleanedObs = store.observations('rec_a');
    expect((cleanedObs[0]!.payload as { text: string }).text).toBe('use [REDACTED:pypi-token] and [REDACTED:sendgrid-key] and AccountKey=[REDACTED:azure-storage-key]');
    expect(cleanedObs[0]!.redactions.map((r) => r.rule).sort()).toEqual(['azure-storage-key', 'pypi-token', 'sendgrid-key']);

    const newBlobRef = (cleanedObs[1]!.payload as { text: { $blob: string; preview: string } }).text;
    expect(newBlobRef.$blob).not.toBe(oldBlobRef);
    expect(store.blobs.get(oldBlobRef)).toBeUndefined();
    const cleanedBlob = store.blobs.get(newBlobRef.$blob)!;
    expect(cleanedBlob).toContain('[REDACTED:pypi-token]');
    expect(cleanedBlob).toContain('[REDACTED:gitlab-token]');
    expect(cleanedBlob).not.toContain(pypi);
    expect(cleanedBlob).not.toContain(gl);

    expect(store.getRecording('rec_a')!.title).toBe('Setup [REDACTED:pypi-token]');
    expect(store.getRecording('rec_straddle')!.title).toBe(`${('A'.repeat(100) + ' [REDACTED:pypi-token]').slice(0, 119).trimEnd()}…`);
    expect(store.getProjection('rec_a')).toBeUndefined();
    expect(JSON.stringify(store.getGenerated('rec_a', 'k1'))).not.toContain(sg);
    expect(store.getGraph('/repo')).not.toContain(pypi);
    expect(JSON.stringify(store.bookmarks('rec_a'))).not.toContain(gl);
    expect(store.search('rec_a', pypi)).toEqual([]);
    expect(store.searchLibrary({ q: pypi }).items).toEqual([]);

    // Confirm zero raw secret bytes anywhere under the store directory (SQLite DB, WAL, blobs, history).
    const walkFiles = (root: string): string[] => readdirSync(root, { withFileTypes: true }).flatMap((e) => {
      const full = join(root, e.name);
      return e.isDirectory() ? walkFiles(full) : [full];
    });
    for (const file of walkFiles(dir)) {
      if (statSync(file).size === 0) continue;
      const content = readFileSync(file);
      for (const secret of [pypi, gl, sg, rnd(64)]) {
        expect(content.includes(Buffer.from(secret))).toBe(false);
      }
      expect(content.includes(Buffer.from('py' + 'pi-AgE'))).toBe(false);
    }
  });

  it('adds an ellipsis when clipping long fallback titles at 120 characters', () => {
    store.upsertRecording({ id: 'rec_long', adapterId: 'claude-code', harness: 'claude-code', sourcePath: join(dir, 'long.jsonl') });
    store.upsertSource({ id: 'src_long', recordingId: 'rec_long', path: join(dir, 'long.jsonl'), role: 'main', cursor });
    const text = 'Investigate the long fallback title formatting inside the session details dialog so words truncated past the limit end cleanly with an ellipsis';
    store.appendObservations('rec_long', 'src_long', cursor, [
      { ...obs('obs_long'), recordingId: 'rec_long', payload: { text } },
    ]);
    const meta = store.captureMetadata('rec_long');
    expect(meta.title).toBe(`${text.slice(0, 119).trimEnd()}…`);
    expect(meta.title!.length).toBeLessThanOrEqual(120);
  });
});
