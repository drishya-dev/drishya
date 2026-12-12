import {readdir, realpath, stat} from 'node:fs/promises';
import {basename, isAbsolute, join} from 'node:path';
import {recordingIdFor} from '@drishya/capture-core';
import type {DiscoveredSource} from '@drishya/contracts';
import {claudeHome} from '../../../packages/adapter-claude/src/index.ts';
import {codexHome} from '../../../packages/adapter-codex/src/index.ts';
import type {App} from './app.ts';
import type {EmbedCodes} from './embed-auth.ts';
import type {PaneHost} from './embed-host.ts';

/** A diagnostic that is safe to print: a step name and an exit or error code, never a path, argument or content. */
export function safeDetail(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9 :._-]{1,120}$/.test(value) ? value : undefined;
}
export class EmbedError extends Error {
  readonly code: string;
  readonly detail?: string;
  constructor(code: string, detail?: string) {
    const safe = safeDetail(detail);
    super(safe ? `${code} (${safe})` : code); this.code = code; if (safe) this.detail = safe;
  }
}
/**
 * Exactly one selector: a Drishya recording ID, the harness's own session ID (EMBED refined: the
 * current session where the harness exposes it), or the newest session, optionally inside one checkout.
 */
export interface EmbedSelection {sessionId?: string; nativeSessionId?: string; latest?: true; cwd?: string; harness?: 'claude-code' | 'codex' | 'antigravity'}
export interface EmbedLaunch {url: string; port: number; recordingId: string; mode: 'top-level'}
const KEYS = ['sessionId', 'nativeSessionId', 'latest', 'cwd', 'harness'];
export function selection(value: unknown): EmbedSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new EmbedError('INVALID_SELECTION');
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !KEYS.includes(k))
    || (v.sessionId !== undefined && (typeof v.sessionId !== 'string' || !/^rec_[a-f0-9]{8,64}$/.test(v.sessionId)))
    // Native IDs are UUID-like in every supported harness; nothing path- or shell-shaped is accepted.
    || (v.nativeSessionId !== undefined && (typeof v.nativeSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(v.nativeSessionId)))
    || (v.latest !== undefined && v.latest !== true)
    || Number(v.sessionId !== undefined) + Number(v.nativeSessionId !== undefined) + Number(v.latest === true) !== 1
    || (v.harness !== undefined && (!['claude-code', 'codex', 'antigravity'].includes(v.harness as string) || v.sessionId !== undefined))
    || (v.cwd !== undefined && (typeof v.cwd !== 'string' || !isAbsolute(v.cwd) || v.cwd.length > 4096)))
    throw new EmbedError('INVALID_SELECTION');
  return v as EmbedSelection;
}
async function canonical(path: string): Promise<string> {
  const p = await realpath(path).catch(() => {throw new EmbedError('CHECKOUT_UNAVAILABLE');});
  return process.platform === 'win32' ? p.toLowerCase() : p;
}
/**
 * How a journal answers to a harness session ID. The hook's `session_id` is the file name of the journal being written
 * (Claude `<id>.jsonl`, Codex `rollout-…-<id>.jsonl`), so the name is the strongest evidence. A resumed session's journal
 * repeats the original session's ID inside its records, so the stated ID can match two files; it is only the fallback for
 * harnesses whose journal names carry no ID.
 */
export function nativeIdMatch(source: Pick<DiscoveredSource, 'sessionId' | 'path'>, id: string): 'name' | 'stated' | undefined {
  const name = basename(source.path);
  if (name === `${id}.jsonl` || name.endsWith(`-${id}.jsonl`)) return 'name';
  return source.sessionId === id ? 'stated' : undefined;
}
export function nativeIdMatches(source: Pick<DiscoveredSource, 'sessionId' | 'path'>, id: string): boolean {
  return nativeIdMatch(source, id) !== undefined;
}
/**
 * Among journals that answer to one ID: prefer those whose name carries it, then the newest. Two journals that tie on
 * modification time yet differ in size cannot be told apart, so they stay ambiguous; byte-identical copies are one session.
 */
export function pickNative<T extends Pick<DiscoveredSource, 'sessionId' | 'path' | 'modifiedAt'> & {bytes?: number}>(sources: T[], id: string): T | undefined {
  const named = sources.filter(s => nativeIdMatch(s, id) === 'name');
  const pool = (named.length ? named : sources.filter(s => nativeIdMatches(s, id))).slice();
  pool.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.path.localeCompare(b.path));
  if (pool.length > 1 && pool[0]!.modifiedAt === pool[1]!.modifiedAt && pool[0]!.bytes !== pool[1]!.bytes) throw new EmbedError('SESSION_AMBIGUOUS');
  return pool[0];
}
type Journal = Pick<DiscoveredSource, 'adapterId' | 'harness' | 'path' | 'modifiedAt'> & {bytes: number; cwd?: string; sessionId?: string; /** Found by file name: its checkout is checked after the import, from the recording. */ direct?: true};
const entries = (path: string) => readdir(path, {withFileTypes: true}).catch(() => []);
/**
 * The journal a harness session ID names, found from file names alone, with no journal opened: Claude keeps
 * `projects/<folder>/<id>.jsonl`, Codex `sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`. It reads directory listings and stats
 * the matches, which is milliseconds where full discovery parses the head and tail of every journal on the machine.
 */
export async function locateNativeJournals(harness: 'claude-code' | 'codex' | undefined, id: string): Promise<Journal[]> {
  const found: Journal[] = [];
  const add = async (adapterId: 'claude-code' | 'codex', path: string) => {
    const info = await stat(path).catch(() => undefined);
    if (info?.isFile() && info.size > 0) found.push({adapterId, harness: adapterId, path, bytes: info.size, modifiedAt: info.mtime.toISOString(), direct: true});
  };
  if (!harness || harness === 'claude-code') {
    const root = join(claudeHome(), 'projects');
    for (const folder of await entries(root)) if (folder.isDirectory()) await add('claude-code', join(root, folder.name, `${id}.jsonl`));
  }
  if (!harness || harness === 'codex') {
    const walk = async (dir: string, depth: number): Promise<void> => {
      for (const entry of await entries(dir)) {
        const path = join(dir, entry.name);
        if (entry.isDirectory() && depth < 4) await walk(path, depth + 1);
        else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${id}.jsonl`)) await add('codex', path);
      }
    };
    await walk(join(codexHome(), 'sessions'), 0);
  }
  return found;
}
/** Sources to choose from, reading as little as the selector allows: never every harness when one is named or an exact ID is given. */
async function candidates(app: App, v: EmbedSelection): Promise<Journal[]> {
  const nonAntigravity = v.harness === 'claude-code' || v.harness === 'codex' ? v.harness : undefined;
  if (v.nativeSessionId && v.harness !== 'antigravity') {
    const direct = await locateNativeJournals(nonAntigravity, v.nativeSessionId);
    if (direct.length) return direct;
  }
  // No file carries that name (or the harness keeps its own IDs): one harness's discovery, or all only when none was named.
  return (await app.ingest.discover(v.harness)).filter(s => !s.parentSessionId);
}
/** Finds (importing if needed) the one session a selector names, in this data folder. Shared by opening a pane and by switching one. */
export async function resolveEmbedRecording(app: App, input: unknown): Promise<{id: string}> {
  const v = selection(input);
  const cwd = v.cwd ? await canonical(v.cwd) : undefined;
  let recordingId = v.sessionId;
  if (v.latest || v.nativeSessionId) {
    const sources = await candidates(app, v);
    const eligible = [];
    for (const source of sources) {
      if (v.nativeSessionId && nativeIdMatch(source, v.nativeSessionId) === undefined) continue;
      if (v.harness && source.harness !== v.harness) continue;
      if (cwd && !source.direct && (!source.cwd || await canonical(source.cwd).catch(() => undefined) !== cwd)) continue;
      eligible.push(source);
    }
    if (v.latest) eligible.sort((a,b) => b.modifiedAt.localeCompare(a.modifiedAt) || recordingIdFor(a.adapterId,a.path).localeCompare(recordingIdFor(b.adapterId,b.path)));
    const source = v.nativeSessionId ? pickNative(eligible, v.nativeSessionId) : eligible[0];
    if (!source) throw new EmbedError(v.nativeSessionId ? 'SESSION_NOT_FOUND' : 'NO_SESSION');
    recordingId = (await app.ingest.importSource(source.adapterId, source.path, {lineage: 'later'})).recordingId;
  }
  const recording = recordingId ? app.store.getRecording(recordingId) : undefined;
  if (!recording) throw new EmbedError('SESSION_NOT_FOUND');
  if (cwd && (!recording.workspaceRoot || await canonical(recording.workspaceRoot).catch(() => undefined) !== cwd))
    throw new EmbedError('CHECKOUT_MISMATCH');
  app.ingest.startLive(recording.id);
  return {id: recording.id};
}
export async function openEmbed(app: App, baseUrl: string, codes: EmbedCodes, input: unknown, host?: PaneHost): Promise<EmbedLaunch> {
  const recording = await resolveEmbedRecording(app, input);
  const url = new URL(baseUrl);
  url.searchParams.set('embed', '1');
  url.searchParams.set('recording', recording.id);
  url.hash = 'launch=' + codes.mint(recording.id, host);
  return {url: url.href, port: Number(url.port), recordingId: recording.id, mode: 'top-level'};
}
export function embedFailure(error: unknown): {code: string; message: string; detail?: string} {
  const busy = !(error instanceof EmbedError) && error instanceof Error && /\b(?:database is locked|SQLITE_BUSY)\b/i.test(error.message);
  const code = error instanceof EmbedError ? error.code : busy ? 'DATABASE_BUSY' : 'EMBED_UNAVAILABLE';
  const detail = error instanceof EmbedError ? error.detail : undefined;
  // Fixed messages only: upstream errors may quote filenames, request bodies or credentials.
  return {code, message: code === 'IFRAME_UNSUPPORTED' ? 'Use a top-level pane or separate window.'
    : code === 'HOST_HANDOFF_UNAVAILABLE' ? 'This host cannot privately open a pane. Retry with systemBrowser enabled or open the exact session in a local terminal.'
    : code === 'NO_SESSION' ? 'No supported session was found for this checkout.'
    : code === 'SESSION_NOT_FOUND' ? 'No session with this ID was found on this computer.'
    : code === 'SESSION_AMBIGUOUS' ? 'More than one recording matches this native session ID. Give the exact Drishya recording ID.'
    : code === 'CHECKOUT_MISMATCH' ? 'That session belongs to a different checkout.'
    : code === 'CHECKOUT_UNAVAILABLE' ? 'The checkout folder could not be read.'
    : code === 'IMPORT_IN_PROGRESS' ? 'Drishya is still importing a large session. Try again in a minute; it continues where it stopped.'
    : code === 'DATABASE_BUSY' ? 'Drishya’s local database is currently busy (another Drishya process holds the lock). Wait a moment or stop the other process and retry.'
    : code === 'INVALID_SELECTION' ? 'Give exactly one of a recording ID, a native session ID or --latest; --cwd must be absolute.'
    : code === 'DISCOVERY_UNSAFE' ? 'Drishya could not make its embed-discovery folder private to you, so it did not start.'
    : 'Drishya could not open this local view. Check the selector and local installation.', ...(detail ? {detail} : {})};
}
