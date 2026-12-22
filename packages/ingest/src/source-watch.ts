// LIVE-7: tells viewers that a harness has started (or is still starting) a session journal, so Home
// can list it within about a second instead of waiting for its slow full discovery scan.
//
// This only looks at folder times, file names and, for journals still small, their size. It opens nothing, parses
// nothing and writes nothing, so it can never affect capture (constraint 10) or touch a harness file
// (constraint 2). Nothing here needs a viewer: the daemon starts it only while one is connected.

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeHome } from '@drishya/adapter-claude';
import { codexHome } from '@drishya/adapter-codex';
import { errorFields, reportDiagnostic } from '@drishya/contracts';

export interface WatchRoot {
  dir: string;
  /** Directory levels below `dir` that may hold journals (0: only `dir` itself). */
  depth: number;
  match: (name: string) => boolean;
}

/** Where the built-in adapters keep session journals; the same places their discovery reads. */
export function defaultWatchRoots(): WatchRoot[] {
  return [
    { dir: join(claudeHome(), 'projects'), depth: 1, match: (n) => n.endsWith('.jsonl') },
    { dir: join(codexHome(), 'sessions'), depth: 4, match: (n) => n.startsWith('rollout-') && n.endsWith('.jsonl') },
  ];
}

/**
 * How old a folder's modification time must be before its listing is reused. A file added in the same clock tick as the
 * listing leaves the time unchanged, and some file systems only keep it to two seconds.
 */
const LISTING_SETTLES_MS = 3000;

interface Listing { mtimeMs: number; dirs: string[]; files: string[] }

/** A journal this small is still being created: its growth changes what discovery can show (a title appears with the first prompt). */
export const EARLY_BYTES = 64 * 1024;

export class SourceWatch {
  private readonly roots: WatchRoot[];
  private readonly onChange: () => void;
  private readonly intervalMs: number;
  private readonly settled = new Set<string>();
  /** Folders whose names cannot have changed since they were listed: adding or removing a file changes the folder's time. */
  private readonly listings = new Map<string, Listing>();
  private timer: NodeJS.Timeout | undefined;
  private last: string | undefined;
  private running = false;

  constructor(roots: WatchRoot[], onChange: () => void, intervalMs = 1000) {
    this.roots = roots;
    this.onChange = onChange;
    this.intervalMs = intervalMs;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.look(), this.intervalMs);
    this.timer.unref();
    this.look(true);
  }

  /** A timer's look: a failure (in a listener, say) is logged and the next tick looks again (#603). */
  private look(baseline = false) {
    this.poll(baseline).catch((error: unknown) => reportDiagnostic('task-failed', { task: 'source-watch', ...errorFields(error) }));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One look at the roots; calls `onChange` when journals appeared, vanished or (while small) grew. */
  async poll(baseline = false): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const parts: string[] = [];
      for (const root of this.roots) await this.walk(root, root.dir, root.depth, parts);
      parts.sort();
      const key = parts.join('\n');
      const changed = this.last !== undefined && key !== this.last;
      this.last = key;
      if (changed && !baseline) this.onChange();
      return changed;
    } finally {
      this.running = false;
    }
  }

  private async walk(root: WatchRoot, dir: string, depth: number, out: string[]): Promise<void> {
    const listing = await this.list(root, dir, depth);
    if (!listing) return;
    for (const path of listing.dirs) await this.walk(root, path, depth - 1, out);
    for (const path of listing.files) {
      if (this.settled.has(path)) { out.push(path); continue; }
      const size = (await stat(path).catch(() => undefined))?.size ?? 0;
      if (size >= EARLY_BYTES) { this.settled.add(path); out.push(path); } else out.push(`${path}:${size}`);
    }
  }

  /** The folders and journals in `dir`. Only a folder that changed is read again: one look a second over hundreds of project folders adds up. */
  private async list(root: WatchRoot, dir: string, depth: number): Promise<Listing | undefined> {
    const mtimeMs = (await stat(dir).catch(() => undefined))?.mtimeMs;
    if (mtimeMs === undefined) { this.listings.delete(dir); return undefined; }
    const known = this.listings.get(dir);
    if (known?.mtimeMs === mtimeMs) return known;
    this.listings.delete(dir);
    const settles = Date.now() - mtimeMs > LISTING_SETTLES_MS;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return undefined; }
    const listing: Listing = { mtimeMs, dirs: [], files: [] };
    for (const e of entries) {
      if (e.isDirectory()) { if (depth > 0) listing.dirs.push(join(dir, e.name)); }
      else if (root.match(e.name)) listing.files.push(join(dir, e.name));
    }
    if (settles) this.listings.set(dir, listing);
    return listing;
  }
}
