// Local store: SQLite (WAL) via Node's built-in `node:sqlite`, and a content-addressed blob
// directory for large sanitized text. Only sealed (sanitized) observations reach this module.
//
// Why node:sqlite instead of better-sqlite3: it ships with Node 24, so a clean `npx` install
// needs no native build or prebuilt binary — the risk the engineering plan's clean-install
// gate exists for. It includes FTS5. Draft: it runs on the daemon thread; moving it into a
// dedicated worker is a tracked follow-up (engineering plan §1).

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { antigravityRequest, ANTIGRAVITY_REQUEST_OPEN, isPersonPrompt, isBlobText, isResultRecordedMarker, isUnmatchedCallNotice } from '@drishya/contracts';
import type { BlobText, Observation, RecordingSummary, RedactionNote, SessionLineageLink, SessionLineageView } from '@drishya/contracts';
import { PRIVACY_POLICY_VERSION, SECRET_FIELD_MARKER, SECRET_FIELD_RULE, isSecretFieldKey, isSecretReference, redactText } from '../../privacy/src/index.ts';
import type { LibrarySearchQuery, LibrarySearchPage, SessionSearchHit } from './search-types.ts';
import { recordingStats } from './recording-stats.ts';

// 2: revisions. 3: normalized observation clock. 4: local reading boundaries. 5: reported stats.
export const SCHEMA_VERSION = 5;
const clockTime = (time: string | null | undefined) => time && Number.isFinite(Date.parse(time)) ? new Date(time).toISOString() : null;
/** Strings longer than this move out of the observation into the blob store. */
export const INLINE_LIMIT = 16 * 1024;
const PREVIEW = 2048;
const BLOB_KEY = '$blob';
/** Where a `$blob` key that a journal carried is kept: as captured data, never resolved. */
export const CAPTURED_BLOB_KEY = 'capturedBlobKey';
const BLOB_REF = /"\$blob":"([0-9a-f]{64})"/g;
/** D7 (revised 21 Oct): distinct image bytes one recording may keep. */
const IMAGE_BUDGET = 256 * 1024 * 1024;

export interface StoredCursor {
  /** Optional physical transcript variant; the source path remains the recording identity. */
  readPath?: string;
  offset: number;
  generation: number;
  fingerprint: string;
  inOversized?: boolean;
  /** Sanitized adapter-owned inspection checkpoint; cursor JSON needs no DB migration. */
  adapterCheckpoint?: unknown;
}

export interface SourceRow {
  id: string;
  recordingId: string;
  path: string;
  agentId?: string;
  role: 'main' | 'companion';
  cursor: StoredCursor;
}

/** A slice of a blob's lines, with what a reader needs to know about the whole. */
export interface TextChunk { text: string; start: number; next: number; totalBytes: number; hasMore: boolean }

export interface LineSlice {
  text: string;
  /** Lines in the whole blob, counted as splitting the text on newlines would. */
  totalLines: number;
  totalBytes: number;
  returnedLines: number;
  /** This response was cut at the byte cap before the requested count. */
  truncated: boolean;
  /** Lines exist after the returned ones. */
  hasMore: boolean;
}

interface LineIndex {
  totalLines: number;
  bytes: number;
  /** Byte offset of line k × LINE_STRIDE. */
  offsets: number[];
}

const LINE_STRIDE = 256;
const READ_CHUNK = 64 * 1024;
const MAX_LINE_INDEXES = 128;

import type { BlobSearchResult } from './search-types.ts';
export type { BlobSearchResult } from './search-types.ts';
interface BlobSearchState { sha: string; needle: string; first: number; line: number; position: number; chunks: Buffer[]; length: number; oversized: boolean }

export class BlobStore {
  /** Bytes read from blob files by line reads; tests use it to prove reads are bounded. */
  readonly stats = { bytesRead: 0 };
  private lineIndexes = new Map<string, LineIndex>();
  private searches = new Map<string, BlobSearchState>();
  readonly dir: string;
  private madeDirs = new Set<string>();
  /**
   * Blobs this process has seen stored. A live session's projection is rebuilt on every update and puts the
   * same derived blobs again; asking the filesystem each time cost about a quarter of a rebuild (LIVE-7).
   * Forgotten when a blob is removed; bounded, so a long run cannot grow it without limit.
   */
  private known = new Set<string>();
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  private pathOf(sha: string) {
    return join(this.dir, sha.slice(0, 2), sha);
  }
  // Storage primitives. The base class keeps one file per blob; a subclass may override all five.
  protected exists(sha: string): boolean {
    return existsSync(this.pathOf(sha));
  }
  protected load(sha: string): string | undefined {
    try {
      return readFileSync(this.pathOf(sha), 'utf8');
    } catch {
      return undefined;
    }
  }
  /** Atomic: written to a temp name and renamed, so a reference never points at half a file. */
  protected save(sha: string, buf: Buffer): void {
    const p = this.pathOf(sha), folder = dirname(p);
    if (!this.madeDirs.has(folder)) { mkdirSync(folder, { recursive: true, mode: 0o700 }); this.madeDirs.add(folder); }
    const tmp = `${p}.${randomUUID()}.tmp`;
    writeFileSync(tmp, buf, { mode: 0o600 });
    renameSync(tmp, p);
  }
  protected open(sha: string): BlobReader {
    const fd = openSync(this.pathOf(sha), 'r');
    return { read: (buf, length, position) => readSync(fd, buf, 0, length, position), close: () => closeSync(fd) };
  }
  protected remove(sha: string): void {
    rmSync(this.pathOf(sha), { force: true });
  }
  put(text: string): { sha: string; bytes: number } {
    const buf = Buffer.from(text, 'utf8');
    const sha = createHash('sha256').update(buf).digest('hex');
    if (!this.known.has(sha)) {
      if (!this.exists(sha)) this.save(sha, buf);
      if (this.known.size >= 200_000) this.known.clear();
      this.known.add(sha);
    }
    return { sha, bytes: buf.length };
  }
  get(sha: string): string | undefined {
    if (!/^[0-9a-f]{64}$/.test(sha)) return undefined;
    return this.load(sha);
  }
  has(sha: string): boolean {
    return /^[0-9a-f]{64}$/.test(sha) && this.exists(sha);
  }
  /** UTF-8 aligned byte continuation, including a line longer than the line-reader cap. */
  readTextChunk(sha: string, start = 0, count = 256 * 1024): TextChunk | undefined {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 4 || count > 256 * 1024) throw Error('Invalid text chunk range');
    if (!this.has(sha)) return undefined;
    const totalBytes = this.lineIndex(sha).bytes;
    start = Math.min(start, totalBytes);
    const reader = this.open(sha);
    try {
      const buffer = Buffer.alloc(Math.min(count + 4, totalBytes - start));
      const read = reader.read(buffer, buffer.length, start);
      this.stats.bytesRead += read;
      if (read && (buffer[0]! & 0xc0) === 0x80) throw Error('Text chunk must start at a UTF-8 boundary');
      let end = Math.min(count, read);
      while (end < read && (buffer[end]! & 0xc0) === 0x80) end--;
      const next = start + end;
      return { text: buffer.subarray(0, end).toString('utf8'), start, next, totalBytes, hasMore: next < totalBytes };
    } finally { reader.close(); }
  }

  /**
   * Lines [start, start + count) of a blob, capped at `maxBytes`, without loading the whole file
   * (B2, audit A15). The first read of a blob builds a sparse line index in one streaming pass;
   * later reads seek near their start. Returns undefined when the blob is not stored.
   */
  readLines(sha: string, start: number, count: number, maxBytes = 2 * 1024 * 1024): LineSlice | undefined {
    if (!this.has(sha)) return undefined;
    const index = this.lineIndex(sha);
    const first = Math.min(start, index.totalLines);
    const lines: Buffer[] = [];
    let cur: Buffer[] = [];
    let curLen = 0;
    let taken = 0; // bytes in `lines`, counting the newlines that will join them
    let truncated = false;
    // Stops collecting: either the byte cap (a lone oversized line is cut and reported) or `count`.
    const finishLine = (): boolean => {
      const sep = lines.length ? 1 : 0;
      if (taken + sep + curLen > maxBytes) {
        truncated = true;
        if (!lines.length) lines.push(Buffer.concat(cur).subarray(0, maxBytes));
        return true;
      }
      lines.push(Buffer.concat(cur));
      taken += sep + curLen;
      cur = [];
      curLen = 0;
      return lines.length >= count;
    };
    let line = Math.floor(first / LINE_STRIDE) * LINE_STRIDE;
    let pos = index.offsets[line / LINE_STRIDE] ?? index.bytes;
    let done = count <= 0 || first >= index.totalLines;
    const reader = this.open(sha);
    try {
      const buf = Buffer.alloc(READ_CHUNK);
      while (!done && pos < index.bytes) {
        const n = reader.read(buf, Math.min(READ_CHUNK, index.bytes - pos), pos);
        this.stats.bytesRead += n;
        if (n === 0) break;
        let i = 0;
        while (i < n && !done) {
          const nl = buf.indexOf(0x0a, i);
          const end = nl === -1 || nl >= n ? n : nl;
          if (line >= first) {
            cur.push(Buffer.from(buf.subarray(i, end)));
            curLen += end - i;
            if (curLen > maxBytes && finishLine()) done = true; // a line longer than the whole cap
          }
          if (done || end === n) break; // the line continues into the next chunk
          if (line >= first && finishLine()) done = true;
          line++;
          i = end + 1;
        }
        pos += n;
      }
      // The blob's last line has no newline after it.
      if (!done && line >= first && line < index.totalLines) finishLine();
    } finally {
      reader.close();
    }
    const text = lines.map((l) => l.toString('utf8')).join('\n');
    return { text, totalLines: index.totalLines, totalBytes: index.bytes, returnedLines: lines.length, truncated, hasMore: first + lines.length < index.totalLines };
  }

  /** Literal find over immutable redacted content, resumed by a single-use opaque
   * cursor. Each worker task scans <=4 MiB/10k lines, returns <=50 locations and
   * retains <=256 KiB of one unfinished line in an eight-cursor LRU. */
  findLines(sha: string, query: string, start = 0, continuation?: string): BlobSearchResult | undefined {
    if (!this.has(sha)) return undefined;
    if (!query || query.length > 200 || /[\r\n]/.test(query) || !Number.isSafeInteger(start) || start < 0) throw new RangeError('Invalid stored search');
    const index = this.lineIndex(sha), needle = query.toLowerCase();
    let state = continuation ? this.searches.get(continuation) : undefined;
    if (continuation && (!state || state.sha !== sha || state.needle !== needle)) return { matches: [], totalLines: index.totalLines, scannedThrough: start, skippedLines: 0, available: false, reason: 'continuation-expired' };
    if (continuation) this.searches.delete(continuation);
    if (!state) {
      const first = Math.min(start, index.totalLines), line = Math.floor(first / LINE_STRIDE) * LINE_STRIDE;
      state = { sha, needle, first, line, position: index.offsets[line / LINE_STRIDE] ?? index.bytes, chunks: [], length: 0, oversized: false };
    }
    const cursor = state, matches: number[] = [];
    let scanned = 0, skippedLines = 0, read = 0;
    const finish = () => {
      if (cursor.line >= cursor.first) {
        scanned++;
        if (cursor.oversized) skippedLines++;
        else if (Buffer.concat(cursor.chunks).toString('utf8').toLowerCase().includes(needle)) matches.push(cursor.line);
      }
      cursor.line++; cursor.chunks = []; cursor.length = 0; cursor.oversized = false;
    };
    const reader = this.open(sha);
    try {
      const buffer = Buffer.alloc(READ_CHUNK);
      while (cursor.position < index.bytes && read < 4 * 1024 * 1024 && scanned < 10_000 && matches.length < 50) {
        const base = cursor.position;
        const n = reader.read(buffer, Math.min(buffer.length, index.bytes - base, 4 * 1024 * 1024 - read), base);
        this.stats.bytesRead += n; read += n;
        if (!n) break;
        let offset = 0;
        while (offset < n && scanned < 10_000 && matches.length < 50) {
          const newline = buffer.indexOf(10, offset);
          const end = newline < 0 || newline >= n ? n : newline;
          if (cursor.line >= cursor.first && !cursor.oversized) {
            cursor.length += end - offset;
            if (cursor.length > 256 * 1024) { cursor.oversized = true; cursor.chunks = []; }
            else cursor.chunks.push(Buffer.from(buffer.subarray(offset, end)));
          }
          cursor.position = base + (end === n ? n : end + 1);
          if (end === n) break;
          finish(); offset = end + 1;
        }
      }
      if (cursor.position >= index.bytes && cursor.line < index.totalLines && scanned < 10_000 && matches.length < 50) finish();
    } finally { reader.close(); }
    let next: string | undefined;
    if (cursor.line < index.totalLines) {
      next = randomUUID(); this.searches.set(next, cursor);
      if (this.searches.size > 8) this.searches.delete(this.searches.keys().next().value!);
    }
    return { matches, totalLines: index.totalLines, scannedThrough: cursor.line, continuation: next, skippedLines, available: true };
  }

  private lineIndex(sha: string): LineIndex {
    const cached = this.lineIndexes.get(sha);
    if (cached) {
      this.lineIndexes.delete(sha); // refresh LRU position
      this.lineIndexes.set(sha, cached);
      return cached;
    }
    const offsets = [0]; // offsets[k] = where line k × LINE_STRIDE starts
    let lines = 1;
    let pos = 0;
    const reader = this.open(sha);
    try {
      const buf = Buffer.alloc(READ_CHUNK);
      for (;;) {
        const n = reader.read(buf, READ_CHUNK, pos);
        this.stats.bytesRead += n;
        if (n === 0) break;
        for (let i = buf.indexOf(0x0a, 0); i !== -1 && i < n; i = buf.indexOf(0x0a, i + 1)) {
          lines++; // a newline at byte i starts line `lines - 1` at i + 1
          if ((lines - 1) % LINE_STRIDE === 0) offsets.push(pos + i + 1);
        }
        pos += n;
      }
    } finally {
      reader.close();
    }
    const index = { totalLines: lines, bytes: pos, offsets };
    this.lineIndexes.set(sha, index);
    if (this.lineIndexes.size > MAX_LINE_INDEXES) this.lineIndexes.delete(this.lineIndexes.keys().next().value!);
    return index;
  }

  delete(sha: string) {
    this.lineIndexes.delete(sha);
    this.known.delete(sha);
    if (/^[0-9a-f]{64}$/.test(sha)) this.remove(sha);
  }
}

/**
 * The blobs one selection of recordings may resolve. The store is content addressed, so a hash alone proves
 * nothing about whose text it names: a captured reference resolves only when an observation of one of these
 * recordings holds it. `get` and `put` stay unscoped for text the reducer derives itself.
 */
export class ScopedBlobs {
  private readonly store: Store;
  readonly recordingIds: readonly string[];
  constructor(store: Store, recordingIds: readonly string[]) { this.store = store; this.recordingIds = recordingIds; }
  allows(sha: string): boolean { return this.recordingIds.some((id) => this.store.recordingReferencesBlob(id, sha)); }
  get(sha: string): string | undefined { return this.store.blobs.get(sha); }
  put(text: string): { sha: string; bytes: number } { return this.store.blobs.put(text); }
  /** The text a captured reference names, when this selection holds that reference. */
  captured(sha: string): string | undefined { return this.allows(sha) ? this.store.blobs.get(sha) : undefined; }
  capturedChunk(sha: string, start?: number, count?: number): TextChunk | undefined { return this.allows(sha) ? this.store.blobs.readTextChunk(sha, start, count) : undefined; }
}

/** Positional reads over one stored blob. */
export interface BlobReader { read(buf: Buffer, length: number, position: number): number; close(): void }

/**
 * Derived blobs kept as rows of the caller's own SQLite database instead of one file each.
 * Rebuilding a large history writes thousands of derived artifacts; as files that cost a
 * create and a rename apiece (about 2.7 s for 4,400 on the PERF-2 journal), as rows it is
 * part of the caller's transaction. Same content addressing and line reads as the base class.
 */
export class SqliteBlobStore extends BlobStore {
  private readonly db: DatabaseSync;
  private readonly stmt: { has: StatementSync; get: StatementSync; put: StatementSync; del: StatementSync };
  constructor(db: DatabaseSync, dir: string) {
    super(dir);
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS derived_blob(sha TEXT PRIMARY KEY, body BLOB NOT NULL)');
    this.stmt = {
      has: db.prepare('SELECT 1 AS ok FROM derived_blob WHERE sha = ?'),
      get: db.prepare('SELECT body FROM derived_blob WHERE sha = ?'),
      put: db.prepare('INSERT OR IGNORE INTO derived_blob(sha, body) VALUES (?, ?)'),
      del: db.prepare('DELETE FROM derived_blob WHERE sha = ?'),
    };
  }
  private bytes(sha: string): Buffer | undefined {
    const row = this.stmt.get.get(sha) as { body: Uint8Array } | undefined;
    return row ? Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength) : undefined;
  }
  protected override exists(sha: string): boolean {
    return !!this.stmt.has.get(sha);
  }
  protected override load(sha: string): string | undefined {
    return this.bytes(sha)?.toString('utf8');
  }
  protected override save(sha: string, buf: Buffer): void {
    this.stmt.put.run(sha, buf);
  }
  protected override open(sha: string): BlobReader {
    const body = this.bytes(sha) ?? Buffer.alloc(0);
    return { read: (buf, length, position) => body.copy(buf, 0, position, Math.min(body.length, position + length)), close: () => undefined };
  }
  protected override remove(sha: string): void {
    this.stmt.del.run(sha);
  }
  /** Every stored sha, for sweeping blobs no view references any more. */
  *shas(): Iterable<string> {
    for (const row of this.db.prepare('SELECT sha FROM derived_blob').iterate()) yield String((row as { sha: string }).sha);
  }
}

/** The repeat check of a lineage reader, as plain data (what a checkpoint keeps of it). */
export interface LineageSeen { seen: [string, string[]][]; duplicates: number; differing: number }

export class Store {
  readonly db: DatabaseSync;
  readonly blobs: BlobStore;
  readonly dataDir: string;
  private stmts = new Map<string, StatementSync>();
  private policyCache = new Map<string, Set<string>>();
  private antigravityTitles = new Map<string, { revision: RecordingSummary['revision']; stored: string; display: string }>();
  private readonly isMemory: boolean;

  /**
   * `busyTimeoutMs`: how long a statement waits, synchronously, for another connection's write lock (default 3 s). The
   * daemon's request thread passes a short one and retries asynchronously (`retryBusy`), so a lock held elsewhere never
   * freezes every request (#603). `migrate: false` is for a second connection of a process that already migrated.
   */
  constructor(dataDir: string, opts: { memory?: boolean; readOnly?: boolean; busyTimeoutMs?: number; migrate?: boolean } = {}) {
    this.dataDir = dataDir;
    this.isMemory = !!opts.memory;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // SEC-4: `mode` applies only to a directory this call creates. A folder that already existed (made by hand, restored from a
    // backup, created by an older version under a loose umask) keeps its bits, and the database in it is then readable by every
    // local user. Tighten it; on Windows the profile's access list is what protects the folder and chmod does nothing.
    if (!opts.memory && !opts.readOnly && process.platform !== 'win32') {
      try { chmodSync(dataDir, 0o700); } catch { /* not ours to change (a shared or read-only mount): leave it */ }
    }
    const dbFile = join(dataDir, 'drishya.db');
    // SHIP-16: the folder's 0700 is the real guard, but a data folder that is copied, restored or moved (a backup, `cp -r`, a
    // shared mount) loses it, and SQLite makes the database and its -wal and -shm files under the process umask (0644 on Linux).
    // Create the database 0600 first (SQLite gives its -wal and -shm the same bits) and tighten one that already exists.
    if (!opts.memory && !opts.readOnly && process.platform !== 'win32') {
      try { writeFileSync(dbFile, '', { flag: 'a', mode: 0o600 }); } catch { /* read-only mount: SQLite reports it */ }
      for (const suffix of ['', '-wal', '-shm']) {
        try { chmodSync(dbFile + suffix, 0o600); } catch { /* absent, or not ours to change */ }
      }
    }
    this.db = new DatabaseSync(opts.memory ? ':memory:' : dbFile, { readOnly: opts.readOnly });
    this.blobs = new BlobStore(join(dataDir, 'blobs'));
    const busy = this.busyTimeoutMs = Math.max(0, Math.floor(opts.busyTimeoutMs ?? 3000));
    this.db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busy}; PRAGMA temp_store = FILE; PRAGMA cache_size = -8192;`);
    if (!opts.readOnly) {
      // Retain at most 16 MiB when a checkpointed WAL is reused. Readers may
      // temporarily keep more live frames; never force their snapshot closed.
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 16777216;');
      if (opts.migrate !== false) this.migrate();
    }
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_lineage (
        child TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recordings (
        id TEXT PRIMARY KEY,
        adapter_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        workspace_root TEXT,
        graph_root TEXT,
        source_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        first_source_time TEXT,
        last_source_time TEXT,
        observation_count INTEGER NOT NULL DEFAULT 0,
        live INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        agent_id TEXT,
        role TEXT NOT NULL,
        cursor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observations (
        rowid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        operation_id TEXT,
        source_time TEXT,
        body TEXT NOT NULL,
        UNIQUE(recording_id, seq)
      );
      CREATE INDEX IF NOT EXISTS obs_rec_kind ON observations(recording_id, kind);
      CREATE INDEX IF NOT EXISTS obs_rec_op ON observations(recording_id, operation_id);
      CREATE TABLE IF NOT EXISTS projections (
        recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        reducer_version TEXT NOT NULL,
        observation_count INTEGER NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS graphs (
        root TEXT PRIMARY KEY,
        generation TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS generated (
        recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (recording_id, key)
      );
      CREATE TABLE IF NOT EXISTS reading_boundaries (
        recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        previous_sequence INTEGER,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bookmarks (
        id TEXT PRIMARY KEY,
        recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
        step INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(text, recording_id UNINDEXED, observation_id UNINDEXED, tokenize = 'unicode61');
    `);
    // Stores created before revisions existed (B1b) gain the column; existing rows start at 0.
    const cols = (this.db.prepare('PRAGMA table_info(recordings)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('revision')) this.db.exec('ALTER TABLE recordings ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    const observationCols = (this.db.prepare('PRAGMA table_info(observations)').all() as { name: string }[]).map((column) => column.name);
    if (!observationCols.includes('clock_time')) {
      this.tx(() => {
        this.db.exec('ALTER TABLE observations ADD COLUMN clock_time TEXT');
        const update = this.db.prepare('UPDATE observations SET clock_time=? WHERE rowid=?');
        for (const row of this.db.prepare('SELECT rowid,source_time FROM observations').iterate()) update.run(clockTime(row.source_time as string | null), row.rowid!);
      });
    }
    if (!cols.includes('stats')) {
      this.tx(() => {
        this.db.exec('ALTER TABLE recordings ADD COLUMN stats TEXT');
        // Read only accounting observations through obs_rec_kind, never whole projections/history.
        for (const row of this.db.prepare(`SELECT id FROM recordings WHERE harness IN ('claude-code', 'codex')
          AND EXISTS (SELECT 1 FROM observations WHERE recording_id = recordings.id AND kind IN ('usage', 'turn.detail'))`).iterate()) {
          this.updateRecordingStats(String(row.id));
        }
      });
    }
    this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
    this.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(SCHEMA_VERSION), 'schema_version');
    const storedPolicy = (this.db.prepare("SELECT value FROM meta WHERE key = 'privacy_policy_version'").get() as { value: string } | undefined)?.value;
    if (storedPolicy !== PRIVACY_POLICY_VERSION) this.upgradePrivacyPolicy();
  }

/** Re-runs current redaction rules over stored observations, blobs, previews, derived caches and search index when the policy version changes. */
  private upgradePrivacyPolicy() {
    const hasRows = !!(
      this.db.prepare('SELECT 1 FROM observations LIMIT 1').get() ||
      this.db.prepare('SELECT 1 FROM recordings LIMIT 1').get() ||
      this.db.prepare('SELECT 1 FROM graphs LIMIT 1').get() ||
      this.db.prepare('SELECT 1 FROM generated LIMIT 1').get() ||
      this.db.prepare('SELECT 1 FROM bookmarks LIMIT 1').get()
    );
    if (!hasRows) {
      this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('privacy_policy_version', PRIVACY_POLICY_VERSION);
      return;
    }
    if (!this.isMemory) {
      const historyDb = join(this.dataDir, 'history', 'index.db');
      for (const suffix of ['', '-wal', '-shm']) rmSync(historyDb + suffix, { force: true });
    }
    const blobResults = new Map<string, { sha: string; bytes: number; preview: string; hits: { rule: string; count: number }[] } | null>();
    const replacedOldShas = new Set<string>();
    const modifiedContentRecordings = new Set<string>();
    let anyDbContentChanged = false;

    const mergeNotes = (existing: RedactionNote[], added: RedactionNote[]): RedactionNote[] => {
      if (!added.length) return existing;
      const merged = new Map<string, RedactionNote>();
      for (const n of [...existing, ...added]) {
        const k = `${n.field}\u0000${n.rule}`;
        const cur = merged.get(k);
        if (cur) cur.count += n.count;
        else merged.set(k, { ...n });
      }
      return [...merged.values()];
    };

    const safeRedactedKey = (key: string, taken: Record<string, unknown>, field: string, hits: RedactionNote[]): { key: string; changed: boolean } => {
      const r = redactText(key);
      if (r.text === key && !Object.hasOwn(taken, key)) return { key, changed: false };
      for (const h of r.hits) hits.push({ field, rule: h.rule, count: h.count });
      let candidate = r.text;
      for (let n = 2; Object.hasOwn(taken, candidate); n++) candidate = `${r.text} #${n}`;
      return { key: candidate, changed: candidate !== key };
    };

    const redactStored = (value: unknown, field: string, hits: RedactionNote[], checkBlobs: boolean, secret = false): { value: unknown; changed: boolean } => {
      if (typeof value === 'string') {
        // p6: a value under a secret-named key, whatever it looks like.
        if (secret && !isSecretReference(value)) {
          hits.push({ field, rule: SECRET_FIELD_RULE, count: 1 });
          return { value: SECRET_FIELD_MARKER, changed: true };
        }
        const r = redactText(value);
        if (r.text === value) return { value, changed: false };
        for (const h of r.hits) hits.push({ field, rule: h.rule, count: h.count });
        return { value: r.text, changed: true };
      }
      if (Array.isArray(value)) {
        let changed = false;
        const out = value.map((item, i) => {
          const res = redactStored(item, `${field}[${i}]`, hits, checkBlobs, secret);
          if (res.changed) changed = true;
          return res.value;
        });
        return { value: changed ? out : value, changed };
      }
      if (value && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        if (o.kind === 'captured-image') return { value, changed: false };
        if (checkBlobs && isBlobText(o)) {
          let cached = blobResults.get(o.$blob);
          if (cached === undefined) {
            const raw = this.blobs.get(o.$blob);
            if (raw !== undefined) {
              const r = redactText(raw);
              if (r.text !== raw) {
                const put = this.blobs.put(r.text);
                replacedOldShas.add(o.$blob);
                cached = { sha: put.sha, bytes: put.bytes, preview: r.text.slice(0, PREVIEW), hits: r.hits };
              } else {
                cached = null;
              }
            } else {
              cached = null;
            }
            blobResults.set(o.$blob, cached);
          }
          if (cached) {
            for (const h of cached.hits) hits.push({ field, rule: h.rule, count: h.count });
            return { value: { $blob: cached.sha, bytes: cached.bytes, preview: cached.preview } satisfies BlobText, changed: true };
          }
          const pr = redactText(o.preview);
          if (pr.text !== o.preview) {
            for (const h of pr.hits) hits.push({ field: field ? `${field}.preview` : 'preview', rule: h.rule, count: h.count });
            return { value: { ...o, preview: pr.text }, changed: true };
          }
          return { value, changed: false };
        }
        let changed = false;
        const out: Record<string, unknown> = Object.create(null);
        for (const [k, child] of Object.entries(o)) {
          const tentativeField = field ? `${field}.${k}` : k;
          const rk = safeRedactedKey(k, out, tentativeField, hits);
          const f = field ? `${field}.${rk.key}` : rk.key;
          if (rk.changed) changed = true;
          const rc = redactStored(child, f, hits, checkBlobs, secret || isSecretFieldKey(k));
          if (rc.changed) changed = true;
          out[rk.key] = rc.value;
        }
        return { value: changed ? out : value, changed };
      }
      return { value, changed: false };
    };

    this.tx(() => {
      this.db.exec('DELETE FROM projections');

      const updateRecTitle = this.db.prepare('UPDATE recordings SET title = ?, revision = revision + 1 WHERE id = ?');
      for (const row of this.db.prepare('SELECT id, title FROM recordings').all() as { id: string; title: string }[]) {
        const cleanTitle = redactText(row.title).text;
        if (cleanTitle !== row.title) {
          updateRecTitle.run(cleanTitle, row.id);
          anyDbContentChanged = true;
        }
      }

      const updateBookmark = this.db.prepare('UPDATE bookmarks SET note = ? WHERE id = ?');
      for (const row of this.db.prepare('SELECT id, note FROM bookmarks').all() as { id: string; note: string }[]) {
        const cleanNote = redactText(row.note).text;
        if (cleanNote !== row.note) {
          updateBookmark.run(cleanNote, row.id);
          anyDbContentChanged = true;
        }
      }

      const updateGenerated = this.db.prepare('UPDATE generated SET body = ? WHERE recording_id = ? AND key = ?');
      for (const row of this.db.prepare('SELECT recording_id, key, body FROM generated').all() as { recording_id: string; key: string; body: string }[]) {
        try {
          const parsed = JSON.parse(row.body);
          const res = redactStored(parsed, '', [], false);
          if (res.changed) {
            updateGenerated.run(JSON.stringify(res.value), row.recording_id, row.key);
            anyDbContentChanged = true;
          }
        } catch {
          const clean = redactText(row.body).text;
          if (clean !== row.body) { updateGenerated.run(clean, row.recording_id, row.key); anyDbContentChanged = true; }
        }
      }

      const updateGraph = this.db.prepare('UPDATE graphs SET body = ? WHERE root = ?');
      for (const row of this.db.prepare('SELECT root, body FROM graphs').all() as { root: string; body: string }[]) {
        try {
          const parsed = JSON.parse(row.body);
          const res = redactStored(parsed, '', [], false);
          if (res.changed) {
            updateGraph.run(JSON.stringify(res.value), row.root);
            anyDbContentChanged = true;
          }
        } catch {
          const clean = redactText(row.body).text;
          if (clean !== row.body) { updateGraph.run(clean, row.root); anyDbContentChanged = true; }
        }
      }

      const selectBatch = this.db.prepare('SELECT rowid, recording_id, body FROM observations WHERE rowid > ? ORDER BY rowid LIMIT 500');
      const updateObs = this.db.prepare('UPDATE observations SET body = ? WHERE rowid = ?');
      let lastRowId = 0;
      for (;;) {
        const rows = selectBatch.all(lastRowId) as { rowid: number; recording_id: string; body: string }[];
        if (!rows.length) break;
        for (const row of rows) {
          lastRowId = row.rowid;
          const obs = JSON.parse(row.body) as Observation;
          const newHits: RedactionNote[] = [];
          const pRes = redactStored(obs.payload, '', newHits, true);
          let changed = pRes.changed;
          if (changed) obs.payload = pRes.value as Observation['payload'];
          if (typeof obs.workspaceRoot === 'string') {
            const wr = redactText(obs.workspaceRoot);
            if (wr.text !== obs.workspaceRoot) {
              obs.workspaceRoot = wr.text;
              for (const h of wr.hits) newHits.push({ field: 'workspaceRoot', rule: h.rule, count: h.count });
              changed = true;
            }
          }
          if (newHits.length) obs.redactions = mergeNotes(obs.redactions ?? [], newHits);
          const promotePolicy = obs.privacyPolicyVersion === 'p3';
          if (promotePolicy) obs.privacyPolicyVersion = PRIVACY_POLICY_VERSION;
          if (changed) {
            anyDbContentChanged = true;
            modifiedContentRecordings.add(row.recording_id);
            updateObs.run(JSON.stringify(obs), row.rowid);
          } else if (promotePolicy) {
            updateObs.run(JSON.stringify(obs), row.rowid);
          }
        }
      }

      if (modifiedContentRecordings.size) {
        const delSearch = this.db.prepare('DELETE FROM search WHERE recording_id = ?');
        const insSearch = this.db.prepare('INSERT INTO search(text, recording_id, observation_id) VALUES (?, ?, ?)');
        const recBatch = this.db.prepare('SELECT seq, body FROM observations WHERE recording_id = ? AND seq > ? ORDER BY seq LIMIT 500');
        for (const recId of modifiedContentRecordings) {
          const curRec = this.getRecording(recId);
          if (curRec) {
            const metaTitle = this.captureMetadata(recId).title;
            const cleanMetaTitle = metaTitle ? redactText(metaTitle).text : undefined;
            const redIdx = cleanMetaTitle ? cleanMetaTitle.indexOf('[REDACTED:') : -1;
            if (cleanMetaTitle && redIdx >= 0 && curRec.title.length >= redIdx && curRec.title.slice(0, redIdx) === cleanMetaTitle.slice(0, redIdx) && cleanMetaTitle !== curRec.title) {
              this.db.prepare('UPDATE recordings SET title = ? WHERE id = ?').run(cleanMetaTitle, recId);
            }
          }
          this.db.prepare('UPDATE recordings SET revision = revision + 1 WHERE id = ?').run(recId);
          delSearch.run(recId);
          let lastSeq = -1;
          for (;;) {
            const rows = recBatch.all(recId, lastSeq) as { seq: number; body: string }[];
            if (!rows.length) break;
            for (const r of rows) {
              lastSeq = r.seq;
              const o = JSON.parse(r.body) as Observation;
              const text = searchableText(o);
              if (text) insSearch.run(text, recId, o.id);
            }
          }
        }
      }

      this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('privacy_policy_version', PRIVACY_POLICY_VERSION);
    });

    if (replacedOldShas.size) {
      const stillReferenced = new Set<string>();
      const blobObsBatch = this.db.prepare(`SELECT rowid, body FROM observations WHERE rowid > ? AND body LIKE '%"$blob":"%' ORDER BY rowid LIMIT 500`);
      let lastRowId = 0;
      for (;;) {
        const rows = blobObsBatch.all(lastRowId) as { rowid: number; body: string }[];
        if (!rows.length) break;
        for (const row of rows) {
          lastRowId = row.rowid;
          for (const m of row.body.matchAll(/"\$blob":"([0-9a-f]{64})"/g)) stillReferenced.add(m[1]!);
        }
      }
      for (const oldSha of replacedOldShas) {
        if (!stillReferenced.has(oldSha)) this.blobs.delete(oldSha);
      }
    }

    if (anyDbContentChanged && !this.isMemory) {
      this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    }
    this.policyCache.clear();
    this.blobScopes.clear();
    this.blobMisses.clear();
  }

  private q(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ── recordings ─────────────────────────────────────────────────────────────

  upsertRecording(r: { id: string; adapterId: string; harness: string; sourcePath: string; title?: string; workspaceRoot?: string }) {
    const now = new Date().toISOString();
    this.q(`INSERT INTO recordings(id, adapter_id, harness, title, workspace_root, source_path, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`).run(r.id, r.adapterId, r.harness, r.title ?? '', r.workspaceRoot ?? null, r.sourcePath, now, now);
  }

  updateRecordingMeta(id: string, m: { title?: string; workspaceRoot?: string; graphRoot?: string; live?: boolean; pinned?: boolean }) {
    if (m.title !== undefined) this.q('UPDATE recordings SET title = ? WHERE id = ?').run(m.title, id);
    if (m.graphRoot !== undefined) this.q('UPDATE recordings SET graph_root = ? WHERE id = ?').run(m.graphRoot, id);
    if (m.workspaceRoot !== undefined) this.q('UPDATE recordings SET workspace_root = ? WHERE id = ?').run(m.workspaceRoot, id);
    if (m.live !== undefined) this.q('UPDATE recordings SET live = ? WHERE id = ?').run(m.live ? 1 : 0, id);
    if (m.pinned !== undefined) this.q('UPDATE recordings SET pinned = ? WHERE id = ?').run(m.pinned ? 1 : 0, id);
  }

  listRecordings(): RecordingSummary[] {
    return (this.q('SELECT * FROM recordings ORDER BY COALESCE(last_source_time, updated_at) DESC').all() as any[]).map(row => {
      const recording = rowToRecording(row);
      // Older imports may have cached a prefix of the raw wrapped prompt. The
      // full sealed observations can establish whether that prefix was an envelope.
      if (recording.harness === 'antigravity' && recording.title.startsWith(ANTIGRAVITY_REQUEST_OPEN)) {
        const cached = this.antigravityTitles.get(recording.id);
        if (cached && cached.revision === recording.revision && cached.stored === recording.title) return { ...recording, title: cached.display };
        const title = this.captureMetadata(recording.id).title ?? recording.title;
        // Inventory updates can repeat at the same revision while Home is open.
        this.antigravityTitles.set(recording.id, { revision: recording.revision, stored: recording.title, display: title });
        if (this.antigravityTitles.size > 256) this.antigravityTitles.delete(this.antigravityTitles.keys().next().value!);
        return { ...recording, title };
      }
      return recording;
    });
  }

  /** Current revision of every recording, for reconnecting viewers to compare with what they rendered. */
  revisions(): Record<string, number> {
    return Object.fromEntries((this.q('SELECT id, revision FROM recordings').all() as { id: string; revision: number }[]).map((r) => [r.id, r.revision]));
  }

  getRecording(id: string): RecordingSummary | undefined {
    const r = this.q('SELECT * FROM recordings WHERE id = ?').get(id) as any;
    return r ? rowToRecording(r) : undefined;
  }

  putLineage(link: SessionLineageLink) {
    const body = JSON.stringify(link);
    const old = this.q('SELECT body FROM session_lineage WHERE child=?').get(link.childRecordingId) as { body: string } | undefined;
    if (old?.body === body) return;
    this.q('INSERT INTO session_lineage(child,body) VALUES(?,?) ON CONFLICT(child) DO UPDATE SET body=excluded.body').run(link.childRecordingId, body);
    this.q('UPDATE recordings SET revision=revision+1 WHERE id=?').run(link.childRecordingId);
  }

  /** Exact native-parent chains only. Missing, ambiguous, cyclic and overlong chains never guess. */
  lineageView(currentRecordingId: string): SessionLineageView | undefined {
    const recordingIds: string[] = [], links: SessionLineageLink[] = [], seen = new Set<string>();
    let id: string | undefined = currentRecordingId;
    while (id) {
      if (seen.has(id) || recordingIds.length === 16) {
        return { kind: 'derived', rule: 'claude-native-parent-lineage-v1', currentRecordingId, recordingIds: [currentRecordingId], links: [{ ...links[0]!, status: 'ambiguous', parentRecordingId: undefined }], duplicatePartsOmitted: 0, differingReceiptPartsRetained: 0 };
      }
      seen.add(id); recordingIds.unshift(id);
      const row = this.q('SELECT body FROM session_lineage WHERE child=?').get(id) as { body: string } | undefined;
      if (!row) break;
      const link = JSON.parse(row.body) as SessionLineageLink;
      if (link.status === 'linked' && link.parentRecordingId && !this.getRecording(link.parentRecordingId)) {
        links.push({ ...link, status: 'parent-missing', parentRecordingId: undefined }); break;
      }
      links.push(link);
      id = link.status === 'linked' ? link.parentRecordingId : undefined;
    }
    return links.length ? { kind: 'derived', rule: 'claude-native-parent-lineage-v1', currentRecordingId, recordingIds, links, duplicatePartsOmitted: 0, differingReceiptPartsRetained: 0 } : undefined;
  }

  lineageForIds(ids: string[]): SessionLineageView | undefined {
    const view = this.lineageView(ids.at(-1)!);
    return view && view.recordingIds.join('+') === ids.join('+') ? view : undefined;
  }

  private lineagePartHash(value: unknown): string {
    const canonical = (item: unknown): unknown => {
      if (isBlobText(item)) return this.blobs.get(item.$blob) ?? { missingBlob: item.$blob };
      if (Array.isArray(item)) return item.map(canonical);
      if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)]));
      return item;
    };
    return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
  }

  /** Search stays bounded to candidate hits; never materialize a lineage's full observation bodies. */
  lineageSearch(view: SessionLineageView, query: string, limit = 50): SessionSearchHit[] {
    const hits = view.recordingIds.flatMap(id => this.search(id, query, limit));
    return hits.filter(hit => {
      const owner = view.recordingIds.find(id => !!this.observationById(id, hit.observationId));
      const observation = owner ? this.observationById(owner, hit.observationId) : undefined;
      if (!observation?.source.recordId) return true;
      const hash = this.lineagePartHash(observation.payload);
      for (const prior of view.recordingIds.slice(0, view.recordingIds.indexOf(owner!))) {
        const rows = this.q("SELECT body FROM observations WHERE recording_id=? AND kind=? AND agent_id=? AND json_extract(body,'$.source.recordId')=? AND json_extract(body,'$.source.part')=?").all(prior, observation.kind, observation.agentId, observation.source.recordId, observation.source.part) as { body: string }[];
        if (rows.some(row => this.lineagePartHash((JSON.parse(row.body) as Observation).payload) === hash)) return false;
      }
      return true;
    }).slice(0, limit);
  }

  /**
   * Retains physical IDs/provenance. Equality is of sealed parts, never raw secret-bearing content.
   * PERF-4: read in slices (`read(n)`), so a long fold can yield between them; `lineageObservations` is the same
   * reader pulled to the end. Each part's ordering query runs when the reader reaches it.
   */
  lineageReader(view: SessionLineageView, restored?: LineageSeen): { read(limit: number): Observation[]; filter(added: Observation[]): Observation[]; exportSeen(): LineageSeen; readonly done: boolean } {
    const store = this;
    // PERF-4: a reader restored from a checkpoint continues with the repeat check (and its counters) of the fold it resumes.
    const seen = new Map<string, Set<string>>((restored?.seen ?? []).map(([key, hashes]) => [key, new Set(hashes)]));
    view.duplicatePartsOmitted = restored?.duplicates ?? 0; view.differingReceiptPartsRetained = restored?.differing ?? 0;
    let part = 0;
    let rows: number[] | undefined;
    let at = 0;
    /** Whether a part of the lineage is new, or repeats one already seen (the same sealed content, retained by its first copy). */
    const accept = (observation: Observation): boolean => {
      if (observation.source.recordId && (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(observation.source.recordId) || observation.kind === 'usage' && /^usage:[a-z0-9_-]{1,160}$/i.test(observation.source.recordId))) {
        const key = JSON.stringify([observation.agentId, observation.source.recordId, observation.kind, observation.source.part]);
        const hash = store.lineagePartHash(observation.payload);
        const variants = seen.get(key) ?? new Set<string>();
        if (variants.has(hash)) { view.duplicatePartsOmitted++; return false; }
        if (variants.size && observation.kind === 'usage') view.differingReceiptPartsRetained++;
        variants.add(hash); seen.set(key, variants);
      }
      return true;
    };
    return {
      get done() { return part >= view.recordingIds.length; },
      read(limit: number): Observation[] {
        const out: Observation[] = [];
        while (out.length < limit && part < view.recordingIds.length) {
          rows ??= store.orderedRowIds(view.recordingIds[part]!);
          if (at >= rows.length) { part++; rows = undefined; at = 0; continue; }
          const observation = store.observationByRowId(rows[at++]!);
          if (observation && accept(observation)) out.push(observation);
        }
        return out;
      },
      /** Observations stored after the read (a followed lineage grows at its end), through the same repeat check. */
      filter(added: Observation[]): Observation[] { return added.filter(accept); },
      exportSeen(): LineageSeen { return { seen: [...seen].map(([key, hashes]) => [key, [...hashes]] as [string, string[]]), duplicates: view.duplicatePartsOmitted, differing: view.differingReceiptPartsRetained }; },
    };
  }

  lineageObservations(view: SessionLineageView): Iterable<Observation> {
    const store = this;
    return { *[Symbol.iterator]() {
      const reader = store.lineageReader(view);
      while (!reader.done) yield* reader.read(256);
    } };
  }

  /**
   * Deletes a recording's rows, then the blob files only it referenced. Blobs are shared by
   * content hash, so a file another recording still references stays. Rows go first, in one
   * transaction: a crash before the file sweep leaves an unreferenced blob, never a dangling
   * reference. This removes files; it does not promise forensic erasure of the disk.
   */
  deleteRecording(id: string): { blobsRemoved: number } {
    const candidates = new Set<string>();
    for (const table of ['observations', 'projections']) {
      for (const row of this.db.prepare(`SELECT body FROM ${table} WHERE recording_id = ?`).iterate(id)) {
        for (const m of String(row.body).matchAll(/"(?:\$blob|blob)":"([0-9a-f]{64})"/g)) candidates.add(m[1]!);
      }
    }
    this.tx(() => {
      this.q('DELETE FROM search WHERE recording_id = ?').run(id);
      this.q('DELETE FROM recordings WHERE id = ?').run(id);
    });
    this.policyCache.delete(id);
    this.antigravityTitles.delete(id);
    this.imageBudgets.delete(id);
    this.blobScopes.delete(id);
    this.blobMisses.clear();
    const shared = new Set<string>();
    for (const table of ['observations', 'projections']) {
      for (const row of this.db.prepare(`SELECT body FROM ${table}`).iterate()) {
        for (const m of String(row.body).matchAll(/"(?:\$blob|blob)":"([0-9a-f]{64})"/g)) if (candidates.has(m[1]!)) shared.add(m[1]!);
      }
    }
    let blobsRemoved = 0;
    for (const sha of candidates) {
      if (shared.has(sha)) continue;
      this.blobs.delete(sha);
      blobsRemoved++;
    }
    return { blobsRemoved };
  }

  /**
   * The privacy policy versions a recording's stored observations were sealed under. The recordings
   * list asks this for every recording on every poll; scanning every body each time held the daemon
   * thread ~45 ms per request on a large journal (PERF-2), so the set is computed once and grown as
   * observations are appended. Observations are never rewritten; deleting a recording drops it.
   */
  policyVersions(recordingId: string): string[] {
    let versions = this.policyCache.get(recordingId);
    if (!versions) {
      const rows = this.q(`SELECT DISTINCT json_extract(body, '$.privacyPolicyVersion') AS v FROM observations WHERE recording_id = ?`).all(recordingId) as { v: unknown }[];
      versions = new Set(rows.map((r) => String(r.v ?? 'unknown')));
      this.policyCache.set(recordingId, versions);
    }
    return [...versions];
  }

  // ── sources and cursors ────────────────────────────────────────────────────

  upsertSource(s: SourceRow) {
    this.q(`INSERT INTO sources(id, recording_id, path, agent_id, role, cursor) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING`).run(s.id, s.recordingId, s.path, s.agentId ?? null, s.role, JSON.stringify(s.cursor));
  }

  /** Re-read the same generation: rescan is enrichment, not a new source or rewritten observation. */
  rewindSource(source: SourceRow) {
    const cursor = { ...source.cursor, offset: 0, inOversized: false };
    this.q('UPDATE sources SET cursor = ? WHERE id = ? AND recording_id = ?').run(JSON.stringify(cursor), source.id, source.recordingId);
  }

  getSources(recordingId: string): SourceRow[] {
    return (this.q('SELECT * FROM sources WHERE recording_id = ? ORDER BY role DESC, path').all(recordingId) as any[]).map((r) => ({
      id: r.id,
      recordingId: r.recording_id,
      path: r.path,
      agentId: r.agent_id ?? undefined,
      role: r.role,
      cursor: JSON.parse(r.cursor),
    }));
  }

  findSourceByPath(path: string): SourceRow | undefined {
    const r = this.q('SELECT * FROM sources WHERE path = ?').get(path) as any;
    return r ? { id: r.id, recordingId: r.recording_id, path: r.path, agentId: r.agent_id ?? undefined, role: r.role, cursor: JSON.parse(r.cursor) } : undefined;
  }

  // ── observations ───────────────────────────────────────────────────────────

  /**
   * Appends sealed observations and advances the source cursor in one transaction, so a crash
   * can never record the offset without the observations or the reverse. Duplicates (same
   * stable id) are skipped — re-importing a source adds nothing.
   */
  appendObservations(recordingId: string, sourceId: string, cursor: StoredCursor, obs: Omit<Observation, 'receivedSequence'>[]): Observation[] {
    if (obs.some(o => o.source.adapterId === 'antigravity')) {
      // A call and its recorded result commonly share one ingest batch. Materialize only
      // the latest receipt per ID, avoiding an FTS insert/delete for a provisional gap
      // that was already resolved before this transaction became visible.
      const latest = new Map(obs.filter(o => o.kind === 'checkpoint' && typeof (o.payload as { stepIndex?: unknown }).stepIndex === 'number').map(o => [o.source.recordId, o.source.byteOffset]));
      obs = obs.filter(o => !latest.has(o.source.recordId) || (o.payload as { derived?: unknown }).derived === 'antigravity-unmatched-call-v1' || o.source.byteOffset === latest.get(o.source.recordId));
      const calls = new Set(obs.filter(o => o.kind === 'tool.call').map(o => o.operationId));
      obs = obs.filter(o => (o.payload as { derived?: unknown }).derived !== 'antigravity-unmatched-call-v1' || !latest.has(o.source.recordId) || calls.has(o.operationId));
      obs = [...new Map(obs.map(o => [o.id, o])).values()];
    }
    const stored = this.tx(() => {
      const added: Observation[] = [];
      let inserted = 0;
      let removed = 0;
      let updated = 0;
      // Updates that a running fold cannot apply by itself; a withdrawn missing-result notice is one it can (#591).
      let rewritten = 0;
      let seq = (this.q('SELECT COALESCE(MAX(seq), -1) AS m FROM observations WHERE recording_id = ?').get(recordingId) as { m: number }).m;
      const exists = this.q('SELECT 1 FROM observations WHERE id = ?');
      const ins = this.q('INSERT INTO observations(id, recording_id, seq, kind, agent_id, operation_id, source_time, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      const fts = this.q('INSERT INTO search(text, recording_id, observation_id) VALUES (?, ?, ?)');
      const reconciled = new Set<string>();
      for (const receipt of obs.filter(o => o.source.adapterId === 'antigravity' && o.kind === 'checkpoint' && typeof (o.payload as { stepIndex?: unknown }).stepIndex === 'number' && exists.get(o.id))) {
        const incoming = new Set(obs.filter(o => o.source.recordId === receipt.source.recordId).map(o => o.id));
        const previous = this.q("SELECT id FROM observations WHERE recording_id=? AND json_extract(body, '$.source.sourceId')=? AND json_extract(body, '$.source.recordId')=?")
          .all(recordingId, sourceId, receipt.source.recordId!) as { id: string }[];
        for (const previousPart of previous) if (!incoming.has(previousPart.id)) {
          this.q('DELETE FROM search WHERE observation_id=?').run(previousPart.id);
          this.q('DELETE FROM observations WHERE id=?').run(previousPart.id);
          removed++;
          reconciled.add(receipt.id);
        }
      }
      for (const o of obs) {
        if (exists.get(o.id)) {
          if (o.source.adapterId !== 'antigravity') continue;
          const previous = this.observationById(recordingId, o.id)!;
          const next: Observation = { ...o, payload: this.externalize(o.payload, recordingId) as Observation['payload'], receivedSequence: previous.receivedSequence };
          // Antigravity appends replacement receipts for a step. Preserve its position and
          // stable identity, update the latest materialized receipt, and replace its FTS text.
          const material = (value: Observation) => JSON.stringify([value.kind, value.agentId, value.operationId, value.correlation, value.workspaceRoot, value.sourceTime, value.payload, value.availability, value.redactions]);
          if (material(previous) === material(next) && !reconciled.has(o.id)) continue;
          this.q('UPDATE observations SET kind=?, agent_id=?, operation_id=?, source_time=?, clock_time=?, body=? WHERE id=?')
            .run(next.kind, next.agentId, next.operationId ?? null, next.sourceTime ?? null, clockTime(next.sourceTime), JSON.stringify(next), next.id);
          if (previous.kind !== 'checkpoint' && previous.kind !== 'capture.gap') this.q('DELETE FROM search WHERE observation_id=?').run(next.id);
          const updatedText = searchableText(o);
          if (updatedText) fts.run(updatedText, recordingId, next.id);
          this.q('DELETE FROM projections WHERE recording_id=?').run(recordingId);
          updated++;
          if (!(isUnmatchedCallNotice(previous) && isResultRecordedMarker(next))) rewritten++;
          added.push(next);
          continue;
        }
        seq += 1;
        inserted++;
        const full: Observation = { ...o, payload: this.externalize(o.payload, recordingId) as Observation['payload'], receivedSequence: seq };
        ins.run(full.id, recordingId, seq, full.kind, full.agentId, full.operationId ?? null, full.sourceTime ?? null, JSON.stringify(full));
        this.q('UPDATE observations SET clock_time=? WHERE id=?').run(clockTime(full.sourceTime), full.id);
        const text = searchableText(o);
        if (text) fts.run(text, recordingId, full.id);
        added.push(full);
      }
      this.q('UPDATE sources SET cursor = ? WHERE id = ?').run(JSON.stringify(cursor), sourceId);
      if (added.length) {
        this.noteBlobRefs(recordingId, added);
        if (added.some(o => o.kind === 'turn.detail' || (o.kind === 'usage' && (o.payload as { source?: string }).source === 'claude-cost-state'))) {
          this.updateRecordingStats(recordingId);
        }
        const times = added.map((a) => a.sourceTime).filter(Boolean).sort() as string[];
        // The revision moves in the same transaction as the data, so a reader that sees revision N
        // also sees every observation it counts (audit A07).
        this.q(`UPDATE recordings SET observation_count = observation_count + ?, updated_at = ?, revision = revision + 1,
                first_source_time = COALESCE(MIN(first_source_time, ?), first_source_time, ?),
                last_source_time = CASE WHEN last_source_time IS NULL OR last_source_time < ? THEN ? ELSE last_source_time END
                WHERE id = ?`).run(inserted - removed, new Date().toISOString(), times[0] ?? null, times[0] ?? null, times.at(-1) ?? null, times.at(-1) ?? null, recordingId);
      }
      if (removed > 0 || rewritten > 0) {
        this.q(`INSERT INTO meta(key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`).run(`rewrite_version:${recordingId}`);
      }
      return added;
    });
    // After the commit, so a rolled-back append never leaves a version in the cached set.
    const versions = this.policyCache.get(recordingId);
    if (versions) for (const o of stored) versions.add(String((o as { privacyPolicyVersion?: unknown }).privacyPolicyVersion ?? 'unknown'));
    return stored;
  }

  private updateRecordingStats(recordingId: string) {
    const harness = (this.q('SELECT harness FROM recordings WHERE id = ?').get(recordingId) as { harness: string }).harness;
    if (harness !== 'claude-code' && harness !== 'codex') return;
    const kind = harness === 'claude-code' ? 'usage' : 'turn.detail';
    const rows = this.q(`SELECT json_extract(body, '$.payload') AS payload FROM observations
      WHERE recording_id = ? AND kind = ?
        AND (? = 'codex' OR json_extract(body, '$.payload.source') = 'claude-cost-state')
      ORDER BY json_extract(body, '$.source.sourceId') COLLATE BINARY DESC,
        json_extract(body, '$.source.generation') DESC, json_extract(body, '$.source.byteOffset') DESC,
        json_extract(body, '$.source.part') DESC, id DESC`).iterate(recordingId, kind, harness) as Iterable<{ payload: string }>;
    const stats = recordingStats(harness, rows);
    this.q('UPDATE recordings SET stats = ? WHERE id = ?').run(stats ? JSON.stringify(stats) : null, recordingId);
  }

  observations(recordingId: string, after = -1, limit = 1_000_000): Observation[] {
    return (this.q('SELECT body FROM observations WHERE recording_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(recordingId, after, limit) as { body: string }[]).map((r) => JSON.parse(r.body));
  }

  /** Make the sealed rows' blob references available while the history worker folds this batch. */
  withAppendedObservations<T>(recordingId: string, after: number, limit: number, consume: (rows: Observation[]) => T): T {
    const rows = this.q('SELECT body FROM observations WHERE recording_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(recordingId, after, limit) as { body: string }[];
    const refs = new Set<string>();
    for (const { body } of rows) for (const match of body.matchAll(BLOB_REF)) refs.add(match[1]!);
    const previous = this.appendBlobScope;
    this.appendBlobScope = { recordingId, refs };
    try { return consume(rows.map(({ body }) => JSON.parse(body) as Observation)); }
    finally { this.appendBlobScope = previous; }
  }

  /** Observations of one native tool call, in order (uses the recording/operation index). */
  /** One observation of a recording by its id. */
  observationById(recordingId: string, id: string): Observation | undefined {
    const row = this.q('SELECT body FROM observations WHERE recording_id = ? AND id = ?').get(recordingId, id) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }

  operationObservations(recordingId: string, operationId: string): Observation[] {
    return (this.q('SELECT body FROM observations WHERE recording_id = ? AND operation_id = ? ORDER BY seq').all(recordingId, operationId) as { body: string }[]).map((r) => JSON.parse(r.body));
  }

  /**
   * Row ids of one or several recordings in reading order: the reducer's source-clock carry-forward as one SQL
   * ordering (the heavy part of an ordered read, run once). Split from the row fetch so a long fold can read
   * bodies in slices and yield between them (PERF-4).
   */
  orderedRowIds(recordingId: string | string[]): number[] {
    const ids = typeof recordingId === 'string' ? [recordingId] : [...new Set(recordingId)];
    const marks = ids.map(() => '?').join(',');
    const rank = ids.map((_, i) => `WHEN ? THEN ${i}`).join(' ');
    if (ids.length === 1 && this.getRecording(ids[0]!)?.harness === 'antigravity') {
      // Whole-second source clocks can regress. The harness's step index is authoritative.
      const rows = this.q(`SELECT rowid AS rid FROM observations WHERE recording_id=? ORDER BY
        CASE WHEN json_extract(body, '$.source.recordId') LIKE '%:metadata' THEN -1 ELSE
          CAST(substr(json_extract(body, '$.source.recordId'), instr(json_extract(body, '$.source.recordId'), ':') + 1) AS INTEGER) END, seq`).all(ids[0]!) as { rid: number }[];
      return rows.map((row) => row.rid);
    }
    if (ids.some((id) => this.getRecording(id)?.harness === 'antigravity')) {
      // Mixed-harness views keep each Antigravity journal's native step order. Its
      // derived sort clock is clamped, while captured sourceTime stays unchanged.
      const rows = this.db.prepare(`WITH keyed AS (
        SELECT rowid AS rid, seq, recording_id, clock_time,
          json_extract(body, '$.source.sourceId') AS source_id,
          json_extract(body, '$.source.adapterId') = 'antigravity' AS ag,
          CASE WHEN json_extract(body, '$.source.recordId') LIKE '%:metadata' THEN -1 ELSE
            CAST(substr(json_extract(body, '$.source.recordId'), instr(json_extract(body, '$.source.recordId'), ':') + 1) AS INTEGER) END AS native_step,
          CASE WHEN json_extract(body, '$.payload.derived') IS NULL THEN clock_time END AS native_clock
        FROM observations WHERE recording_id IN (${marks})
      ), timed AS (
        SELECT *, MAX(native_clock) OVER (PARTITION BY recording_id ORDER BY native_step, seq
          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS ag_clock,
          MAX(CASE WHEN clock_time IS NOT NULL THEN seq END) OVER (PARTITION BY recording_id, source_id ORDER BY seq
          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS clock_seq FROM keyed
      ) SELECT timed.rid AS rid FROM timed LEFT JOIN observations clock ON clock.recording_id=timed.recording_id AND clock.seq=timed.clock_seq
      ORDER BY CASE WHEN timed.ag THEN COALESCE(timed.ag_clock, '') ELSE COALESCE(clock.clock_time, '') END,
        CASE WHEN timed.ag THEN timed.native_step ELSE timed.seq END, timed.seq,
        CASE timed.recording_id ${rank} END`).all(...ids, ...ids) as { rid: number }[];
      return rows.map((row) => row.rid);
    }
    // Sort only row ids, then fetch each body by id. Sorting rows that carry their whole JSON
    // body cost a third of a large history's ordered read (PERF-2: 666 -> 450 ms on 26k rows).
    const order = this.db.prepare(`
      WITH timed AS (
        SELECT rowid AS rid, seq, recording_id,
          MAX(CASE WHEN clock_time IS NOT NULL THEN seq END) OVER (
            PARTITION BY recording_id, json_extract(body, '$.source.sourceId') ORDER BY seq
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
          ) AS clock_seq
        FROM observations WHERE recording_id IN (${marks})
      ) SELECT timed.rid AS rid FROM timed LEFT JOIN observations clock
        ON clock.recording_id = timed.recording_id AND clock.seq = timed.clock_seq
      ORDER BY COALESCE(clock.clock_time, ''), timed.seq,
        CASE timed.recording_id ${rank} END
    `).all(...ids, ...ids) as { rid: number }[];
    return order.map((row) => row.rid);
  }

  /** One observation by its row id (as returned by `orderedRowIds`). */
  observationByRowId(rid: number): Observation | undefined {
    const row = this.q('SELECT body FROM observations WHERE rowid = ?').get(rid) as { body: string } | undefined;
    return row ? JSON.parse(row.body) as Observation : undefined;
  }

  /** Repeatable disk-backed ordering matching the reducer's source-clock carry-forward. */
  orderedObservations(recordingId: string | string[]): Iterable<Observation> {
    const store = this;
    return {
      *[Symbol.iterator]() {
        for (const rid of store.orderedRowIds(recordingId)) {
          const observation = store.observationByRowId(rid);
          if (observation) yield observation;
        }
      },
    };
  }

  /**
   * PERF-4: the last `prompts` prompts of a recording's main agent and everything stored after the first of them,
   * by arrival order (one indexed read), capped at `maxObservations` from the end. Not in reading order: the caller
   * orders it. `complete` is true when the recording has no earlier observation at all.
   */
  tailObservations(recordingId: string, prompts: number, maxObservations: number): { observations: Observation[]; complete: boolean } {
    const from = this.q("SELECT seq FROM observations WHERE recording_id = ? AND kind = 'message.user' AND agent_id = 'agent:main' ORDER BY seq DESC LIMIT 1 OFFSET ?").get(recordingId, Math.max(0, prompts - 1)) as { seq: number } | undefined;
    const count = this.q('SELECT COUNT(*) AS n FROM observations WHERE recording_id = ?').get(recordingId) as { n: number };
    let start = from?.seq ?? -1;
    const after = this.q('SELECT COUNT(*) AS n FROM observations WHERE recording_id = ? AND seq >= ?').get(recordingId, start) as { n: number };
    if (after.n > maxObservations) {
      const cut = this.q('SELECT seq FROM observations WHERE recording_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?').get(recordingId, maxObservations - 1) as { seq: number } | undefined;
      if (cut) start = Math.max(start, cut.seq);
    }
    const rows = this.q('SELECT body FROM observations WHERE recording_id = ? AND seq >= ? ORDER BY seq').all(recordingId, start) as { body: string }[];
    return { observations: rows.map((r) => JSON.parse(r.body) as Observation), complete: rows.length === count.n };
  }

  /**
   * PERF-4: what a reducer that starts mid-recording still needs from the beginning to state the same identity as
   * the full fold: every `session.meta` observation (workspace root, branch, title, model and agent facts are set
   * there, in order) and, when `firstPrompt` is set, the main agent's first prompt (the title when none was named).
   * Arrival order. Indexed by recording and kind; a few percent of a recording.
   */
  preludeObservations(recordingId: string, firstPrompt: boolean): Observation[] {
    const rows = this.q("SELECT body FROM observations WHERE recording_id = ? AND kind = 'session.meta' ORDER BY seq").all(recordingId) as { body: string }[];
    const out = rows.map((r) => JSON.parse(r.body) as Observation);
    if (firstPrompt) {
      const prompt = this.q("SELECT body FROM observations WHERE recording_id = ? AND kind = 'message.user' AND agent_id = 'agent:main' ORDER BY seq LIMIT 1").get(recordingId) as { body: string } | undefined;
      if (prompt) out.push(JSON.parse(prompt.body) as Observation);
    }
    return out.sort((a, b) => a.receivedSequence - b.receivedSequence);
  }

  /**
   * Workspace-root evidence of a recording, without reading its observations into JavaScript: the first root by
   * arrival order (what the reducer takes as the recording's base) and every distinct root, working directory and
   * operation directory (what decides path namespacing). One scan of the stored rows.
   */
  rootEvidence(recordingId: string): { first?: string; all: string[] } {
    const first = this.q(`SELECT COALESCE(NULLIF(json_extract(body,'$.workspaceRoot'),''), CASE WHEN kind='session.meta' THEN NULLIF(json_extract(body,'$.payload.cwd'),'') END) AS r
      FROM observations WHERE recording_id = ? AND r IS NOT NULL ORDER BY seq LIMIT 1`).get(recordingId) as { r?: unknown } | undefined;
    const rows = this.q(`SELECT DISTINCT json_extract(body,'$.workspaceRoot') AS a, json_extract(body,'$.payload.cwd') AS b, json_extract(body,'$.payload.intent.cwd') AS c
      FROM observations WHERE recording_id = ?`).all(recordingId) as { a: unknown; b: unknown; c: unknown }[];
    const all = new Set<string>();
    for (const row of rows) for (const value of [row.a, row.b, row.c]) if (typeof value === 'string' && value) all.add(value);
    return { ...(typeof first?.r === 'string' ? { first: first.r } : {}), all: [...all] };
  }

  observationsOfKinds(recordingId: string, kinds: string[]): Observation[] {
    const marks = kinds.map(() => '?').join(',');
    return (this.db.prepare(`SELECT body FROM observations WHERE recording_id = ? AND kind IN (${marks}) ORDER BY seq`).all(recordingId, ...kinds) as { body: string }[]).map((r) => JSON.parse(r.body));
  }

  /** Every distinct working directory a recording's observations captured, e.g. for export masking. */
  workspaceRoots(recordingId: string): string[] {
    const rows = this.q(`SELECT DISTINCT json_extract(body, '$.workspaceRoot') AS r FROM observations WHERE recording_id = ?
                         UNION SELECT DISTINCT json_extract(body, '$.payload.cwd') FROM observations WHERE recording_id = ?
                         UNION SELECT DISTINCT json_extract(body, '$.payload.intent.cwd') FROM observations WHERE recording_id = ?
                         UNION SELECT DISTINCT extra.value FROM observations o, json_each(o.body, '$.payload.additionalRoots') extra
                           WHERE o.recording_id=? AND o.kind='session.meta' AND json_extract(o.body, '$.source.adapterId')='antigravity'`).all(recordingId, recordingId, recordingId, recordingId) as { r: unknown }[];
    return rows.map((x) => x.r).filter((r): r is string => typeof r === 'string' && r.length > 0);
  }

  /** The highest arrival sequence stored for a recording (-1 when it has none). */
  lastSequence(recordingId: string): number {
    return Number((this.q('SELECT COALESCE(MAX(seq), -1) AS m FROM observations WHERE recording_id = ?').get(recordingId) as { m: number }).m);
  }

  countObservations(recordingId: string): number {
    return (this.q('SELECT COUNT(*) AS n FROM observations WHERE recording_id = ?').get(recordingId) as { n: number }).n;
  }

  /** Monotonic counter bumped whenever existing rows in SQLite are modified in place or removed (e.g. Antigravity receipt replacement). */
  /** Which of these observations now hold the marker that replaces a missing-result notice (#591). */
  recordedResults(recordingId: string, ids: string[]): string[] {
    const rows = this.q("SELECT o.id AS id FROM json_each(?) j JOIN observations o ON o.id = j.value WHERE o.recording_id = ? AND o.kind = 'checkpoint'").all(JSON.stringify(ids), recordingId) as { id: string }[];
    return rows.map((row) => row.id);
  }

  rewriteVersion(recordingId: string): number {
    const row = this.q('SELECT value FROM meta WHERE key = ?').get(`rewrite_version:${recordingId}`) as { value: string } | undefined;
    return row ? Number(row.value) || 0 : 0;
  }
  sourceBytes(recordingId: string): number {
    return Number(this.q("SELECT COALESCE(SUM(json_extract(cursor, '$.offset')),0) AS bytes FROM sources WHERE recording_id=?").get(recordingId)?.bytes ?? 0);
  }

  captureMetadata(recordingId: string): { title?: string; workspaceRoot?: string } {
    // Title-only metadata can precede the native session header. It must not hide
    // a later captured root, nor may a companion agent choose the workspace.
    // Followed sessions ask this after every update, on the daemon's thread (#611): the kind index is named because the
    // planner otherwise walks the recording in order, which reads every row when none matches (no captured workspace).
    const meta = this.q(`SELECT body FROM observations INDEXED BY obs_rec_kind WHERE recording_id = ? AND kind = 'session.meta' AND agent_id = 'agent:main'
      AND (COALESCE(json_extract(body,'$.workspaceRoot'),'')<>'' OR COALESCE(json_extract(body,'$.payload.cwd'),'')<>'')
      ORDER BY seq LIMIT 1`).get(recordingId) as { body: string } | undefined;
    const user = this.q("SELECT body FROM observations INDEXED BY obs_rec_kind WHERE recording_id = ? AND kind = 'message.user' AND agent_id = 'agent:main' ORDER BY seq LIMIT 1").get(recordingId) as { body: string } | undefined;
    const observation = meta ? JSON.parse(meta.body) as Observation : undefined;
    const payload = observation?.payload as { title?: string; cwd?: string } | undefined;
    const titled = this.q(`SELECT body FROM observations WHERE recording_id=? AND kind='session.meta'
      AND json_type(body,'$.payload.title')='text' AND json_extract(body,'$.payload.title')<>''
      AND COALESCE(json_extract(body,'$.payload.titleRank'),1)>=0
      ORDER BY COALESCE(json_extract(body,'$.payload.titleRank'),1) DESC, seq DESC LIMIT 1`).get(recordingId) as { body: string } | undefined;
    const titleObservation = titled ? JSON.parse(titled.body) as Observation : undefined;
    const capturedTitle = (titleObservation?.payload as { title?: string } | undefined)?.title;
    const userObservation = user ? JSON.parse(user.body) as Observation : undefined;
    const prompt = (userObservation?.payload as { text?: string | BlobText } | undefined)?.text;
    const text = typeof prompt === 'string' ? prompt : prompt?.preview;
    const workspaceRoot = observation?.workspaceRoot ?? payload?.cwd;
    const title = capturedTitle !== undefined && titleObservation?.source.adapterId === 'antigravity'
      ? antigravityRequest(capturedTitle) ?? capturedTitle : capturedTitle;
    const legacyTitle = capturedTitle?.length === 160 && text?.startsWith(capturedTitle);
    const fullPrompt = (title === undefined || legacyTitle) && userObservation?.source.adapterId === 'antigravity'
      && userObservation.availability === 'complete' && text?.startsWith(ANTIGRAVITY_REQUEST_OPEN)
      ? typeof prompt === 'string' ? prompt : prompt && this.blobs.get(prompt.$blob)
      : undefined;
    const request = fullPrompt === undefined ? undefined : antigravityRequest(fullPrompt);
    const normalized = (request ?? text)?.replace(/\s+/g, ' ').trim();
    const fallbackTitle = normalized ? (normalized.length > 120 ? `${normalized.slice(0, 119).trimEnd()}…` : normalized) : undefined;
    return { title: legacyTitle && request !== undefined ? fallbackTitle : title ?? fallbackTitle, workspaceRoot };
  }

  /** Moves long strings into blobs, leaving a small reference with a preview. */
  externalize(v: unknown, recordingId?: string): unknown {
    if (typeof v === 'string') {
      if (v.length <= INLINE_LIMIT) return v;
      const { sha, bytes } = this.blobs.put(v);
      const ref: BlobText = { $blob: sha, bytes, preview: v.slice(0, PREVIEW) };
      return ref;
    }
    if (Array.isArray(v)) return v.map((x) => this.externalize(x, recordingId));
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o.kind === 'captured-image' && typeof o.data === 'string') return this.keepImage(o, recordingId);
      // A blob reference is something this method makes, never something a journal brings: its hash would be
      // a key into text that may belong to another recording. A journal-supplied `$blob` stays as captured
      // data under a name no reader resolves.
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k === BLOB_KEY ? CAPTURED_BLOB_KEY : k, this.externalize(x, recordingId)]));
    }
    return v;
  }

  /**
   * D7 (revised 21 Oct): a recording keeps at most IMAGE_BUDGET of distinct image bytes. The base64
   * goes to the blob store with no preview, so observations and history pages never carry it.
   */
  private keepImage(o: Record<string, unknown>, recordingId?: string): Record<string, unknown> {
    const data = o.data as string, size = typeof o.bytes === 'number' ? o.bytes : data.length;
    const sha = createHash('sha256').update(Buffer.from(data, 'utf8')).digest('hex');
    if (recordingId) {
      const budget = this.imageBudget(recordingId);
      if (!budget.shas.has(sha)) {
        if (budget.total + size > IMAGE_BUDGET) return { ...o, data: undefined, omitted: 'recording-budget' };
        budget.shas.add(sha);
        budget.total += size;
      }
    }
    const { bytes } = this.blobs.put(data);
    return { ...o, data: { $blob: sha, bytes, preview: '' } satisfies BlobText };
  }

  /** Image blobs this recording holds (CONTENT-1), so an image is served only to its own recording. */
  imageShas(recordingId: string): ReadonlySet<string> { return this.imageBudget(recordingId).shas; }

  /**
   * Blob hashes each recording's own stored observations reference. A hash is a content address, not a
   * permission: another recording may hold the same text, or a stale reference may name text that is
   * not the recording's to show. Resolving anything a journal named goes through this set.
   */
  private blobScopes = new Map<string, Set<string>>();
  private blobMisses = new Set<string>();
  private appendBlobScope?: { recordingId: string; refs: Set<string> };
  private blobScope(recordingId: string): Set<string> {
    let scope = this.blobScopes.get(recordingId);
    if (scope) return scope;
    scope = new Set();
    for (const row of this.q(`SELECT body FROM observations WHERE recording_id = ? AND body LIKE '%"$blob":"%'`).iterate(recordingId) as Iterable<{ body: string }>) {
      for (const m of row.body.matchAll(BLOB_REF)) scope.add(m[1]!);
    }
    this.blobScopes.set(recordingId, scope);
    return scope;
  }
  private noteBlobRefs(recordingId: string, observations: Observation[]) {
    this.blobMisses.clear();
    const scope = this.blobScopes.get(recordingId);
    if (!scope) return;
    for (const o of observations) for (const m of JSON.stringify(o).matchAll(BLOB_REF)) scope.add(m[1]!);
  }
  /**
   * #603: another connection (an ingest worker) committed observations to this recording. Keeps this connection's caches
   * true without rescanning: the blob references and privacy versions it stored are added, an image budget is recounted.
   */
  noteAppended(recordingId: string, notes: { blobs: string[]; images: boolean; versions: string[] }): void {
    this.blobMisses.clear();
    const scope = this.blobScopes.get(recordingId);
    if (scope) for (const sha of notes.blobs) scope.add(sha);
    if (notes.images) this.imageBudgets.delete(recordingId);
    const versions = this.policyCache.get(recordingId);
    if (versions) for (const version of notes.versions) versions.add(version);
  }

  /** What appended observations carry that the caches above track, gathered where they were stored. */
  static appendNotes(observations: Observation[]): { blobs: string[]; images: boolean; versions: string[] } {
    const blobs = new Set<string>(), versions = new Set<string>();
    let images = false;
    for (const o of observations) {
      const body = JSON.stringify(o);
      for (const m of body.matchAll(BLOB_REF)) blobs.add(m[1]!);
      images ||= body.includes('"captured-image"');
      versions.add(String((o as { privacyPolicyVersion?: unknown }).privacyPolicyVersion ?? 'unknown'));
    }
    return { blobs: [...blobs], images, versions: [...versions] };
  }

  /** Drops everything this connection cached about a recording (it was deleted through another connection). */
  forgetCached(recordingId: string): void {
    this.blobScopes.delete(recordingId);
    this.imageBudgets.delete(recordingId);
    this.policyCache.delete(recordingId);
    this.blobMisses.clear();
  }

  /** Whether a stored observation of this recording references the blob (another process may have appended it). */
  recordingReferencesBlob(recordingId: string, sha: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(sha)) return false;
    if (this.appendBlobScope?.recordingId === recordingId && this.appendBlobScope.refs.has(sha)) return true;
    const scope = this.blobScope(recordingId);
    if (scope.has(sha)) return true;
    const miss = `${recordingId}|${sha}`;
    if (this.blobMisses.has(miss)) return false;
    if (this.q('SELECT 1 AS ok FROM observations WHERE recording_id = ? AND body LIKE ? LIMIT 1').get(recordingId, `%"$blob":"${sha}"%`)) { scope.add(sha); return true; }
    if (this.blobMisses.size >= 10_000) this.blobMisses.clear();
    this.blobMisses.add(miss);
    return false;
  }
  /** Blob text for the recordings of one selection, and for nothing else. */
  blobsFor(recordingIds: readonly string[]): ScopedBlobs { return new ScopedBlobs(this, [...new Set(recordingIds)]); }

  private imageBudgets = new Map<string, { shas: Set<string>; total: number }>();
  private imageBudget(recordingId: string) {
    let budget = this.imageBudgets.get(recordingId);
    if (budget) return budget;
    budget = { shas: new Set(), total: 0 };
    // Once per recording per process: the images it already holds count against its budget.
    for (const row of this.q(`SELECT body FROM observations WHERE recording_id = ? AND body LIKE '%"captured-image"%'`).iterate(recordingId) as Iterable<{ body: string }>) {
      for (const m of row.body.matchAll(/"kind":"captured-image"[^{}]*?"bytes":(\d+)[^{}]*?"data":\{"\$blob":"([0-9a-f]{64})"/g)) {
        if (budget.shas.has(m[2]!)) continue;
        budget.shas.add(m[2]!);
        budget.total += Number(m[1]);
      }
    }
    this.imageBudgets.set(recordingId, budget);
    return budget;
  }

  // ── projections and graphs (rebuildable caches) ────────────────────────────

  getProjection(recordingId: string): { reducerVersion: string; observationCount: number; body: string } | undefined {
    const r = this.q('SELECT reducer_version, observation_count, body FROM projections WHERE recording_id = ?').get(recordingId) as any;
    return r ? { reducerVersion: r.reducer_version, observationCount: r.observation_count, body: r.body } : undefined;
  }

  putProjection(recordingId: string, reducerVersion: string, observationCount: number, body: string) {
    this.q(`INSERT INTO projections(recording_id, reducer_version, observation_count, body) VALUES (?, ?, ?, ?)
            ON CONFLICT(recording_id) DO UPDATE SET reducer_version = excluded.reducer_version, observation_count = excluded.observation_count, body = excluded.body`).run(recordingId, reducerVersion, observationCount, body);
  }

  getGraph(root: string): string | undefined {
    return (this.q('SELECT body FROM graphs WHERE root = ?').get(root) as { body: string } | undefined)?.body;
  }

  putGraph(root: string, generation: string, body: string) {
    this.q('INSERT INTO graphs(root, generation, body) VALUES (?, ?, ?) ON CONFLICT(root) DO UPDATE SET generation = excluded.generation, body = excluded.body').run(root, generation, body);
  }

  // ── generated (model-written, derived) content ─────────────────────────────

  putGenerated(recordingId: string, key: string, body: unknown) {
    this.q(`INSERT INTO generated(recording_id, key, created_at, body) VALUES (?, ?, ?, ?)
            ON CONFLICT(recording_id, key) DO UPDATE SET created_at = excluded.created_at, body = excluded.body`).run(recordingId, key, new Date().toISOString(), JSON.stringify(body));
  }

  getGenerated(recordingId: string, key: string): unknown {
    const r = this.q('SELECT body FROM generated WHERE recording_id = ? AND key = ?').get(recordingId, key) as { body: string } | undefined;
    return r ? JSON.parse(r.body) : undefined;
  }

  listGenerated(recordingId: string): { key: string; createdAt: string; body: unknown }[] {
    return (this.q('SELECT key, created_at, body FROM generated WHERE recording_id = ? ORDER BY created_at').all(recordingId) as any[]).map((r) => ({ key: r.key, createdAt: r.created_at, body: JSON.parse(r.body) }));
  }

  // ── search and bookmarks ───────────────────────────────────────────────────

  /** Hits keep captured native turn numbers; otherwise count person prompts, excluding harness notices. */
  search(recordingId: string, query: string, limit = 50): SessionSearchHit[] {
    const safe = query.replace(/["*^:()\u0000-\u001f]/g, ' ').trim().split(/\s+/).filter(Boolean).map((t) => `"${t}"`).join(' ');
    if (!safe) return [];
    // Read prompt metadata once, not once per hit. Large bodies use their stored prefix:
    // every recognised harness wrapper is a leading shape, before any clipping.
    const prompts = new Map<string, number[]>();
    const entries = this.q("SELECT seq, agent_id AS agent, body FROM observations WHERE recording_id = ? AND kind = 'message.user' ORDER BY seq").all(recordingId) as { seq: number; agent: string; body: string }[];
    const records = new Map<string, { seq: number; text?: string; images: boolean }[]>();
    for (const entry of entries) {
      if (entry.agent !== 'agent:main') continue;
      const observation = JSON.parse(entry.body) as Observation;
      const payload = observation.payload as { text?: string | BlobText; images?: unknown[] };
      const text = typeof payload.text === 'string' ? payload.text : payload.text?.preview;
      const key = `${observation.source.sourceId}|${observation.source.generation}|${observation.source.recordId ?? observation.id}`;
      const list = records.get(key) ?? [];
      list.push({ seq: entry.seq, text, images: !!payload.images?.length }); records.set(key, list);
    }
    const positions: number[] = [];
    for (const record of records.values()) {
      const texts = record.filter(part => part.text?.trim());
      if (texts.length) positions.push(...texts.filter(part => isPersonPrompt(part.text)).map(part => part.seq));
      else if (record.some(part => part.images)) positions.push(record[0]!.seq);
    }
    prompts.set('agent:main', positions.sort((a, b) => a - b));
    // Native turn numbers are captured harness turns, not prompt counts. Preserve them;
    // only the fallback for harnesses without turn records counts person prompts.
    const nativeTurns = new Map<string, number[]>();
    for (const row of this.q("SELECT agent_id AS agent, seq FROM observations WHERE recording_id = ? AND kind = 'turn.start' ORDER BY seq").all(recordingId) as { agent: string; seq: number }[]) {
      const list = nativeTurns.get(row.agent) ?? []; list.push(row.seq); nativeTurns.set(row.agent, list);
    }
    const promptAt = (agent: string, seq: number) => {
      const list = nativeTurns.get(agent) ?? prompts.get(agent) ?? []; let lo = 0, hi = list.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (list[mid]! <= seq) lo = mid + 1; else hi = mid; }
      return lo;
    };
    const rows = this.q(`SELECT search.observation_id AS observationId, snippet(search, 0, '«', '»', '…', 12) AS snippet, o.seq AS seq, o.kind AS kind, o.source_time AS time, o.operation_id AS operationId,
        json_extract(o.body, '$.payload.tool') AS tool, json_extract(o.body, '$.payload.intent.path') AS path, json_extract(o.body, '$.payload.intent.command') AS command,
        o.agent_id AS agent
      FROM search JOIN observations o ON o.id = search.observation_id AND o.recording_id = search.recording_id
      WHERE search MATCH ? AND search.recording_id = ? LIMIT ?`).all(safe, recordingId, limit) as any[];
    return rows.sort((x, y) => x.seq - y.seq).map((r) => ({
      observationId: r.observationId, snippet: r.snippet, kind: r.kind, ...(r.operationId ? { operationId: r.operationId } : {}), ...(r.time ? { time: r.time } : {}), ...(promptAt(r.agent, r.seq) ? { turn: promptAt(r.agent, r.seq) } : {}),
      ...(typeof r.tool === 'string' ? { tool: r.tool } : {}), ...(typeof r.path === 'string' ? { path: r.path } : {}), ...(typeof r.command === 'string' ? { command: r.command.slice(0, 120) } : {}),
    }));
  }

  /** One worker-side FTS query, never an unbounded list of recording IDs. */
  searchLibrary(query: LibrarySearchQuery): LibrarySearchPage {
    if(query.q.length>200)throw new Error('Library search is limited to 200 characters');
    const safe = query.q.replace(/["*^:()\u0000-\u001f]/g, ' ').trim().split(/\s+/).filter(Boolean).map(t => `"${t}"`).join(' ');
    if (!safe) return {items:[]};
    const count=Math.max(1,Math.min(50,Math.trunc(query.count??50)));
    const where=['search MATCH ?', 'search.rowid < ?'];
    const args: (string|number)[]=[safe,query.before??Number.MAX_SAFE_INTEGER];
    for(const [value,column] of [[query.root,'r.workspace_root ='],[query.harness,'r.harness ='],[query.from,'o.clock_time >='],[query.to,'o.clock_time <=']] as const) {
      if(!value)continue;where.push(`${column} ?`);args.push(value);
    }
    const rows=this.q(`SELECT search.rowid AS cursor, search.recording_id AS recordingId,search.observation_id AS observationId,
      substr(snippet(search,0,'','', '…',20),1,1600) AS snippet,r.title,r.workspace_root AS workspaceRoot,r.harness,o.source_time AS sourceTime
      FROM search JOIN observations o ON o.id=search.observation_id AND o.recording_id=search.recording_id
      JOIN recordings r ON r.id=search.recording_id WHERE ${where.join(' AND ')} ORDER BY search.rowid DESC LIMIT ?`).all(...args,count+1) as unknown as (LibrarySearchPage['items'][number]&{cursor:number})[];
    const page=rows.slice(0,count);
    return {items:page.map(({cursor,...row})=>({...row,title:row.title??undefined,workspaceRoot:row.workspaceRoot??undefined,sourceTime:row.sourceTime??undefined})),...(rows.length>count?{nextBefore:page.at(-1)!.cursor}:{})};
  }

  addBookmark(recordingId: string, step: number, note: string) {
    const id = randomUUID();
    this.q('INSERT INTO bookmarks(id, recording_id, step, note, created_at) VALUES (?, ?, ?, ?, ?)').run(id, recordingId, step, note, new Date().toISOString());
    return id;
  }

  // ── reading boundary (P2-A) ────────────────────────────────────────────────

  /**
   * The local reader's mark: the last observation sequence they marked as seen. It moves only on
   * an explicit mark (opening a recording is not proof of reading it), and keeps the previous mark
   * for undo.
   */
  getBoundary(recordingId: string): { sequence: number; previousSequence?: number; revision: number; updatedAt: string } | undefined {
    const r = this.q('SELECT sequence, previous_sequence, revision, updated_at FROM reading_boundaries WHERE recording_id = ?').get(recordingId) as
      | { sequence: number; previous_sequence: number | null; revision: number; updated_at: string }
      | undefined;
    return r ? { sequence: r.sequence, previousSequence: r.previous_sequence ?? undefined, revision: r.revision, updatedAt: r.updated_at } : undefined;
  }

  setBoundary(recordingId: string, sequence: number, revision: number) {
    this.q(`INSERT INTO reading_boundaries(recording_id, sequence, previous_sequence, revision, updated_at) VALUES (?, ?, NULL, ?, ?)
            ON CONFLICT(recording_id) DO UPDATE SET previous_sequence = sequence, sequence = excluded.sequence, revision = excluded.revision, updated_at = excluded.updated_at`)
      .run(recordingId, sequence, revision, new Date().toISOString());
  }

  bookmarks(recordingId: string) {
    return this.q('SELECT id, step, note, created_at AS createdAt FROM bookmarks WHERE recording_id = ? ORDER BY step').all(recordingId);
  }

  bookmarkPage(recordingId:string,start=0,count=25) {
    const total=(this.q('SELECT COUNT(*) AS n FROM bookmarks WHERE recording_id = ?').get(recordingId) as {n:number}).n;
    const bookmarks=this.q('SELECT id, step, note, created_at AS createdAt FROM bookmarks WHERE recording_id = ? ORDER BY step, id LIMIT ? OFFSET ?').all(recordingId,count,start);
    return {bookmarks,total,start,count};
  }

  /** Changes how long this connection waits synchronously for another's write lock (after opening, which may wait longer). */
  setBusyTimeout(ms: number): void {
    this.busyTimeoutMs = Math.max(0, Math.floor(ms));
    this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
  }
  private busyTimeoutMs = 3000;

  /**
   * Runs `fn` without any synchronous wait for a lock: a locked database fails at once. For work that retries
   * asynchronously (`retryBusy`), so the waiting happens between event-loop turns, not inside one (#603).
   */
  noWait<T>(fn: () => T): T {
    this.db.exec('PRAGMA busy_timeout = 0');
    try { return fn(); } finally { this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`); }
  }

  close() {
    this.db.close();
  }

  /** Test helper: removes the data directory. */
  static destroy(dataDir: string) {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function rowToRecording(r: any): RecordingSummary {
  return {
    ...(r.stats ? { stats: JSON.parse(r.stats) } : {}),
    id: r.id,
    title: r.title,
    harness: r.harness,
    workspaceRoot: r.workspace_root ?? undefined,
    graphRoot: r.graph_root ?? undefined,
    sourcePath: r.source_path ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    firstSourceTime: r.first_source_time ?? undefined,
    lastSourceTime: r.last_source_time ?? undefined,
    observationCount: r.observation_count,
    live: !!r.live,
    pinned: !!r.pinned,
    revision: r.revision ?? 0,
  };
}

/** Sanitized text worth searching: prose, commands, queries, paths. Bounded. */
function searchableText(o: Omit<Observation, 'receivedSequence'>): string {
  const p = o.payload as Record<string, any>;
  const parts: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string') parts.push(v.slice(0, 20_000));
  };
  push(p.text);
  push(p.title);
  if (o.kind === 'tool.call') {
    push(p.tool);
    const i = p.intent ?? {};
    push(i.path);
    push(i.command);
    push(i.query);
    push(i.url);
  }
  return parts.join('\n');
}
export { isBusyError, retryBusy, SHORT_BUSY_TIMEOUT_MS, type RetryBusyOptions } from './busy.ts';
