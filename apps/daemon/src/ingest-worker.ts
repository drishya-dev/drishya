// #603: an ingest worker. It reads Claude Code and Codex journal sources from their committed cursors (bounded read, adapter
// parse, seal, append) with its own connection to the store, so the daemon's thread spends none of that time. The code is
// the daemon's own (packages/ingest/src/read-source.ts): the same slices, the same redaction before anything is persisted,
// and the same single transaction for observations with their cursor. Harness journals are only read (constraint 2).
import { parentPort, workerData } from 'node:worker_threads';
import type { Adapter, RecordParser } from '@drishya/capture-core';
import { setDiagnosticSink } from '@drishya/contracts';
import { sanitize } from '@drishya/privacy';
import { retryBusy, Store } from '@drishya/store';
import { claudeAdapter } from '../../../packages/adapter-claude/src/index.ts';
import { codexAdapter } from '../../../packages/adapter-codex/src/index.ts';
import { readSource } from '../../../packages/ingest/src/read-source.ts';
import type { RemoteReadRequest } from '@drishya/ingest';

// What this thread would log (lock waits) goes to the daemon's log through the parent.
setDiagnosticSink({ report: (kind, fields) => parentPort!.postMessage({ event: 'diagnostic', kind, fields }) });

const store = new Store(workerData.dir as string, { migrate: false, busyTimeoutMs: 0 });
const adapters: Record<string, Adapter> = { 'claude-code': claudeAdapter, codex: codexAdapter };
const parsers = new Map<string, RecordParser>();
// This thread may wait; still, a lock is waited for between turns so a reset or a forget is answered meanwhile.
const write = <T>(operation: string, fn: () => T) => retryBusy(operation, fn, { budgetMs: 30_000 });

type Request =
  | { id: number; method: 'read'; args: RemoteReadRequest }
  | { id: number; method: 'reset'; args: { recordingId: string; adapterId: string; sourceIds: string[]; fresh: boolean } }
  | { id: number; method: 'forget'; args: { recordingId: string; sourceIds: string[] } }
  | { id: number; method: 'fail-next-read'; args: { message: string } };

let failNext: string | undefined;

parentPort!.on('message', async (message: Request) => {
  try {
    if (message.method === 'read') {
      const request = message.args;
      const adapter = adapters[request.adapterId];
      if (!adapter) throw new Error(`No built-in reader for ${request.adapterId}`);
      if (failNext) { const reason = failNext; failNext = undefined; throw new Error(reason); }
      const source = store.getSources(request.recordingId).find((row) => row.id === request.sourceId);
      if (!source) throw new Error('This source is no longer part of the recording');
      const observedAt = new Date(request.observedAt);
      const notes = { blobs: new Set<string>(), images: false, versions: new Set<string>() };
      const result = await readSource({
        store, parsers, write, now: () => observedAt,
        stored: (observations) => {
          const n = Store.appendNotes(observations);
          for (const sha of n.blobs) notes.blobs.add(sha);
          for (const version of n.versions) notes.versions.add(version);
          notes.images ||= n.images;
        },
      }, adapter, source, request.live, request.turnBytes, request.acceptUnterminated);
      parentPort!.postMessage({ id: message.id, value: { ...result, notes: { blobs: [...notes.blobs], images: notes.images, versions: [...notes.versions] } } });
    } else if (message.method === 'reset') {
      const { recordingId, adapterId, sourceIds, fresh } = message.args;
      const adapter = adapters[adapterId];
      for (const source of store.getSources(recordingId)) {
        if (!sourceIds.includes(source.id)) continue;
        if (fresh && adapter) parsers.set(source.id, adapter.createParser({ recordingId, sourceId: source.id, sourcePath: source.path, agentId: source.agentId }));
        else parsers.delete(source.id);
      }
      parentPort!.postMessage({ id: message.id, value: null });
    } else if (message.method === 'forget') {
      for (const id of message.args.sourceIds) parsers.delete(id);
      store.forgetCached(message.args.recordingId);
      parentPort!.postMessage({ id: message.id, value: null });
    } else if (message.method === 'fail-next-read') {
      // Fault injection for tests: the next read throws, as a parser bug would.
      failNext = message.args.message;
      parentPort!.postMessage({ id: message.id, value: null });
    } else {
      throw new Error('Unknown ingest request');
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    parentPort!.postMessage({ id: (message as { id: number }).id, error: sanitize(error instanceof Error ? error.message : 'Ingest request failed').value, ...(typeof code === 'string' ? { code } : {}) });
  }
});
