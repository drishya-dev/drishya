import { realpath as realpathCallback } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { isDeniedPath } from '@drishya/privacy';
import { HttpError } from './app.ts';

/**
 * FILES (#602): the Files tree lists the approved folder itself, one folder at a time. Names, kinds, sizes and times only:
 * never file contents, never a path outside the approved root, never through a link. Reading a file stays with
 * `WorkspaceAccess.read` and its own rules; listing a name grants nothing.
 */

export interface FolderEntry {
  name: string;
  kind: 'file' | 'folder' | 'link' | 'other';
  /** Bytes, for files only. Left out for protected files: they show by name only. */
  size?: number;
  /** Modified time, ms since the epoch. Left out for protected files. */
  mtime?: number;
  /** Matched by a `.gitignore` (or `.git/info/exclude`), or inside an ignored folder. */
  ignored?: true;
  /** A dependency or build output folder (`node_modules`, `dist`, …): dimmed and never opened for the person. */
  heavy?: true;
  /** A protected name (`isDeniedPath`): listed by name, never opened, sized or searched into. */
  protected?: true;
}
export interface FolderPage { path: string; entries: FolderEntry[]; start: number; total: number; hasMore: boolean; ignored: boolean; truncated: boolean }
export interface FindResult { paths: { path: string; ignored?: true }[]; partial: boolean; limited: boolean }

/** VS Code's default `files.exclude`: version-control internals and OS litter never show. */
const HIDDEN = new Set(['.git', '.svn', '.hg', 'CVS', '.DS_Store', 'Thumbs.db']);
/** Dependency and build output folders: shown, dimmed, collapsed; search does not walk them. */
export const HEAVY = new Set([
  'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', 'coverage', 'vendor', 'target',
  '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', 'Pods', 'DerivedData', 'playwright-report', 'test-results',
]);
/** A folder with more entries than this lists the first ones in order and says it stopped. */
export const MAX_FOLDER_ENTRIES = 200_000;
export const MAX_PAGE = 5_000;
const IGNORE_FILE_BYTES = 256 * 1024;
const insensitive = process.platform === 'win32' || process.platform === 'darwin';
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** The operating system's own answer: long names on Windows (never `RUNNER~1`), `/private/var` for `/var` on macOS. */
const nativeRealpath = promisify(realpathCallback.native);
const same = (a: string, b: string) => insensitive ? a.toLowerCase() === b.toLowerCase() : a === b;

/** A folder path relative to the approved root, with `/` separators. `''` is the root. Refuses everything that could leave it. */
export function folderPath(value: unknown): string {
  const path = relativePath(value);
  if (deniedWithin(path)) throw new HttpError(403, 'a protected folder is listed by name only');
  return path;
}
/** The shape alone: relative, `/`-separated, no `.`, `..`, drive, stream or Git internals. */
function relativePath(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 4096) throw new HttpError(400, 'Choose a folder in this workspace.');
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..' || part.includes(':') || HIDDEN.has(part))) throw new HttpError(403, 'not a folder in this workspace');
  return value;
}
const deniedWithin = (path: string) => { const parts = path.split('/'); return parts.some((_, index) => isDeniedPath(parts.slice(0, index + 1).join('/'))); };

/**
 * The approved root, resolved once the way the system resolves it. Every later check compares resolved paths with it, so a root
 * reached through a symlinked parent (`/var` on macOS), a short Windows name or a different case still lists, while a link
 * inside it that leaves it is still refused. The person approved this folder; what lies beyond a link in it was not.
 */
async function resolvedRoot(root: string): Promise<string> {
  const real = await nativeRealpath(root).catch(() => undefined);
  if (!real) throw new HttpError(404, 'This folder is no longer on disk.');
  return real;
}

/**
 * The folder's absolute path, walked one component at a time: every component must be a real folder, never a link or a
 * junction, and the resolved path must be exactly the walked one. So nothing outside the root is reachable, even through a
 * link that points back inside.
 */
async function realFolder(root: string, path: string): Promise<string> {
  let cursor = root;
  for (const part of path ? path.split('/') : []) {
    cursor = join(cursor, part);
    const info = await lstat(cursor).catch(() => undefined);
    if (!info) throw new HttpError(404, 'This folder is no longer on disk.');
    if (info.isSymbolicLink()) throw new HttpError(403, 'Linked folders are not followed.');
    if (!info.isDirectory()) throw new HttpError(404, 'This is not a folder.');
  }
  const real = await nativeRealpath(cursor).catch(() => undefined);
  if (!real) throw new HttpError(404, 'This folder is no longer on disk.');
  if (!same(real, cursor)) throw new HttpError(403, 'Linked folders are not followed.');
  return cursor;
}

// ─── ignore rules ────────────────────────────────────────────────────────────────────────────

interface Rule { re: RegExp; negate: boolean; dirOnly: boolean }
const escapeRegex = (value: string) => value.replace(/[.+^${}()|[\]\\*?]/g, '\\$&');

/** One `.gitignore` line, Git's rules: `!` re-includes, a trailing `/` matches folders, a `/` elsewhere anchors to the file's folder. */
export function gitignoreRule(line: string): Rule | undefined {
  let text = line.replace(/\r$/, '');
  if (!text || text.startsWith('#')) return;
  text = text.replace(/(?<!\\)\s+$/, '');
  if (!text) return;
  let negate = false;
  if (text.startsWith('!')) { negate = true; text = text.slice(1); }
  else if (text.startsWith('\\!') || text.startsWith('\\#')) text = text.slice(1);
  let dirOnly = false;
  if (text.endsWith('/')) { dirOnly = true; text = text.replace(/\/+$/, ''); }
  if (!text) return;
  const anchored = text.includes('/');
  text = text.replace(/^\/+/, '');
  let re = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '*') {
      if (text[i + 1] === '*' && (i === 0 || text[i - 1] === '/') && (i + 2 === text.length || text[i + 2] === '/')) {
        if (i + 2 === text.length) { re += '.*'; i += 1; } else { re += '(?:.*/)?'; i += 2; }
      } else { while (text[i + 1] === '*') i++; re += '[^/]*'; }
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      let end = i + 1;
      if (text[end] === '!' || text[end] === '^') end++;
      if (text[end] === ']') end++;
      while (end < text.length && text[end] !== ']') end++;
      if (end >= text.length) { re += '\\['; continue; }
      let body = text.slice(i + 1, end);
      const negated = body.startsWith('!') || body.startsWith('^');
      if (negated) body = body.slice(1);
      re += `[${negated ? '^' : ''}${body.replace(/\\/g, '\\\\').replace(/]/g, '\\]')}]`;
      i = end;
    } else if (c === '\\' && i + 1 < text.length) re += escapeRegex(text[++i]!);
    else re += escapeRegex(c);
  }
  return { re: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}$`, insensitive ? 'i' : ''), negate, dirOnly };
}

async function readHandle(file: string, checked: { ino: number; dev: number; size: number }): Promise<string> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const now = await handle.stat();
    if (!now.isFile() || now.size > IGNORE_FILE_BYTES || now.ino !== checked.ino || now.dev !== checked.dev) return '';
    return await handle.readFile('utf8');
  } catch { return ''; } finally { await handle.close().catch(() => undefined); }
}

const ruleCache = new Map<string, { stamp: string; rules: Rule[] }>();
async function readRules(file: string): Promise<Rule[]> {
  const info = await lstat(file).catch(() => undefined);
  // A linked ignore file is not read: its target may be outside the root.
  if (!info?.isFile() || info.size > IGNORE_FILE_BYTES) return [];
  const stamp = `${info.size}:${info.mtimeMs}:${info.ino}`;
  const cached = ruleCache.get(file);
  if (cached?.stamp === stamp) { ruleCache.delete(file); ruleCache.set(file, cached); return cached.rules; }
  // Read through one handle and confirm it is the file that was checked, so a swap between the check and the read
  // (a link put in its place) cannot send the read elsewhere.
  const text = await readHandle(file, info);
  const rules = text.split('\n').map(gitignoreRule).filter((rule): rule is Rule => !!rule);
  ruleCache.set(file, { stamp, rules });
  if (ruleCache.size > 512) ruleCache.delete(ruleCache.keys().next().value!);
  return rules;
}

/** The ignore rules for one root: per folder `.gitignore` files plus `.git/info/exclude`, last match wins, deeper files later. */
export class IgnoreRules {
  private bases = new Map<string, Promise<Rule[]>>();
  private root: string;
  constructor(root: string) { this.root = root; }
  private rules(base: string): Promise<Rule[]> {
    let rules = this.bases.get(base);
    if (!rules) {
      rules = base === ''
        ? Promise.all([readRules(join(this.root, '.git', 'info', 'exclude')), readRules(join(this.root, '.gitignore'))]).then(([a, b]) => [...a, ...b])
        : readRules(join(this.root, ...base.split('/'), '.gitignore'));
      this.bases.set(base, rules);
    }
    return rules;
  }
  /** This path alone, given that no folder above it is ignored. */
  async matches(path: string, folder: boolean): Promise<boolean> {
    const parts = path.split('/');
    let result = false;
    for (let depth = 0; depth < parts.length; depth++) {
      const base = parts.slice(0, depth).join('/');
      const subject = parts.slice(depth).join('/');
      for (const rule of await this.rules(base)) if ((!rule.dirOnly || folder) && rule.re.test(subject)) result = !rule.negate;
    }
    return result;
  }
  /** A folder is ignored when it or any folder above it is: Git cannot re-include a file inside an excluded folder. */
  async folder(path: string): Promise<boolean> {
    if (!path) return false;
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) if (await this.matches(parts.slice(0, i).join('/'), true)) return true;
    return false;
  }
}

// ─── listing ─────────────────────────────────────────────────────────────────────────────────

type Raw = { name: string; kind: FolderEntry['kind'] };
const kindOf = (entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): FolderEntry['kind'] =>
  entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'folder' : entry.isFile() ? 'file' : 'other';
const order = (a: Raw, b: Raw) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

async function readNames(folder: string): Promise<{ names: Raw[]; truncated: boolean }> {
  const names: Raw[] = [];
  let truncated = false;
  const dir = await opendir(folder, { bufferSize: 512 }).catch((error: NodeJS.ErrnoException) => {
    throw new HttpError(error.code === 'ENOENT' ? 404 : 403, error.code === 'ENOENT' ? 'This folder is no longer on disk.' : 'This folder cannot be read.');
  });
  for await (const entry of dir) {
    if (HIDDEN.has(entry.name)) continue;
    if (names.length === MAX_FOLDER_ENTRIES) { truncated = true; break; }
    names.push({ name: entry.name, kind: kindOf(entry) });
  }
  return { names: names.sort(order), truncated };
}

/** One page of one folder, folders first, then by name as a person reads it (numbers in order, case ignored). */
export async function listFolder(approved: string, path: string, start = 0, count = 2_000): Promise<FolderPage> {
  const root = await resolvedRoot(approved);
  const folder = await realFolder(root, path);
  const rules = new IgnoreRules(root);
  const ignored = await rules.folder(path);
  const { names, truncated } = await readNames(folder);
  const page = names.slice(start, start + Math.min(count, MAX_PAGE));
  const entries = await Promise.all(page.map(async ({ name, kind }): Promise<FolderEntry> => {
    const rel = path ? `${path}/${name}` : name;
    const entry: FolderEntry = { name, kind };
    if (ignored || await rules.matches(rel, kind === 'folder')) entry.ignored = true;
    if (kind === 'folder' && HEAVY.has(name)) entry.heavy = true;
    if (isDeniedPath(rel)) { entry.protected = true; return entry; }
    if (kind === 'file') {
      const info = await lstat(join(folder, name)).catch(() => undefined);
      if (info?.isFile()) { entry.size = info.size; entry.mtime = Math.round(info.mtimeMs); }
    }
    return entry;
  }));
  return { path, entries, start, total: names.length, hasMore: start + page.length < names.length, ignored, truncated };
}

/**
 * Files whose path contains the query, walking the folder breadth first. Like an editor's quick open it skips ignored,
 * dependency and protected folders and never goes through a link; it stops at a result, entry and time budget and says so.
 */
export async function findFiles(approved: string, query: string, limit = 200, budget = { entries: 100_000, ms: 1_500 }): Promise<FindResult> {
  const root = await resolvedRoot(approved);
  const needle = query.trim().toLowerCase();
  const rules = new IgnoreRules(root);
  const paths: FindResult['paths'] = [];
  const queue = [''];
  const began = performance.now();
  let visited = 0, partial = false;
  while (queue.length) {
    const path = queue.shift()!;
    let names: Raw[];
    try { names = (await readNames(await realFolder(root, path))).names; } catch { continue; }
    for (const { name, kind } of names) {
      const rel = path ? `${path}/${name}` : name;
      if (++visited > budget.entries || performance.now() - began > budget.ms) { partial = true; break; }
      if (isDeniedPath(rel)) continue;
      if (kind === 'folder') {
        if (!HEAVY.has(name) && !await rules.matches(rel, true)) queue.push(rel);
      } else if (rel.toLowerCase().includes(needle) && !await rules.matches(rel, false)) {
        paths.push({ path: rel });
        if (paths.length >= limit) return { paths, partial: false, limited: true };
      }
    }
    if (partial) break;
  }
  return { paths, partial, limited: false };
}

/**
 * Which of these paths exist in the folder now, without following a link on the way. A path through a protected or linked
 * folder reads as absent: its presence is not something this listing may reveal.
 */
export async function presentPaths(approved: string, paths: string[]): Promise<boolean[]> {
  const root = await resolvedRoot(approved).catch(() => undefined);
  if (!root) return paths.map(() => false);
  const folders = new Map<string, Promise<boolean>>();
  const folderOk = (path: string): Promise<boolean> => {
    let result = folders.get(path);
    if (!result) { result = realFolder(root, path).then(() => true, () => false); folders.set(path, result); }
    return result;
  };
  return Promise.all(paths.map(async raw => {
    let path: string;
    try { path = relativePath(raw); } catch { return false; }
    if (!path) return false;
    // A protected file is listed by name, so its presence is no secret; what is inside a protected folder is.
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (deniedWithin(parent) || !await folderOk(parent)) return false;
    return !!await lstat(join(root, ...path.split('/'))).catch(() => undefined);
  }));
}

// ─── route ───────────────────────────────────────────────────────────────────────────────────

/** `/v1/recordings/:id/workspace/<sub>`: read-only and behind the session's workspace reading approval. */
export const FOLDER_ROUTES = new Set(['folder', 'find', 'present']);
const MAX_PRESENT = 5_000;
const integer = (url: URL, key: string, fallback: number, min: number, max: number) => {
  const raw = url.searchParams.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new HttpError(400, `invalid ${key}`);
  return value;
};

export async function folderRoute(workspace: { root(id: string): Promise<string> }, id: string, sub: string, method: string, url: URL, body: () => Promise<Record<string, unknown>>): Promise<unknown> {
  // The approval is checked before and after the work, so a revoke during a slow listing never returns it.
  const approved = async <T>(work: (root: string) => Promise<T>) => {
    const root = await workspace.root(id);
    const result = await work(root);
    if (await workspace.root(id) !== root) throw new HttpError(403, 'workspace reading access changed');
    return result;
  };
  if (sub === 'folder' && method === 'GET') {
    const path = folderPath(url.searchParams.get('path'));
    const start = integer(url, 'start', 0, 0, MAX_FOLDER_ENTRIES), count = integer(url, 'count', 2_000, 1, MAX_PAGE);
    return approved(root => listFolder(root, path, start, count));
  }
  if (sub === 'find' && method === 'GET') {
    const q = url.searchParams.get('q') ?? '';
    if (!q.trim() || q.length > 200 || /[\r\n\0]/.test(q)) throw new HttpError(400, 'Invalid file search');
    return approved(root => findFiles(root, q, integer(url, 'limit', 200, 1, 500)));
  }
  if (sub === 'present' && method === 'POST') {
    const { paths } = await body();
    if (!Array.isArray(paths) || paths.length > MAX_PRESENT || paths.some(path => typeof path !== 'string' || path.length > 4096)) throw new HttpError(400, `Send up to ${MAX_PRESENT} relative paths.`);
    return approved(async root => ({ present: await presentPaths(root, paths as string[]) }));
  }
  throw new HttpError(405, 'method not allowed');
}
