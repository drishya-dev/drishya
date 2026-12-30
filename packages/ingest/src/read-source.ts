// The read of one journal source from its committed cursor: bounded read → adapter parse → seal (privacy) → store.
// Shared by the daemon's thread (any adapter a worker cannot build) and the ingest workers (Claude Code and Codex, #603;
// Antigravity, #611), so both paths are the same code: same slices, same redaction before anything is persisted, same atomic commit of
// observations with their cursor.

import { initialCursor, readJsonl, seal, type Adapter, type RawObservation, type RecordParser } from '@drishya/capture-core';
import type { Observation } from '@drishya/contracts';
import { redactThenCut } from '@drishya/privacy';
import type { SourceRow, Store } from '@drishya/store';

/** Bytes of records sealed and stored before the ingest yields to the daemon's other work. */
export const SLICE_BYTES = 1024 * 1024;
// Scheduling budget only: complete-record commit size and hard limits stay unchanged.
export const RECORD_YIELD_MS = 8;
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;

export interface ReadResult { added: number; gaps: number; more: boolean; missing: boolean; size?: number }

export interface ReadContext {
  store: Store;
  parsers: Map<string, RecordParser>;
  now: () => Date;
  /** Every store write goes through this (the busy-lock retry); it returns what the write returned. */
  write: <T>(operation: string, fn: () => T) => Promise<T>;
  sealedCheckpoint?: (adapter: Adapter, src: SourceRow) => unknown;
  /** Told about what each append stored, after its commit (the worker reports blob references to the daemon). */
  stored?: (observations: Observation[]) => void;
}

/** Cursor control metadata gets the same pre-persistence privacy boundary as observations. */
export function sealedAdapterCheckpoint(adapter: Adapter, source: SourceRow, observedAt: string): unknown {
  if (!adapter.checkpoint) return undefined;
  const value = adapter.checkpoint(source.path);
  if (value === undefined || Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) return undefined;
  const sealed = seal({ raw: { part: 0, kind: 'checkpoint', agentId: source.agentId ?? 'agent:main', payload: { adapterCheckpoint: value } }, recordingId: source.recordingId, adapter: adapter.descriptor, sourceId: source.id, generation: source.cursor.generation, byteOffset: -1, observedAt });
  return (sealed.payload as { adapterCheckpoint?: unknown }).adapterCheckpoint;
}

/** Hands a stateful reader what it saved with a recording's cursors, so it need not read the whole journal again. */
export function restoreCheckpoints(store: Store, adapter: Adapter, recordingId: string): void {
  if (!adapter.restoreCheckpoint) return;
  for (const source of store.getSources(recordingId)) {
    if (source.cursor.adapterCheckpoint !== undefined) adapter.restoreCheckpoint(source.path, source.cursor.adapterCheckpoint);
  }
}

/** Commits sealed observations with the cursor through them, in one transaction; returns how many were new. */
async function append(ctx: ReadContext, src: SourceRow, through: SourceRow['cursor'], sealed: Omit<Observation, 'receivedSequence'>[]): Promise<number> {
  const stored = await ctx.write('append', () => ctx.store.appendObservations(src.recordingId, src.id, through, sealed));
  if (stored.length) ctx.stored?.(stored);
  return stored.length;
}

export function gap(reason: string, bytes: number | undefined, detail: string | undefined, agentId: string | undefined): RawObservation {
  return { part: 0, kind: 'capture.gap', agentId: agentId ?? 'agent:main', payload: { reason, bytes, detail }, availability: 'metadata-only' };
}

export async function readSource(ctx: ReadContext, adapter: Adapter, src: SourceRow, live: boolean, turnBytes: number | undefined, acceptUnterminated = !live): Promise<ReadResult> {
  const readPath = adapter.readPath ? await adapter.readPath(src.path) : src.path;
  const switched = !!adapter.readPath && (src.cursor.readPath ?? src.path) !== readPath && src.cursor.offset > 0;
  if (switched) ctx.parsers.delete(src.id);
  let parser = ctx.parsers.get(src.id);
  if (!parser) {
    parser = adapter.createParser({ recordingId: src.recordingId, sourceId: src.id, sourcePath: src.path, agentId: src.agentId });
    // After a restart, rebuild call correlation from what is already stored.
    if (!switched) parser.prime(ctx.store.observationsOfKinds(src.recordingId, ['tool.call', 'tool.result', 'session.meta', 'turn.start', 'turn.end', ...(adapter.descriptor.id === 'antigravity' ? ['checkpoint', 'artifact.plan'] : [])]).filter((o) => o.source.sourceId === src.id));
    ctx.parsers.set(src.id, parser);
  }
  // A record must fit in one read, or a bounded turn could never get past it.
  const readOpts = turnBytes === undefined ? { acceptUnterminated } : { acceptUnterminated, maxReadBytes: turnBytes, maxRecordBytes: Math.min(MAX_RECORD_BYTES, turnBytes) };
  let cursor = switched ? { ...initialCursor(), generation: src.cursor.generation + 1 } : src.cursor;
  let added = 0;
  let gaps = 0;
  let more = false;
  let size: number | undefined;
  for (let guard = 0; guard < 10_000; guard++) {
    let res;
    try {
      res = await readJsonl(readPath, cursor, readOpts);
      if (adapter.readPath) Object.assign(res.cursor, { readPath });
      if (adapter.checkpoint) res.cursor.adapterCheckpoint = ctx.sealedCheckpoint?.(adapter, src);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { added, gaps, more: false, missing: true };
      throw e;
    }
    size = res.size;
    if (res.reset) {
      // The file was truncated or replaced: a new generation, parsed from scratch.
      parser = adapter.createParser({ recordingId: src.recordingId, sourceId: src.id, sourcePath: src.path, agentId: src.agentId });
      ctx.parsers.set(src.id, parser);
    }
    const observedAt = ctx.now().toISOString();
    // Seal and store one read in slices of about SLICE_BYTES, committing the cursor after
    // each and yielding between them. A whole 4 MiB read sealed and written at once held the
    // daemon thread for 110-150 ms on a large Codex journal (PERF-2), stalling API requests.
    let sealed = [];
    let sliceBytes = 0;
    let yieldedAt = performance.now();
    if (res.reset) sealed.unshift(seal({ raw: gap('source-truncated', undefined, `source ${res.reset}; reading a new generation`, src.agentId), recordingId: src.recordingId, adapter: adapter.descriptor, sourceId: src.id, generation: res.cursor.generation, byteOffset: -1, observedAt }));
    for (let r = 0; r < res.records.length; r++) {
      const rec = res.records[r]!;
      let raws: RawObservation[];
      if (rec.type === 'record') {
        try {
          let supplementalFailure: RawObservation | undefined;
          try { await parser.prepare?.(rec.value); }
          catch { supplementalFailure = gap('unsupported-content', undefined, 'A supplemental harness file could not be read; the journal record was retained.', src.agentId); }
          raws = parser.parse(rec.value);
          if (supplementalFailure) raws.push(supplementalFailure);
        } catch (e) {
          raws = [gap('unsupported-content', rec.bytes, `adapter error: ${e instanceof Error ? redactThenCut(e.message, 120) : 'unknown'}`, src.agentId)];
        }
      } else {
        raws = [gap(rec.type === 'oversized' ? 'oversized-record' : 'malformed-record', rec.bytes, rec.type === 'malformed' ? rec.error : undefined, src.agentId)];
      }
      for (const raw of raws) {
        if (raw.kind === 'capture.gap') gaps++;
        sealed.push(seal({ raw, recordingId: src.recordingId, adapter: adapter.descriptor, sourceId: src.id, generation: res.cursor.generation, byteOffset: rec.offset, observedAt }));
      }
      sliceBytes += rec.bytes;
      const last = r === res.records.length - 1;
      if (!last && sliceBytes < SLICE_BYTES) {
        if (performance.now() - yieldedAt >= RECORD_YIELD_MS) {
          // No transaction is open. Sealed values remain private in this slice;
          // readers see only the prior atomic cursor/data commit. Blob writes
          // happen later in appendObservations, never across this yield.
          await new Promise((ok) => setImmediate(ok));
          yieldedAt = performance.now();
        }
        continue;
      }
      // Records before the last are complete lines, so the slice ends exactly after this one.
      const through = last ? res.cursor : { ...res.cursor, offset: rec.offset + rec.bytes, inOversized: false };
      added += await append(ctx, src, through, sealed);
      sealed = [];
      sliceBytes = 0;
      if (!last) await new Promise((ok) => setImmediate(ok));
      yieldedAt = performance.now();
    }
    // A read with no records still moves the cursor (an oversized line being skipped, a reset).
    if (!res.records.length || sealed.length) added += await append(ctx, src, res.cursor, sealed);
    const progressed = res.cursor.offset !== cursor.offset || res.cursor.generation !== cursor.generation;
    cursor = res.cursor;
    if (turnBytes !== undefined) {
      // One bounded read per turn. A trailing partial line makes no progress, so it never
      // reports `more` and never spins the live loop.
      more = progressed && res.cursor.offset < res.size;
      break;
    }
    if (!progressed || res.cursor.offset >= res.size) break;
    await new Promise((ok) => setImmediate(ok)); // let the API and other recordings run between batches
  }
  if (parser.refresh) {
    const observedAt = ctx.now().toISOString();
    let raws: RawObservation[];
    try { raws = await parser.refresh(); }
    catch { raws = [{ ...gap('unsupported-content', undefined, 'Supplemental harness files could not be refreshed; captured journal history remains available.', src.agentId), recordId: `${src.id}:supplemental-refresh` }]; }
    const sealed = raws.map(raw => {
      if (raw.kind === 'capture.gap') gaps++;
      return seal({ raw, recordingId: src.recordingId, adapter: adapter.descriptor, sourceId: src.id, generation: cursor.generation, byteOffset: -1, observedAt });
    });
    if (sealed.length) added += await append(ctx, src, cursor, sealed);
  }
  return { added, gaps, more, missing: false, size };
}
