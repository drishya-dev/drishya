// The ingest path: harness journal → bounded read → adapter parse → seal (privacy) → store.
// Capture never waits on presentation: nothing here depends on a viewer being connected.

import { EventEmitter } from 'node:events';
import { createReadStream, watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { claudeAdapter } from '@drishya/adapter-claude';
import { claudeContinuation } from '../../adapter-claude/src/continuation.ts';
import { codexAdapter } from '@drishya/adapter-codex';
import { antigravityAdapter } from '@drishya/adapter-antigravity';
import {
  headRecords,
  initialCursor,
  readJsonl,
  recordingIdFor,
  seal,
  sourceIdFor,
  type Adapter,
  type RawObservation,
  type RecordParser,
} from '@drishya/capture-core';
import type { AdapterDescriptor, CaptureState, DiscoveredSource, Projection, RecordingHealth } from '@drishya/contracts';
import { PRIVACY_POLICY_VERSION, sanitize } from '@drishya/privacy';
import { beginTask, errorFields, reportDiagnostic } from '@drishya/contracts';
import { retryBusy } from '@drishya/store';
import { ProjectionFold, projectionDigest, reduce, REDUCER_VERSION } from '@drishya/projection';
import type { SourceRow, Store } from '@drishya/store';

export { SourceWatch, defaultWatchRoots, type WatchRoot } from './source-watch.ts';
export { buildTail, ChunkedFold, rootsHintFor, TAIL_OBSERVATIONS, TAIL_PROMPTS, type Tail } from './open-fold.ts';

export const defaultAdapters = (): Adapter[] => [claudeAdapter, codexAdapter, antigravityAdapter];

/** Observations a resident fold appends in one go; a bigger backlog is rebuilt in one ordered read instead. */
const FOLD_BATCH = 5000;
/** A resident fold nobody has asked for in this long is released (the next request rebuilds it). */
const FOLD_IDLE_MS = 60_000;
/** At most this many followed recordings keep a folded state resident. */
const FOLD_RESIDENT = 2;

export interface FoldStats { appended: number; rebuilt: number; checked: number; mismatches: number }

export interface ChangeEvent {
  type: 'recording';
  recordingId: string;
  /** The committed revision this notice describes. */
  revision: number;
  observationCount: number;
  added: number;
  live: boolean;
}

/** A recording's capture state changed (B1, audit A05). Separate from `change`: no new data. */
export interface HealthEvent {
  type: 'health';
  recordingId: string;
  health: RecordingHealth;
}

export interface DiscoveryError {
  adapterId: string;
  /** permission-denied, not-found or read-failed. */
  code: string;
  /** Sanitized. */
  message: string;
}

export interface ImportResult {
  recordingId: string;
  added: number;
  gaps: number;
  /** A bounded turn stopped with bytes still unread. */
  more: boolean;
}

export interface SyncOptions {
  /** Read at most this many bytes per source in this turn (and accept records up to this size). */
  turnBytes?: number;
  /** Passive catch-up must not seal a journal record that is still being written. */
  acceptUnterminated?: boolean;
}

export interface IngestorOptions {
  now?: () => Date;
  /** Following with nothing new for this long reads as idle. */
  idleMs?: number;
  /** Bytes one live turn reads per source before yielding to the next tick. */
  liveTurnBytes?: number;
}

/** Bytes of records sealed and stored before the ingest yields to the daemon's other work. */
const SLICE_BYTES = 1024 * 1024;
/**
 * How often a followed journal's size is looked at. A tick is one stat per source and reads only when the
 * size moved, so a short interval costs next to nothing; the interval is the worst-case wait before a new
 * record is read (LIVE-7: 500 ms before, p95 about 460 ms of every step's delay).
 */
const LIVE_POLL_MS = 100;
/** With no viewer nobody is waiting on a step; the file watch still reads at once, so this is only the safety net behind it (500 ms when watches are off). */
const IDLE_POLL_MS = 2000;
/** A followed recording looks for new companion journals (a sub-agent's) about every two seconds. */
const COMPANION_EVERY_TICKS = 20;
// Scheduling budget only: complete-record commit size and hard limits stay unchanged.
const RECORD_YIELD_MS = 8;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const LEGACY_CODEX_RESCAN = 'codex-turn-details-rescan-v1:';
// CONTENT-20: journals imported before #310 never stored the `queued_command` rows (a message typed while the agent was working).
const LEGACY_CLAUDE_QUEUED_RESCAN = 'claude-queued-command-rescan-v1:';
interface LegacyRescanResult { attempted: number; completed: number; unavailable: number; failed: number }

/** What the ingestor remembers about a recording's collection; `health()` derives the state. */
interface HealthRecord {
  phase: 'importing' | 'ok' | 'missing-source' | 'unsupported' | 'failed';
  error?: { code: string; message: string };
  lastReadAt?: string;
  lastChangeAt?: string;
  followSince?: string;
  backlog: boolean;
  sources: RecordingHealth['sources'];
}

interface LiveRun {
  timer: NodeJS.Timeout;
  /** Wakes the tail: a poll tick, a file-watch event or a start. Coalesces like every other wake. */
  wake?: () => void;
  /** The caller named an interval: it is used as given, whoever is watching. */
  explicitMs?: number;
  /** File watches on the followed journals: an append reads at once instead of waiting for the next tick. */
  watchers: Map<string, FSWatcher>;
  /** The turn in flight, if any, so stopping can wait for it instead of racing it. */
  current?: Promise<void>;
}

export class Ingestor extends EventEmitter {
  readonly store: Store;
  readonly adapters: Adapter[];
  private parsers = new Map<string, RecordParser>();
  private locks = new Map<string, Promise<unknown>>();
  private live = new Map<string, LiveRun>();
  private projectionCache = new Map<string, { count: number; projection: Projection }>();
  private workerOwnedRecordings = new Set<string>();
  /**
   * LIVE-7b: a followed recording's folded projection state, kept so an update folds only what is new instead of
   * rebuilding the whole projection. Capture never reads it; it exists only because a viewer asked for the
   * projection, and is released after a quiet minute, when the recording stops being followed, is forgotten, or
   * the process closes. Never more than FOLD_RESIDENT of them.
   */
  private folds = new Map<string, { fold: ProjectionFold; updates: number; timer: NodeJS.Timeout }>();
  /** Developer switch: every Nth incremental update is compared with a full rebuild (DRISHYA_FOLD_CHECK=N). Local only. */
  private foldCheckEvery = Number(process.env.DRISHYA_FOLD_CHECK) > 0 ? Math.floor(Number(process.env.DRISHYA_FOLD_CHECK)) : 0;
  /** Unknown until the server says; the short poll is the safe assumption. */
  private viewerPresent = true;
  private tailWatch = process.env.DRISHYA_TAIL_WATCH !== '0';
  readonly foldStats: FoldStats = { appended: 0, rebuilt: 0, checked: 0, mismatches: 0 };
  private healthRecords = new Map<string, HealthRecord>();
  private lastEmitted = new Map<string, string>();
  private cacheProjection(key: string, count: number, projection: Projection) {
    // Legacy callers may request a complete view; keep only a normal-sized shared workspace.
    // The paged history worker owns long-session reader state, not this capture cache.
    if (count > 10_000 || key.split('\u0000')[0]!.split('+').some(id => this.workerOwnedRecordings.has(id))) { this.projectionCache.delete(key); return; }
    this.projectionCache.delete(key);
    this.projectionCache.set(key, { count, projection });
    while (this.projectionCache.size > 2 || [...this.projectionCache.values()].reduce((sum, entry) => sum + entry.count, 0) > 20_000) this.projectionCache.delete(this.projectionCache.keys().next().value!);
  }
  /** Reader ownership is sticky for this process: explicit full reads still work,
   * but capture must not retain another complete projection for worker-owned evidence. */
  useHistoryWorker(viewId: string): void {
    const ids = [...new Set(viewId.split('+').filter(Boolean))];
    if (!ids.length || ids.length > 16 || ids.some(id => !this.store.getRecording(id))) return;
    for (const id of ids) this.workerOwnedRecordings.add(id);
    for (const key of this.projectionCache.keys()) {
      if (key.split('\u0000')[0]!.split('+').some(id => this.workerOwnedRecordings.has(id))) this.projectionCache.delete(key);
    }
  }

  private closed = false;
  private pendingImports = new Set<{ id: string; cancelled: boolean }>();
  private forgetting = new Set<string>();
  private legacyCodexRescan?: Promise<LegacyRescanResult>;
  private legacyClaudeRescan?: Promise<LegacyRescanResult>;
  private readonly now: () => Date;
  private readonly idleMs: number;
  private readonly liveTurnBytes: number;

  constructor(store: Store, adapters: Adapter[] = defaultAdapters(), opts: IngestorOptions = {}) {
    super();
    this.store = store;
    this.adapters = adapters;
    this.now = opts.now ?? (() => new Date());
    this.idleMs = opts.idleMs ?? 60_000;
    this.liveTurnBytes = opts.liveTurnBytes ?? MAX_RECORD_BYTES;
  }

  get descriptors(): Record<string, AdapterDescriptor> {
    return Object.fromEntries(this.adapters.map((a) => [a.descriptor.id, a.descriptor]));
  }

  adapter(id: string): Adapter {
    const a = this.adapters.find((x) => x.descriptor.id === id);
    if (!a) throw new Error(`unknown adapter ${id}`);
    return a;
  }

  /** Lists harness sessions on this machine, marking the ones already imported. */
  async discover(adapterId?:string): Promise<DiscoveredSource[]> {
    return (await this.discoverReport(adapterId)).sources;
  }

  /**
   * Discovery plus a per-adapter error for any location that could not be read (B1, audit A05):
   * a permission failure must not look like a machine with no sessions.
   */
  private restoreAdapterCheckpoints(adapter: Adapter): void {
    if (!adapter.restoreCheckpoint) return;
    for (const recording of this.store.listRecordings()) {
      if (recording.harness !== adapter.descriptor.harness) continue;
      for (const source of this.store.getSources(recording.id)) {
        if (source.cursor.adapterCheckpoint !== undefined) adapter.restoreCheckpoint(source.path, source.cursor.adapterCheckpoint);
      }
    }
  }

  /** Cursor control metadata gets the same pre-persistence privacy boundary as observations. */
  private sealedAdapterCheckpoint(adapter: Adapter, source: SourceRow): unknown {
    if (!adapter.checkpoint) return undefined;
    const value = adapter.checkpoint(source.path);
    if (value === undefined || Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) return undefined;
    const sealed = seal({ raw: { part: 0, kind: 'checkpoint', agentId: source.agentId ?? 'agent:main', payload: { adapterCheckpoint: value } }, recordingId: source.recordingId, adapter: adapter.descriptor, sourceId: source.id, generation: source.cursor.generation, byteOffset: -1, observedAt: this.now().toISOString() });
    return (sealed.payload as { adapterCheckpoint?: unknown }).adapterCheckpoint;
  }

  async discoverReport(adapterId?:string): Promise<{ sources: DiscoveredSource[]; errors: DiscoveryError[] }> {
    const errors: DiscoveryError[] = [];
    const lists = await Promise.all(
      this.adapters.filter(a=>!adapterId||a.descriptor.id===adapterId).map((a) => {
        this.restoreAdapterCheckpoints(a);
        return a.discover().catch((e: unknown) => {
          errors.push({ adapterId: a.descriptor.id, ...describeError(e) });
          return [] as DiscoveredSource[];
        });
      }),
    );
    const all = lists.flat();
    for (const adapter of this.adapters.filter(a => !adapterId || a.descriptor.id === adapterId)) {
      for (const diagnostic of adapter.diagnostics?.() ?? []) errors.push({ adapterId: adapter.descriptor.id, code: diagnostic.code, message: sanitize(diagnostic.message).value });
    }
    for (const s of all) {
      // Shown in the session list before any import, so it gets the same policy. The path stays
      // exact: it is the import key, and local paths are deliberately visible in the local UI.
      if (s.title !== undefined) s.title = sanitize(s.title).value;
      if (s.cwd !== undefined) s.cwd = sanitize(s.cwd).value;
      const existing = this.existingNativeSource(this.adapter(s.adapterId), s.path);
      if (existing?.sourcePath) s.path = existing.sourcePath;
      const id = existing?.id ?? recordingIdFor(s.adapterId, s.path);
      if (this.store.getRecording(id)) s.importedRecordingId = id;
    }
    return { sources: all.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)), errors };
  }

  /** Picks the adapter whose format matches the file's first records. */
  async sniff(path: string): Promise<Adapter | undefined> {
    const head = await headRecords(path, 128 * 1024, 50);
    return this.adapters.find((a) => a.sniff(head));
  }

  /** Imports (or resumes importing) a journal and its companions. Idempotent. */
  private existingNativeSource(adapter: Adapter, path: string) {
    if (!adapter.identity) return undefined;
    const identity = adapter.identity(path);
    return this.store.listRecordings().find(recording => recording.harness === adapter.descriptor.harness && recording.sourcePath && adapter.identity!(recording.sourcePath) === identity);
  }

  async importSource(adapterId: string, mainPath: string, opts: { title?: string; lineageSeen?: Set<string>; lineageSources?: string[] } & SyncOptions = {}): Promise<ImportResult> {
    const adapter = this.adapter(adapterId);
    this.restoreAdapterCheckpoints(adapter);
    const path = this.existingNativeSource(adapter, resolve(mainPath))?.sourcePath ?? resolve(mainPath);
    const recordingId = recordingIdFor(adapterId, path);
    if (this.closed || this.forgetting.has(recordingId)) throw new Error('Recording import is unavailable while clearing or closing');
    const attempt = { id: recordingId, cancelled: false };
    this.pendingImports.add(attempt);
    try {
      await stat(adapter.readPath ? await adapter.readPath(path) : path); // fail early, before creating a recording
      if (attempt.cancelled || this.closed) throw new Error('Recording import was cancelled by clearing or closing');
      const title = opts.title === undefined ? undefined : sanitize(opts.title).value;
      await this.write('import', () => this.store.upsertRecording({ id: recordingId, adapterId, harness: adapter.descriptor.harness, sourcePath: path, title }));
      await this.write('import', () => this.store.upsertSource({ id: sourceIdFor(path), recordingId, path, role: 'main', cursor: initialCursor() }));
      const r = await this.sync(recordingId, { turnBytes: opts.turnBytes });
      if (attempt.cancelled) throw new Error('Recording import was cancelled by clearing');
      if (adapterId === 'claude-code') await this.refreshLineage(recordingId, opts.lineageSeen ?? new Set(), opts.lineageSources);
      if (attempt.cancelled) throw new Error('Recording import was cancelled by clearing');
      return { recordingId, ...r };
    } finally { this.pendingImports.delete(attempt); }
  }

  /**
   * One background startup pass (CONTENT-21): a Claude recording imported before shared-uuid continuations were recognised has no link.
   * Each recording is checked once (marker per recording); a link, if found, imports the earlier journal like any other ancestor.
   */
  refreshClaudeLineages(): Promise<number> {
    return this.claudeLineagePass ??= (async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      let checked = 0;
      for (const recording of this.store.listRecordings().filter(r => r.harness === 'claude-code')) {
        if (this.closed) break;
        const key = 'claude-shared-lineage-v1:' + recording.id;
        if (this.store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(key)) continue;
        // An exact link is already known; only recordings with no link, an ambiguous or a missing parent are looked at again.
        if (this.store.lineageView(recording.id)?.links.some(link => link.childRecordingId === recording.id && link.status === 'linked')) continue;
        try {
          await this.locked(recording.id, () => this.refreshLineage(recording.id, new Set()));
          await this.write('lineage marker', () => this.store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run(key, '1'));
          checked++;
        } catch { /* a missing journal is retried on a later start */ }
      }
      return checked;
    })();
  }
  private claudeLineagePass?: Promise<number>;

  /** Derived links are read from discovered native files; importing an ancestor never grants current-workspace access. */
  private async refreshLineage(id: string, seen: Set<string>, paths?: string[]): Promise<void> {
    if (seen.has(id) || seen.size >= 16) return;
    seen.add(id);
    const rec = this.store.getRecording(id);
    if (!rec?.sourcePath) return;
    paths ??= (await this.discover('claude-code')).map(source => source.path);
    const link = await claudeContinuation(rec.sourcePath, paths);
    if (!link) return;
    const candidates = link.candidatePaths.map(path => recordingIdFor('claude-code', path));
    const parent = link.parentPath ? recordingIdFor('claude-code', link.parentPath) : undefined;
    await this.write('lineage', () => this.store.putLineage({ childRecordingId: id, parentRecordingId: parent, status: link.status, basis: link.basis, childSourceId: sourceIdFor(rec.sourcePath!), boundaryRecordId: link.boundaryRecordId, logicalParentRecordId: link.logicalParentRecordId, candidateRecordingIds: candidates, sharedMessageRecords: link.sharedMessageRecords }));
    if (parent && link.parentPath && !seen.has(parent)) {
      if (!this.store.getRecording(parent)) await this.importSource('claude-code', link.parentPath, { lineageSeen: seen, lineageSources: paths });
      else await this.refreshLineage(parent, seen, paths);
    }
  }

  /**
   * Reads every source of a recording from its committed cursor. Unbounded unless `turnBytes` is
   * set; live turns are always bounded, and report `more` so the next turn continues.
   */
  sync(recordingId: string, opts: SyncOptions = {}): Promise<{ added: number; gaps: number; more: boolean }> {
    return this.locked(recordingId, () => this.syncUnlocked(recordingId, opts));
  }

  /** Explicit enrichment, serialized with passive capture; every source is still opened read-only. */
  rescan(recordingId: string): Promise<{ added: number; gaps: number; more: boolean }> {
    return this.locked(recordingId, async () => {
      const recording = this.store.getRecording(recordingId);
      if (!recording?.sourcePath) throw new Error('The original journal is unavailable. Captured history remains readable.');
      const row = this.store.db.prepare('SELECT adapter_id AS adapter FROM recordings WHERE id = ?').get(recordingId) as { adapter: string };
      const adapter = this.adapter(row.adapter);
      if (!(await stat(adapter.readPath ? await adapter.readPath(recording.sourcePath) : recording.sourcePath)).isFile()) throw new Error('The original journal is unavailable. Captured history remains readable.');
      for (const source of this.store.getSources(recordingId)) {
        if (!(await stat(source.path).catch(() => undefined))?.isFile()) continue;
        await this.write('rescan rewind', () => this.store.rewindSource(source));
        // Parse from the beginning rather than prime with future calls/settings from the old cursor.
        this.parsers.set(source.id, adapter.createParser({ recordingId, sourceId: source.id, sourcePath: source.path, agentId: source.agentId }));
      }
      const result = await this.syncUnlocked(recordingId, { acceptUnterminated: false });
      if (adapter.descriptor.id === 'claude-code') await this.refreshLineage(recordingId, new Set());
      return result;
    });
  }

  /** One background startup pass; successful native rereads are remembered across restarts. */
  rescanLegacyCodex(): Promise<LegacyRescanResult> {
    // obs_rec_kind(recording_id, kind) bounds this check without loading captured history.
    return this.legacyCodexRescan ??= this.rescanLegacyOnce('codex', LEGACY_CODEX_RESCAN,
      recording => !this.store.db.prepare("SELECT 1 FROM observations WHERE recording_id=? AND kind='turn.detail' LIMIT 1").get(recording.id));
  }

  /**
   * One background startup pass (CONTENT-20). Observations are stored once and a source's cursor only moves forward, so a Claude Code
   * journal imported before the adapter kept `queued_command` rows never gained the person's mid-turn messages. A journal that has
   * none is marked done without a reread; the rest are re-read once (rows already stored are skipped by their stable ids).
   */
  rescanLegacyClaude(): Promise<LegacyRescanResult> {
    return this.legacyClaudeRescan ??= this.rescanLegacyOnce('claude-code', LEGACY_CLAUDE_QUEUED_RESCAN, async recording => {
      for (const source of this.store.getSources(recording.id)) if (await journalMentions(source.path, '"queued_command"')) return true;
      // Nothing to add: remember that, so a large journal is not read again on the next start.
      await this.write('rescan marker', () => this.store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run(LEGACY_CLAUDE_QUEUED_RESCAN + recording.id, '1'));
      return false;
    });
  }

  private async rescanLegacyOnce(harness: 'codex' | 'claude-code', prefix: string, needed: (recording: { id: string }) => boolean | Promise<boolean>): Promise<LegacyRescanResult> {
    const result: LegacyRescanResult = { attempted: 0, completed: 0, unavailable: 0, failed: 0 };
    // Let the listening server return before any native read. Never hold startup on old history.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (this.closed) return result;
    const candidates = this.store.listRecordings().filter(r => r.harness === harness);
    for (const recording of candidates) {
      if (this.closed) break;
      if (!this.store.getRecording(recording.id)) continue;
      const key = prefix + recording.id;
      if (this.store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(key)) continue;
      if (!await needed(recording)) continue;
      result.attempted++;
      try {
        // rescan already owns the recording lock. Do not wrap it in another same-recording lock.
        let scan = await this.rescan(recording.id);
        while (scan.more && !this.closed) {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (this.closed) break;
          scan = await this.sync(recording.id, { acceptUnterminated: false });
        }
        if (!scan.more && this.store.getRecording(recording.id)) {
          const health = this.healthRecords.get(recording.id);
          // readSource can resolve normally after a source disappears. That is not a completed reread.
          if (!health || health.phase !== 'ok' || !health.sources.length || health.sources.some(source => source.state !== 'ok')) {
            result.unavailable++;
            continue;
          }
          await this.write('rescan marker', () => this.store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run(key, '1'));
          result.completed++;
        }
      } catch (error) {
        if (!this.store.getRecording(recording.id)) continue;
        const errno = (error as NodeJS.ErrnoException)?.code;
        const missing = errno === 'ENOENT';
        if (missing) result.unavailable++; else result.failed++;
        this.setHealth(recording.id, {
          phase: missing ? 'missing-source' : 'failed',
          error: { code: missing ? 'missing-source' : errno === 'EACCES' || errno === 'EPERM' ? 'permission-denied' : 'read-failed',
            message: missing ? 'The original journal is unavailable. Captured history remains readable.' : 'The journal could not be enriched. Captured history remains readable.' },
        });
        // No completion marker: a later startup may retry a restored/readable source.
      }
    }
    return result;
  }

  private async syncUnlocked(recordingId: string, opts: SyncOptions): Promise<{ added: number; gaps: number; more: boolean }> {
    const rec = this.store.getRecording(recordingId);
    if (!rec) throw new Error(`no recording ${recordingId}`);
    const adapterId = (this.store.db.prepare('SELECT adapter_id AS a FROM recordings WHERE id = ?').get(recordingId) as { a: string }).a;
    const adapter = this.adapters.find((x) => x.descriptor.id === adapterId);
    if (!adapter) {
      this.setHealth(recordingId, { phase: 'unsupported', error: { code: 'unsupported', message: `This version of Drishya has no reader for ${adapterId} recordings. What was captured still replays.` } });
      return { added: 0, gaps: 0, more: false };
    }
    if (!this.live.has(recordingId) && this.healthRecords.get(recordingId)?.phase !== 'ok') this.setHealth(recordingId, { phase: 'importing' });
    const turnBytes = opts.turnBytes ?? (this.live.has(recordingId) ? this.liveTurnBytes : undefined);
    const done = beginTask(`read ${recordingId}`);

    try {
      // New companion files (e.g. a subagent started since the last read) join the recording.
      this.restoreAdapterCheckpoints(adapter);
      const set = await adapter.sourceSet(rec.sourcePath!);
      for (const c of set.companions) await this.write('companion sources', () => this.store.upsertSource({ id: sourceIdFor(c.path), recordingId, path: c.path, agentId: c.agentId, role: 'companion', cursor: initialCursor() }));

      let added = 0;
      let gaps = 0;
      let more = false;
      let mainMissing = false;
      const sources: RecordingHealth['sources'] = [];
      for (const src of this.store.getSources(recordingId)) {
        const r = await this.readSource(adapter, src, rec.live, turnBytes, opts.acceptUnterminated);
        added += r.added;
        gaps += r.gaps;
        more ||= r.more;
        sources.push({ path: src.path, role: src.role, state: r.missing ? 'missing' : 'ok', bytes: r.size });
        if (r.missing && src.role === 'main') mainMissing = true;
      }
      const at = this.now().toISOString();
      const prev = this.healthRecords.get(recordingId);
      this.setHealth(recordingId, {
        phase: mainMissing ? 'missing-source' : 'ok',
        error: mainMissing ? { code: 'missing-source', message: 'The session journal is no longer at its recorded path. What was already captured still replays.' } : undefined,
        lastReadAt: at,
        lastChangeAt: added ? at : prev?.lastChangeAt,
        backlog: more,
        sources,
      });
      const cur = this.store.getRecording(recordingId)!;
      if (added || (!cur.workspaceRoot && !prev?.lastReadAt)) {
        // Collection must not rebuild/render all prior work just to obtain a list label.
        // These fields are sanitized captured metadata; full reduction is a reader concern.
        {
          const meta = this.store.captureMetadata(recordingId);
          await this.write('recording metadata', () => this.store.updateRecordingMeta(recordingId, {
            ...(meta.title && meta.title !== cur.title ? { title: meta.title } : {}),
            ...(!cur.workspaceRoot && meta.workspaceRoot ? { workspaceRoot: meta.workspaceRoot } : {}),
          }));
        }
      }
      // A completed bulk read no longer needs its SQLite working pages. Keep
      // cache_size unchanged for subsequent work; this asks SQLite to release
      // unused pages rather than retaining the import's native working set.
      if (added && !more && this.store.sourceBytes(recordingId) > 32 * 1024 * 1024) this.store.db.exec('PRAGMA shrink_memory');
      if (added) {
        if (adapterId === 'antigravity') for (const key of this.projectionCache.keys()) {
          if (key.split('\u0000')[0]!.split('+').includes(recordingId)) this.projectionCache.delete(key);
        }
        const ev: ChangeEvent = { type: 'recording', recordingId, revision: cur.revision ?? 0, observationCount: cur.observationCount, added, live: cur.live };
        this.emit('change', ev);
      }
      return { added, gaps, more };
    } catch (e) {
      // A failed read is a visible state with a stable code, never a swallowed error.
      this.setHealth(recordingId, { phase: 'failed', error: describeError(e), lastReadAt: this.now().toISOString() });
      reportDiagnostic('task-failed', { task: 'read', recordingId, adapterId, ...errorFields(e) });
      throw e;
    } finally {
      done();
    }
  }

  private async readSource(adapter: Adapter, src: SourceRow, live: boolean, turnBytes: number | undefined, acceptUnterminated = !live): Promise<{ added: number; gaps: number; more: boolean; missing: boolean; size?: number }> {
    const readPath = adapter.readPath ? await adapter.readPath(src.path) : src.path;
    const switched = !!adapter.readPath && (src.cursor.readPath ?? src.path) !== readPath && src.cursor.offset > 0;
    if (switched) this.parsers.delete(src.id);
    let parser = this.parsers.get(src.id);
    if (!parser) {
      parser = adapter.createParser({ recordingId: src.recordingId, sourceId: src.id, sourcePath: src.path, agentId: src.agentId });
      // After a restart, rebuild call correlation from what is already stored.
      if (!switched) parser.prime(this.store.observationsOfKinds(src.recordingId, ['tool.call', 'tool.result', 'session.meta', 'turn.start', 'turn.end', ...(adapter.descriptor.id === 'antigravity' ? ['checkpoint', 'artifact.plan'] : [])]).filter((o) => o.source.sourceId === src.id));
      this.parsers.set(src.id, parser);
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
        if (adapter.checkpoint) res.cursor.adapterCheckpoint = this.sealedAdapterCheckpoint(adapter, src);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { added, gaps, more: false, missing: true };
        throw e;
      }
      size = res.size;
      if (res.reset) {
        // The file was truncated or replaced: a new generation, parsed from scratch.
        parser = adapter.createParser({ recordingId: src.recordingId, sourceId: src.id, sourcePath: src.path, agentId: src.agentId });
        this.parsers.set(src.id, parser);
      }
      const observedAt = this.now().toISOString();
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
            raws = [gap('unsupported-content', rec.bytes, `adapter error: ${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}`, src.agentId)];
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
        { const batch = sealed; added += (await this.write('append', () => this.store.appendObservations(src.recordingId, src.id, through, batch))).length; }
        sealed = [];
        sliceBytes = 0;
        if (!last) await new Promise((ok) => setImmediate(ok));
        yieldedAt = performance.now();
      }
      // A read with no records still moves the cursor (an oversized line being skipped, a reset).
      if (!res.records.length || sealed.length) { const batch = sealed, through = res.cursor; added += (await this.write('append', () => this.store.appendObservations(src.recordingId, src.id, through, batch))).length; }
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
      const observedAt = this.now().toISOString();
      let raws: RawObservation[];
      try { raws = await parser.refresh(); }
      catch { raws = [{ ...gap('unsupported-content', undefined, 'Supplemental harness files could not be refreshed; captured journal history remains available.', src.agentId), recordId: `${src.id}:supplemental-refresh` }]; }
      const sealed = raws.map(raw => {
        if (raw.kind === 'capture.gap') gaps++;
        return seal({ raw, recordingId: src.recordingId, adapter: adapter.descriptor, sourceId: src.id, generation: cursor.generation, byteOffset: -1, observedAt });
      });
      if (sealed.length) added += (await this.write('append', () => this.store.appendObservations(src.recordingId, src.id, cursor, sealed))).length;
    }
    return { added, gaps, more, missing: false, size };
  }

  // ── capture health ────────────────────────────────────────────────────────

  /** The observer's current state for a recording, derived from its last reads and the clock. */
  health(recordingId: string): RecordingHealth {
    const h = this.healthRecords.get(recordingId);
    const live = this.live.has(recordingId);
    let state: CaptureState;
    switch (h?.phase) {
      case 'importing':
        state = live ? 'following' : 'importing';
        break;
      case 'missing-source':
      case 'unsupported':
      case 'failed':
        state = h.phase;
        break;
      default: {
        if (!live) {
          state = 'stopped';
          break;
        }
        const since = Math.max(Date.parse(h?.lastChangeAt ?? '') || 0, Date.parse(h?.followSince ?? '') || 0);
        state = since && this.now().getTime() - since > this.idleMs ? 'idle' : 'following';
      }
    }
    return {
      state,
      live,
      lastReadAt: h?.lastReadAt,
      lastChangeAt: h?.lastChangeAt,
      backlog: h?.backlog ?? false,
      error: h?.error,
      sources: h?.sources ?? this.store.getSources(recordingId).map((s) => ({ path: s.path, role: s.role, state: 'ok' as const })),
    };
  }

  private setHealth(recordingId: string, patch: Partial<HealthRecord>) {
    const prev = this.healthRecords.get(recordingId) ?? { phase: 'ok' as const, backlog: false, sources: [] };
    const next: HealthRecord = { ...prev, ...patch };
    if ('error' in patch) next.error = patch.error;
    this.healthRecords.set(recordingId, next);
    this.announceHealth(recordingId);
  }

  /** Emits `health` only when the visible state or error changes. */
  private announceHealth(recordingId: string) {
    const health = this.health(recordingId);
    const key = `${health.state}|${health.error?.code ?? ''}`;
    if (this.lastEmitted.get(recordingId) === key) return;
    this.lastEmitted.set(recordingId, key);
    this.emit('health', { type: 'health', recordingId, health } satisfies HealthEvent);
  }

  /** The projection, rebuilt only when observations changed or the reducer version moved. */
  projection(recordingId: string): Projection {
    const count = this.store.countObservations(recordingId);
    const cached = this.projectionCache.get(recordingId);
    if (cached && cached.count === count && cached.projection.reducerVersion === REDUCER_VERSION) return cached.projection;
    const live = this.store.getRecording(recordingId)?.live ?? false;
    let projection: Projection | undefined;
    if (!live) {
      const stored = this.store.getProjection(recordingId);
      if (stored && stored.observationCount === count && stored.reducerVersion === REDUCER_VERSION) projection = JSON.parse(stored.body);
    } else if (count <= 10_000 && this.store.getRecording(recordingId)?.harness !== 'antigravity') {
      // Antigravity replaces a step's receipt in place (same id and sequence), which an append-only fold cannot see: it is rebuilt.
      // A recording the history worker also reads is folded here too: the Files tree, Toolbox and the like ask the
      // worker, but the reader's own projection request lands here and would otherwise rebuild on every update.
      projection = this.foldedProjection(recordingId, count);
    }
    if (!projection) {
      // One ordered read: the reducer reads its input three times, and a database cursor would run its query each time.
      const input = count <= 10_000 ? [...this.store.orderedObservations(recordingId)] : this.store.orderedObservations(recordingId);
      projection = reduce(recordingId, input, this.store.blobsFor([recordingId]), { adapters: this.descriptors, live, ordered: true });
      // A followed recording changes again within a moment; it is stored when it stops being followed.
      if (count <= 10_000 && !live) this.store.putProjection(recordingId, REDUCER_VERSION, count, JSON.stringify(projection));
    }
    const lineage = this.store.lineageView(recordingId);
    if (lineage?.recordingIds.length === 1) projection.lineage = lineage;
    this.cacheProjection(recordingId, count, projection);
    return projection;
  }

  /**
   * The projection of a followed recording from its resident fold: appends the observations stored since the fold's
   * head, or (when ProjectionFold says they would not equal a rebuild, the journal was replaced, or nothing is
   * resident) folds the whole recording once and keeps that.
   */
  private foldedProjection(recordingId: string, count: number): Projection {
    const opts = { adapters: this.descriptors, live: true, ordered: true } as const;
    let entry = this.folds.get(recordingId);
    let fold = entry?.fold;
    let appended = false;
    if (fold) {
      const added = this.store.observations(recordingId, fold.sequenceOf(recordingId), FOLD_BATCH + 1);
      if (added.length <= FOLD_BATCH && fold.observationCount + added.length === count && fold.append(added)) { appended = true; this.foldStats.appended++; }
      else { fold = undefined; this.foldStats.rebuilt++; }
    }
    if (!fold) fold = ProjectionFold.build([recordingId], [...this.store.orderedObservations(recordingId)], this.store.blobsFor([recordingId]), opts);
    entry = this.keepFold(recordingId, fold, appended ? (entry?.updates ?? 0) + 1 : 0);
    let projection = fold.snapshot(true);
    if (appended && this.foldCheckEvery && entry.updates % this.foldCheckEvery === 0) {
      // The runtime check: a full rebuild must hash the same. A mismatch is logged locally, the rebuild is served and the fold replaced.
      this.foldStats.checked++;
      const rebuilt = reduce(recordingId, [...this.store.orderedObservations(recordingId)], this.store.blobsFor([recordingId]), opts);
      if (projectionDigest(rebuilt) !== projectionDigest(projection)) {
        this.foldStats.mismatches++;
        console.warn(`[drishya] fold check: the incremental projection of ${recordingId.slice(0, 12)} differs from a full rebuild at ${count} observations; serving the rebuild`);
        this.dropFold(recordingId);
        projection = rebuilt;
      }
    }
    return projection;
  }

  private keepFold(recordingId: string, fold: ProjectionFold, updates: number) {
    const old = this.folds.get(recordingId);
    if (old) clearTimeout(old.timer);
    this.folds.delete(recordingId);
    const timer = setTimeout(() => this.folds.delete(recordingId), FOLD_IDLE_MS);
    timer.unref();
    const entry = { fold, updates, timer };
    this.folds.set(recordingId, entry);
    while (this.folds.size > FOLD_RESIDENT) this.dropFold(this.folds.keys().next().value!);
    return entry;
  }

  private dropFold(recordingId: string) {
    const entry = this.folds.get(recordingId);
    if (entry) clearTimeout(entry.timer);
    this.folds.delete(recordingId);
  }

  /** Releases every resident fold (nobody is watching, or the process is closing). */
  releaseFolds() {
    for (const id of [...this.folds.keys()]) this.dropFold(id);
  }

  /**
   * Several recordings as one scene, e.g. Claude writing and Codex reviewing the same
   * repository. Ids are namespaced per recording, so the reducer merges them by source time.
   */
  combinedProjection(ids: string[]): Projection {
    const unique = [...new Set(ids)];
    if (unique.length === 1) return this.projection(unique[0]!);
    const roots = unique.map((id) => this.store.getRecording(id)?.workspaceRoot?.replace(/\\/g, '/').replace(/\/+$/, ''));
    const mixedRoots = roots.some((root) => !root) || new Set(roots.map((root) => /^[a-z]:\//i.test(root!) ? root!.toLowerCase() : root)).size !== 1;
    const key = unique.join('+');
    const lineage = this.store.lineageForIds(unique);
    const cacheKey = `${key}\u0000${roots.join('\u0000')}\u0000${JSON.stringify(lineage?.links)}`;
    const count = unique.reduce((s, id) => s + this.store.countObservations(id), 0);
    const cached = this.projectionCache.get(cacheKey);
    if (cached && cached.count === count) return cached.projection;
    const live = unique.some((id) => this.store.getRecording(id)?.live);
    const projection = reduce(lineage?.currentRecordingId ?? key, lineage ? this.store.lineageObservations(lineage) : this.store.orderedObservations(unique), this.store.blobsFor([...unique, ...(lineage?.recordingIds ?? [])]), { adapters: this.descriptors, live, ordered: true, lineage });
    // A combined view spanning worktrees has no single repository root. Its paths remain
    // evidence-backed per source, and the map uses captured paths instead of one checkout.
    if (mixedRoots) projection.workspaceRoot = undefined;
    this.cacheProjection(cacheKey, count, projection);
    return projection;
  }

  // ── live tailing ──────────────────────────────────────────────────────────

  /**
   * Passive tailing by polling file size. Polling, not fs.watch: watch events are unreliable
   * on Windows and network drives, and a 750 ms poll of a few stat calls costs nothing.
   *
   * Ticks coalesce (B1, audit A06): at most one turn runs per recording, and ticks that arrive
   * meanwhile collapse into a single pending wake-up. Each turn reads a bounded number of bytes;
   * a backlog continues on the next pass instead of in one long read.
   */
  startLive(recordingId: string, intervalMs = LIVE_POLL_MS) {
    if (this.live.has(recordingId)) return;
    this.store.updateRecordingMeta(recordingId, { live: true });
    this.projectionCache.delete(recordingId);
    const sizes = new Map<string, number>();
    let tick = 0;
    let pending = false;
    const run: LiveRun = { timer: undefined as unknown as NodeJS.Timeout, watchers: new Map(), ...(intervalMs !== LIVE_POLL_MS ? { explicitMs: intervalMs } : {}) };
    const turns = async () => {
      do {
        pending = false;
        // A tick queued before stopLive/close must not touch a store that is shutting down.
        if (this.closed || this.live.get(recordingId) !== run) return;
        tick++;
        let changed = tick === 1 || tick % COMPANION_EVERY_TICKS === 0 || (this.healthRecords.get(recordingId)?.backlog ?? false); // the first look, then a periodic look for new companions
        for (const s of this.store.getSources(recordingId)) {
          this.watchSource(run, s.path, wake);
          const size = (await stat(s.path).catch(() => undefined))?.size ?? -1;
          if (sizes.get(s.path) !== size) changed = true;
          sizes.set(s.path, size);
        }
        if (!changed || this.closed || this.live.get(recordingId) !== run) continue;
        try {
          if ((await this.sync(recordingId)).more) pending = true;
        } catch {
          // Recorded as `failed` health by sync; the next tick tries again.
        }
      } while (pending && !this.closed && this.live.get(recordingId) === run);
    };
    const wake = () => {
      if (run.current) {
        pending = true;
        return;
      }
      // #603: a turn never rejects. A failure outside sync (a locked or closing store) is logged and shown as this
      // recording's health; the next tick tries again, and no other recording is affected.
      run.current = turns().catch((error: unknown) => {
        reportDiagnostic('task-failed', { task: 'follow', recordingId, ...errorFields(error) });
        if (!this.closed && this.live.get(recordingId) === run) this.setHealth(recordingId, { phase: 'failed', error: describeError(error), lastReadAt: this.now().toISOString() });
      }).finally(() => {
        run.current = undefined;
        if (!this.closed) this.announceHealth(recordingId); // following → idle shows up even without new data
      });
    };
    run.wake = wake;
    this.retime(run);
    this.live.set(recordingId, run);
    // Look at once: what the agent wrote since the last read should not wait for the first tick.
    wake();
    this.setHealth(recordingId, { followSince: this.now().toISOString() });
    this.emit('change', { type: 'recording', recordingId, revision: this.store.getRecording(recordingId)?.revision ?? 0, observationCount: this.store.countObservations(recordingId), added: 0, live: true } satisfies ChangeEvent);
  }

  /** (Re)starts a followed recording's poll at the interval that fits who is watching. */
  private retime(run: LiveRun) {
    clearInterval(run.timer);
    run.timer = setInterval(run.wake!, run.explicitMs ?? (this.viewerPresent ? LIVE_POLL_MS : this.tailWatch ? IDLE_POLL_MS : 500));
    run.timer.unref();
  }

  /** Ends a run's poll and file watches. */
  private endRun(run: LiveRun) {
    clearInterval(run.timer);
    for (const w of run.watchers.values()) w.close();
    run.watchers.clear();
  }

  /**
   * Reading is triggered by a file-watch event as well as by the poll (LIVE-7b). Watches are an accelerator, never
   * the only trigger: some platforms and drives drop events, so the poll still runs. They are read-only handles
   * on the harness's file and are closed with the run.
   */
  private watchSource(run: LiveRun, path: string, wake: () => void) {
    if (!this.tailWatch || run.watchers.has(path)) return;
    try {
      const w = watch(path, { persistent: false }, (event) => {
        if (event === 'rename') { w.close(); run.watchers.delete(path); } // replaced or removed: watched again on a later look
        wake();
      });
      w.on('error', () => { w.close(); run.watchers.delete(path); });
      run.watchers.set(path, w);
    } catch { /* the poll still follows it */ }
  }

  /**
   * Tells the tail whether anyone is looking. With a viewer the poll is the short fallback behind the file
   * watch; with none it relaxes, so an idle daemon costs what it did before LIVE-7. Capture is unaffected.
   */
  setViewerPresent(present: boolean) {
    if (this.viewerPresent === present) return;
    this.viewerPresent = present;
    for (const run of this.live.values()) if (run.wake && run.explicitMs === undefined) this.retime(run);
  }

  async stopLive(recordingId: string) {
    const run = this.live.get(recordingId);
    if (run) this.endRun(run);
    this.live.delete(recordingId);
    this.dropFold(recordingId);
    await run?.current; // let a turn in flight finish rather than overlap the final read (it never rejects)
    await this.write('stop following', () => this.store.updateRecordingMeta(recordingId, { live: false }));
    // Read the final bytes, including an unterminated last line, now that it is complete.
    await this.sync(recordingId).catch(() => undefined); // a failure is recorded as health
    this.projectionCache.delete(recordingId);
    this.announceHealth(recordingId);
    this.emit('change', { type: 'recording', recordingId, revision: this.store.getRecording(recordingId)?.revision ?? 0, observationCount: this.store.countObservations(recordingId), added: 0, live: false } satisfies ChangeEvent);
  }

  /**
   * #603: Retry after a failed import, follow or read. Reads the recording's journals again from their committed cursors
   * until nothing is left (a followed recording reads on its own and is only woken). Other recordings are not touched.
   */
  async retry(recordingId: string): Promise<{ added: number; gaps: number; more: boolean }> {
    if (!this.store.getRecording(recordingId)) throw new Error(`no recording ${recordingId}`);
    const run = this.live.get(recordingId);
    if (run?.wake) {
      run.wake();
      await run.current;
      return { added: 0, gaps: 0, more: this.healthRecords.get(recordingId)?.backlog ?? false };
    }
    const total = { added: 0, gaps: 0, more: false };
    for (let turn = 0; turn < 10_000 && !this.closed; turn++) {
      const r = await this.sync(recordingId, { turnBytes: 16 * 1024 * 1024, acceptUnterminated: false });
      total.added += r.added; total.gaps += r.gaps; total.more = r.more;
      if (!r.more) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return total;
  }

  /** Resolves when the read in flight (if any) has committed; never rejects. A caller that must show fresh data after starting to follow awaits this. */
  async liveTurn(recordingId: string): Promise<void> {
    await this.live.get(recordingId)?.current?.catch(() => undefined);
  }

  isLive(recordingId: string) {
    return this.live.has(recordingId);
  }

  /** Recordings flagged live by an earlier process are not live now; clear the stale flag. */
  resetLiveFlags() {
    for (const r of this.store.listRecordings()) if (r.live && !this.live.has(r.id)) this.store.updateRecordingMeta(r.id, { live: false });
  }

  stopAll() {
    for (const run of this.live.values()) this.endRun(run);
    this.live.clear();
    this.releaseFolds();
  }

  /** Stops tailing and waits for any read in flight, so the store can be closed safely. */
  async close() {
    this.closed = true;
    const running = [...this.live.values()].map((r) => r.current);
    this.stopAll();
    await Promise.allSettled([...running, ...this.locks.values(), this.legacyCodexRescan, this.legacyClaudeRescan, this.claudeLineagePass]);
  }

  /**
   * Stops tailing, waits for any read in flight (audit A08: a queued ingest must not write into a
   * recording being deleted), then deletes its rows and the blobs only it used.
   */
  async forget(recordingId: string): Promise<{ blobsRemoved: number }> {
    this.forgetting.add(recordingId);
    for (const attempt of this.pendingImports) if (attempt.id === recordingId) attempt.cancelled = true;
    try {
      const run = this.live.get(recordingId);
      if (run) this.endRun(run);
      this.live.delete(recordingId);
      await run?.current;
      return await this.locked(recordingId, async () => {
        for (const s of this.store.getSources(recordingId)) this.parsers.delete(s.id);
        for (const key of this.projectionCache.keys()) if (key.split('\u0000')[0]!.split('+').includes(recordingId)) this.projectionCache.delete(key);
        this.workerOwnedRecordings.delete(recordingId);
        this.dropFold(recordingId);
        this.healthRecords.delete(recordingId);
        this.lastEmitted.delete(recordingId);
        return this.store.deleteRecording(recordingId);
      });
    } finally { this.forgetting.delete(recordingId); }
  }

  /** True when any stored observation was sealed under an older privacy policy; re-import to apply the current one. */
  privacyOutdated(recordingId: string): boolean {
    return this.store.policyVersions(recordingId).some((v) => v !== PRIVACY_POLICY_VERSION);
  }

  /**
   * A write from capture's async path (#603): it never waits for a lock inside an event-loop turn. A locked database is
   * tried again between turns, with back-off, and the wait is logged.
   */
  private write<T>(operation: string, fn: () => T): Promise<T> {
    return retryBusy(operation, () => this.store.noWait(fn));
  }

  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(key, next.catch(() => undefined));
    return next;
  }
}

/** A stable code and a sanitized message for an error, for health and discovery reports. */
function describeError(e: unknown): { code: string; message: string } {
  const errno = (e as NodeJS.ErrnoException)?.code;
  const code = errno === 'EACCES' || errno === 'EPERM' ? 'permission-denied' : errno === 'ENOENT' ? 'not-found' : 'read-failed';
  const raw = e instanceof Error ? e.message : String(e);
  return { code, message: sanitize(raw).value.slice(0, 300) };
}

/** Whether a journal holds the text anywhere: a cheap read-only pass that parses nothing. An unreadable journal reports false. */
async function journalMentions(path: string, needle: string): Promise<boolean> {
  try {
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) if (line.includes(needle)) { lines.close(); return true; }
  } catch { /* a missing journal is reported by the rescan itself */ }
  return false;
}

function gap(reason: string, bytes: number | undefined, detail: string | undefined, agentId: string | undefined): RawObservation {
  return { part: 0, kind: 'capture.gap', agentId: agentId ?? 'agent:main', payload: { reason, bytes, detail }, availability: 'metadata-only' };
}
