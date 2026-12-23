import { lstat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { localPath, readablePath, openObservation } from './paths.ts';

export const OUTPUT_LIMIT = 256 * 1024;
/** How far into a tail window a line break is looked for, so the shown part starts at a whole line. */
const LINE_SEARCH = 16 * 1024;
export type CapturedOutput =
  | { available: true; path: string; text: string; bytes: number; truncated: boolean; signature: string; omittedBytes?: number }
  | { available: false; reason: 'not-recorded' | 'removed' | 'outside-harness-folder' | 'unreadable' };

/** Task identity is recorded explicitly. Never associate commands by time or output similarity. */
export function taskId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const match = /^(?:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/)?(?:task-)?(\d{1,16})$/i.exec(String(value));
  return match ? `${match[1] ? match[1].toLowerCase() + '/' : ''}task-${match[2]}` : undefined;
}

export function taskInResult(content: string): string | undefined {
  const references = [...content.matchAll(/\bTask\s*ID\s*:\s*`?((?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/)?(?:task-)?\d+)`?(?![\w/-])/gi)].map(match => taskId(match[1]));
  const unique = [...new Set(references)];
  return unique.length === 1 ? unique[0] : undefined;
}

/** A terminal state must be stated by the harness. A quiet or growing log proves neither. */
export function taskState(content: string): 'running' | 'complete' | 'error' | undefined {
  const state = /(?:^|\n)\s*Status\s*:\s*(\w+)\s*(?:\r?$)/im.exec(content)?.[1]?.toUpperCase();
  if (state === 'RUNNING') return 'running';
  if (['COMPLETED', 'DONE', 'FINISHED', 'SUCCESS'].includes(state ?? '')) return 'complete';
  if (['ERROR', 'FAILED', 'CANCELLED', 'CANCELED', 'KILLED'].includes(state ?? '')) return 'error';
}

export function taskOutputPath(root: string, conversation: string, id: string): string | undefined {
  const normalized = taskId(id);
  if (!normalized) return;
  const [owner, file] = normalized.includes('/') ? normalized.split('/') : [conversation, normalized];
  return owner === conversation ? join(root, 'brain', conversation, '.system_generated', 'tasks', `${file}.log`) : undefined;
}

/** Keep only an explicitly written persisted-output URI/path; containment is checked on read. */
export function outputReferences(content: string): string[] {
  return [...new Set(content.match(/(?:file:\/\/\/|[a-zA-Z]:[\\/]|\/)[^\r\n`"<>]*?\.system_generated[\\/](?:steps[\\/]\d+[\\/]output\.txt|tasks[\\/]task-\d+\.log)/g) ?? [])];
}

/** The one line put before the newest part of a log that is larger than the read limit. */
export function omittedMarker(omitted: number, total: number): string {
  return `[Earlier output not shown: the first ${omitted} of ${total} bytes. The newest output follows.]\n`;
}

/** ASCII whitespace: no secret pattern runs across one, so a part that starts after one starts at a whole token. */
const isSpace = (byte: number) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
/** A private-key armour line. Redaction finds a key by its BEGIN line, so a key's back half must not be shown alone. */
const KEY_ARMOUR = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * Where a tail window should start, given the byte just before it, so nothing is shown that redaction can no longer
 * recognise (#639 review): after the first line break near its start; else after its first whitespace; else nowhere
 * (the whole window is left out). Then, if an END PRIVATE KEY line comes before any BEGIN line, after that END line.
 * Every start is just after an ASCII byte, so it is always at a whole UTF-8 character.
 */
function tailStart(before: number | undefined, buffer: Buffer): number {
  let start: number;
  if (before === 0x0a) start = 0;
  else {
    const newline = buffer.subarray(0, LINE_SEARCH).indexOf(0x0a);
    if (newline >= 0) start = newline + 1;
    else if (before !== undefined && isSpace(before)) start = 0;
    else {
      const space = buffer.findIndex(isSpace);
      start = space >= 0 ? space + 1 : buffer.length;
    }
  }
  // Latin-1 maps one byte to one character, so an index into it is a byte offset; the armour lines are plain ASCII.
  const armour = KEY_ARMOUR.exec(buffer.toString('latin1', start));
  if (armour?.[1] === 'END') {
    const end = start + armour.index + armour[0].length, newline = buffer.indexOf(0x0a, end);
    start = newline >= 0 ? newline + 1 : end;
  }
  return start;
}

/**
 * Raw text stays private to ingest; the caller must seal it before storage or presentation.
 * By default the first `limit` bytes are read (a step's persisted output is written once). With `tail`, a file
 * larger than `limit` gives its newest `limit` bytes instead, behind `omittedMarker`, so a background task log
 * that keeps growing keeps showing its new output. The newest part never starts inside a line, a token or a private
 * key, so redaction still sees every secret whole (see `tailStart`). Either way it is one bounded read, never the
 * whole file.
 */
export async function readOutput(root: string, conversation: string, reference: string, limit = OUTPUT_LIMIT, options: { tail?: boolean } = {}): Promise<CapturedOutput> {
  const candidate = localPath(reference);
  if (!candidate) return { available: false, reason: 'outside-harness-folder' };
  let path: string;
  try { path = await readablePath(root, candidate, 'output', conversation); }
  catch (error) { return { available: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'removed' : 'outside-harness-folder' }; }
  let handle;
  try { handle = await openObservation(root, candidate, 'output', conversation); }
  catch (error) { return { available: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'removed' : 'unreadable' }; }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { available: false, reason: 'outside-harness-folder' };
    const ceiling = Math.max(1, Math.min(OUTPUT_LIMIT, Number.isFinite(limit) ? Math.floor(limit) : OUTPUT_LIMIT));
    const signature = `${info.size}:${info.mtimeMs}`;
    if (options.tail && info.size > ceiling) {
      // One byte before the window is read too: if it ends a line, the window already starts at a whole line.
      const buffer = Buffer.alloc(ceiling + 1), from = info.size - ceiling;
      const { bytesRead } = await handle.read(buffer, 0, ceiling + 1, from - 1);
      const window = buffer.subarray(1, bytesRead), skip = tailStart(bytesRead > 0 ? buffer[0] : undefined, window), omittedBytes = from + skip;
      // Hold back a character the writer has not finished yet; it is shown on the next read.
      const text = omittedMarker(omittedBytes, info.size) + new TextDecoder('utf-8', { fatal: false }).decode(window.subarray(skip), { stream: true });
      return { available: true, path, text, bytes: info.size, truncated: true, signature, omittedBytes };
    }
    const buffer = Buffer.alloc(Math.min(info.size, ceiling));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    // Decode only complete UTF-8 sequences if a bounded read splits a character.
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer.subarray(0, bytesRead), { stream: bytesRead < info.size });
    return { available: true, path, text, bytes: info.size, truncated: bytesRead < info.size, signature };
  } catch { return { available: false, reason: 'unreadable' }; }
  finally { await handle.close(); }
}

/**
 * A single `lstat` of a task log: no open, no read, no content. The key moves whenever the file's size or
 * modified time does, so a caller can skip the bounded read until the file has actually changed (#591).
 * It is only a gate: anything unusual (a link, a non-file, a path that leaves the conversation) has no key,
 * and the caller then takes the full validated `readOutput` path exactly as before.
 */
export async function statOutput(root: string, conversation: string, reference: string): Promise<{ key?: string; mtimeMs?: number }> {
  const candidate = localPath(reference);
  if (!candidate || relative(join(root, 'brain', conversation), resolve(candidate)).split(/[\\/]/)[0] !== '.system_generated') return {};
  try {
    const info = await lstat(candidate);
    return info.isFile() ? { key: `${info.size}:${info.mtimeMs}`, mtimeMs: info.mtimeMs } : {};
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { key: 'removed' } : {}; }
}
