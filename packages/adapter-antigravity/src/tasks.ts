import { lstat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { localPath, readablePath, openObservation } from './paths.ts';

export const OUTPUT_LIMIT = 256 * 1024;
export type CapturedOutput =
  | { available: true; path: string; text: string; bytes: number; truncated: boolean; signature: string; omittedBytes?: number; heldBytes?: number }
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

/** The one line put before the newest part of a log that is larger than the read limit, or in place of a part left out. */
export function omittedMarker(omitted: number, total: number): string {
  if (omitted >= total) return `[Output not shown: all ${total} bytes. The newest part has no safe place to start.]\n`;
  return `[Earlier output not shown: the first ${omitted} of ${total} bytes. The newest output follows.]\n`;
}

/** Put in place of a first part that is left out because it has no line break to end at. */
export function cutMarker(total: number): string {
  return `[Output not shown: all ${total} bytes. The first part has no safe place to end.]\n`;
}

/** Put where a running task's unfinished last line would be. No byte count: a line that only gets longer is not news. */
export const HELD_MARKER = '[The last line is still being written. It is shown when it is complete.]\n';

/** A private-key armour line. Redaction finds a key by its BEGIN line, so a key's back half must not be shown alone. */
const KEY_ARMOUR = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * Where a tail window should start, given the byte just before it, so a cut line never loses the front that redaction
 * needs (#639 review): after the first line break anywhere in it; with none, nowhere (the whole window is left out).
 * Other whitespace is not a safe start: `Authorization: Bearer <token>` and `AWS_SECRET_ACCESS_KEY = <key>` are known
 * only by the label before the space. Then, if an END PRIVATE KEY line comes before any BEGIN line, after that END line.
 * Every start is just after an ASCII byte, so it is always at a whole UTF-8 character.
 */
function tailStart(before: number | undefined, buffer: Buffer): number {
  let start: number;
  if (before === 0x0a) start = 0;
  else {
    const newline = buffer.indexOf(0x0a);
    start = newline >= 0 ? newline + 1 : buffer.length;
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
 * Where text whose end may be cut should stop: just after its last line break, or at 0 (nothing is kept) when it has none.
 * The front half of a secret can be too short for redaction to know (`ghp_` and 20 characters, or `API_KEY="…` before its
 * closing quote), so a line that may be incomplete is never kept. A lone CR counts too, so a progress line redrawn in place
 * still shows its last finished state: no secret runs across one, and a label before it stays with what was kept.
 */
export function wholeLinesEnd(buffer: Buffer): number {
  return Math.max(buffer.lastIndexOf(0x0a), buffer.lastIndexOf(0x0d)) + 1;
}

/**
 * Raw text stays private to ingest; the caller must seal it before storage or presentation.
 * By default the first `limit` bytes are read (a step's persisted output is written once), up to their last whole line
 * when the file is larger. With `tail`, a file larger than `limit` gives its newest `limit` bytes instead, behind
 * `omittedMarker`, so a background task log that keeps growing keeps showing its new output. The newest part starts at a
 * whole line and never inside a private key, and is left out when it has no line break to start after (see `tailStart`).
 * With `running`, the writer may be in the middle of a line, so an unfinished last line is held back behind `HELD_MARKER`;
 * read without it once the task has ended. Either way it is one bounded read, never the whole file.
 */
export async function readOutput(root: string, conversation: string, reference: string, limit = OUTPUT_LIMIT, options: { tail?: boolean; running?: boolean } = {}): Promise<CapturedOutput> {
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
      const { text, heldBytes } = shownText(window.subarray(skip), options.running, true);
      return { available: true, path, text: omittedMarker(omittedBytes, info.size) + text, bytes: info.size, truncated: true, signature, omittedBytes, ...(heldBytes ? { heldBytes } : {}) };
    }
    const buffer = Buffer.alloc(Math.min(info.size, ceiling));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const read = buffer.subarray(0, bytesRead);
    if (bytesRead < info.size) {
      const end = wholeLinesEnd(read);
      return { available: true, path, text: end ? new TextDecoder().decode(read.subarray(0, end)) : cutMarker(info.size), bytes: info.size, truncated: true, signature };
    }
    const { text, heldBytes } = shownText(read, options.running, false);
    return { available: true, path, text, bytes: info.size, truncated: false, signature, ...(heldBytes ? { heldBytes } : {}) };
  } catch { return { available: false, reason: 'unreadable' }; }
  finally { await handle.close(); }
}

/** The text of a read that reached the end of the file. With `unfinished`, half a character at the end is left for the next read. */
function shownText(read: Buffer, running = false, unfinished: boolean): { text: string; heldBytes: number } {
  const end = running ? wholeLinesEnd(read) : read.length, heldBytes = read.length - end;
  const text = new TextDecoder().decode(read.subarray(0, end), { stream: unfinished });
  return { text: heldBytes ? text + HELD_MARKER : text, heldBytes };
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
