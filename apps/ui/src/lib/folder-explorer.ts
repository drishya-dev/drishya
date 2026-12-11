import type { RecordedFileRoot } from './worktree-files.ts';

/**
 * FILES (#602): the Files tree is the folder on disk. The session's evidence marks the rows it touched and never adds one;
 * what the session touched that is no longer on disk sits in one labelled group. Pure functions only: the component owns
 * loading, focus and scrolling.
 */

export interface FolderEntry { name: string; kind: 'file' | 'folder' | 'link' | 'other'; size?: number; mtime?: number; ignored?: true; heavy?: true; protected?: true }
export interface FolderListing {
  state: 'loading' | 'ready' | 'missing' | 'refused' | 'error';
  entries: FolderEntry[];
  total: number;
  ignored?: boolean;
  truncated?: boolean;
  error?: string;
}
export interface ExplorerRow {
  /** The row's identity: a path relative to the browsed folder, or a group key. */
  path: string;
  name: string;
  depth: number;
  parent: string;
  folder: boolean;
  kind?: FolderEntry['kind'];
  /** The captured path that marks this row (the projection's identity), when the session touched it. */
  evidence?: string;
  /** Dimmed: ignored by Git, a dependency or build folder, or inside one. */
  dim?: boolean;
  protected?: boolean;
  /** One of the session's files that is no longer at this place on disk. */
  missing?: boolean;
  /** A file this session touched in another checkout: opens what the agent saw. */
  elsewhere?: boolean;
  /** A status line inside the tree: loading, a folder that cannot be read, more entries coming. */
  note?: 'loading' | 'error' | 'more' | 'truncated';
  draft?: boolean;
  /** Shown beside a group's name. */
  count?: number;
  /** Touched files under a folder: said in its description, as before, never a number on every folder. */
  activity?: number;
  metadata?: string;
  description?: string;
  size?: number;
  mtime?: number;
}

export const NOT_ON_DISK_GROUP = '\u0000not-on-disk';
const GROUP_PREFIX = '\u0000checkout:';

// ─── where each captured file is ─────────────────────────────────────────────────────────────

const segments = (value: string) => value.replace(/\\/g, '/').split('/').filter(Boolean);
const windowsLike = (value: string) => /^[A-Za-z]:/.test(value.replace(/\\/g, '/'));
/** Comparison form of one absolute path: `/` separators, case folded on Windows-style paths. */
const key = (value: string) => { const parts = segments(value); return (windowsLike(value) ? parts.map(part => part.toLowerCase()) : parts).join('/'); };
const inside = (child: string[], parent: string[], fold: boolean) => child.length > parent.length && parent.every((part, index) => fold ? part.toLowerCase() === child[index]!.toLowerCase() : part === child[index]);
const equal = (a: string, b: string) => key(a) === key(b);

/** The checkout a captured file belongs to: the outermost recorded directory with the same disk state that contains it. */
export interface CheckoutGroup { root: string; label: string; onDisk: 'present' | 'removed' | 'unavailable'; branch?: string; session: boolean }
export interface PlacedFile {
  /** The projection's path: the identity marks, the map and captured reading use. */
  evidence: string;
  /** Absolute location, `/` separators, original case. */
  absolute: string;
  group: CheckoutGroup;
  /** The path inside its group's root. */
  relative: string;
}

/** A recorded cwd inside another recorded directory with the same disk state is the same checkout (a `cd apps/ui`), not a second one, unless it is a checkout itself. */
export function checkoutGroups(roots: readonly RecordedFileRoot[], sessionRoot: string | undefined): (root: string) => CheckoutGroup | undefined {
  const all = [...roots.map(root => ({ root: root.root, onDisk: root.onDisk ?? 'present', branch: root.branch, checkout: !!root.checkout })), ...(sessionRoot && !roots.some(root => equal(root.root, sessionRoot)) ? [{ root: sessionRoot, onDisk: 'present' as const, branch: undefined, checkout: true }] : [])];
  const sorted = all.sort((a, b) => segments(a.root).length - segments(b.root).length);
  const groups: CheckoutGroup[] = [];
  for (const item of sorted) {
    const parts = segments(item.root), fold = windowsLike(item.root);
    const session = !!sessionRoot && equal(item.root, sessionRoot);
    // A checkout on disk (it has `.git`) and the session's own folder stand alone; any other recorded cwd is a folder of the checkout around it.
    const owner = !session && !item.checkout && groups.find(group => group.onDisk === item.onDisk && inside(parts, segments(group.root), fold));
    if (owner) continue;
    if (groups.some(group => equal(group.root, item.root))) continue;
    groups.push({ root: item.root, onDisk: item.onDisk, branch: item.branch && !['HEAD', 'detached'].includes(item.branch) ? item.branch : undefined, session, label: session ? segments(item.root).at(-1) ?? item.root : checkoutName(item.root) });
  }
  return (root: string) => {
    const parts = segments(root), fold = windowsLike(root);
    // The innermost group that holds it, so a worktree inside the main checkout keeps its own identity.
    return groups.filter(group => equal(group.root, root) || inside(parts, segments(group.root), fold)).sort((a, b) => segments(b.root).length - segments(a.root).length)[0];
  };
}

/** A short, stable name for a checkout: the part after `worktrees/`, or its last folder. */
export function checkoutName(root: string): string {
  const parts = segments(root), at = parts.lastIndexOf('worktrees');
  return at >= 0 && at + 1 < parts.length ? parts.slice(at + 1).join('/') : parts.at(-1) ?? root;
}

/** Files the session read or wrote, placed on disk. Search output, mentions and unrecorded roots are not places. */
export function placeEvidence(files: readonly { path: string; roles: readonly string[] }[], roots: readonly RecordedFileRoot[], sessionRoot: string | undefined): PlacedFile[] {
  const byPrefix = new Map(roots.map(root => [root.prefix, root]));
  const groupOf = checkoutGroups(roots, sessionRoot);
  const placed: PlacedFile[] = [], seen = new Set<string>();
  for (const file of files) {
    if (!file.roles.some(role => role === 'read' || role === 'write')) continue;
    if (!file.path || file.path.startsWith('/') || windowsLike(file.path) || file.path.split('/').includes('..')) continue;
    const first = file.path.split('/')[0]!;
    const recorded = byPrefix.get(first);
    // An unknown `worktree-…` namespace names a directory this view has no record of: it has no place.
    if (!recorded && /^worktree-[a-f0-9]{10}$/.test(first)) continue;
    const base = recorded?.root ?? sessionRoot;
    if (!base) continue;
    const rest = recorded ? file.path.slice(first.length + 1) : file.path;
    if (!rest) continue;
    const absolute = [...segments(base), ...segments(rest)].join('/');
    const location = (base.replace(/\\/g, '/').startsWith('/') ? '/' : '') + absolute;
    const group = groupOf(location);
    if (!group) continue;
    const relative = segments(location).slice(segments(group.root).length).join('/');
    const identity = `${key(group.root)}\u0000${windowsLike(group.root) ? relative.toLowerCase() : relative}`;
    // One physical file is one row, however many recorded cwds named it.
    if (seen.has(identity)) continue;
    seen.add(identity);
    placed.push({ evidence: file.path, absolute: location, group, relative });
  }
  return placed;
}

/** Where a captured path (a file or a folder) is on disk, or undefined when its directory was never recorded. */
export function evidenceLocation(path: string, roots: readonly RecordedFileRoot[], sessionRoot: string | undefined): string | undefined {
  if (!path || path.startsWith('/') || windowsLike(path) || path.split('/').includes('..')) return;
  const first = path.split('/')[0]!, recorded = roots.find(root => root.prefix === first);
  if (!recorded && /^worktree-[a-f0-9]{10}$/.test(first)) return;
  const base = recorded?.root ?? sessionRoot;
  if (!base) return;
  const rest = recorded ? path.slice(first.length + 1) : path;
  return (base.replace(/\\/g, '/').startsWith('/') ? '/' : '') + [...segments(base), ...segments(rest)].join('/');
}

/** The path of an absolute location inside a browsed folder, or undefined when it is elsewhere. */
export function relativeTo(absolute: string, folder: string | undefined): string | undefined {
  if (!folder) return;
  const parts = segments(absolute), base = segments(folder);
  if (!inside(parts, base, windowsLike(folder))) return;
  return parts.slice(base.length).join('/');
}

export interface EvidenceView {
  /** Current path in the browsed folder → the captured path that marks it. */
  marks: Map<string, string>;
  /** Folder path → how many touched files sit under it. */
  folders: Map<string, number>;
  /** Touched paths in the browsed folder whose presence the disk must confirm. */
  local: string[];
  /** Touched files in a checkout that is no longer on disk. */
  removed: PlacedFile[];
  /** Touched files in another checkout that is on disk (browse it to see them). */
  elsewhere: Map<string, { group: CheckoutGroup; files: number }>;
}

export function evidenceView(placed: readonly PlacedFile[], folder: string | undefined): EvidenceView {
  const marks = new Map<string, string>(), folders = new Map<string, number>(), removed: PlacedFile[] = [];
  const elsewhere = new Map<string, { group: CheckoutGroup; files: number }>();
  for (const file of placed) {
    const relative = relativeTo(file.absolute, folder);
    // A removed worktree that sat inside this folder is not here any more: its files are absent, not unmarked rows.
    if (relative !== undefined && file.group.onDisk === 'present') {
      if (marks.has(relative)) continue;
      marks.set(relative, file.evidence);
      const parts = relative.split('/');
      for (let i = 1; i < parts.length; i++) { const path = parts.slice(0, i).join('/'); folders.set(path, (folders.get(path) ?? 0) + 1); }
    } else if (file.group.onDisk !== 'present') removed.push(file);
    else {
      const group = elsewhere.get(file.group.root) ?? { group: file.group, files: 0 };
      group.files++; elsewhere.set(file.group.root, group);
    }
  }
  return { marks, folders, local: [...marks.keys()], removed, elsewhere };
}

// ─── rows ────────────────────────────────────────────────────────────────────────────────────

export interface MissingItem { path: string; evidence: string; label: string; metadata?: string; description: string }

/** One flat list for both kinds of absence: a deleted file here, and every file of a checkout that is gone. */
export function missingItems(view: EvidenceView, present: ReadonlyMap<string, boolean>): MissingItem[] {
  const items: MissingItem[] = [];
  for (const [relative, evidence] of view.marks) if (present.get(relative) === false) items.push({ path: `${NOT_ON_DISK_GROUP}/${evidence}`, evidence, label: relative, description: `${relative} · no longer in this folder (deleted or moved)` });
  for (const file of view.removed) {
    const where = `${file.group.onDisk === 'removed' ? 'Removed' : 'Unavailable'} checkout · ${file.group.branch ?? file.group.label}`;
    items.push({ path: `${NOT_ON_DISK_GROUP}/${file.evidence}`, evidence: file.evidence, label: file.relative, metadata: file.group.branch ?? file.group.label, description: `${file.relative} · ${where} · ${file.absolute}` });
  }
  return items.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export interface DiskRowOptions {
  marks: ReadonlyMap<string, string>;
  folders: ReadonlyMap<string, number>;
  /** Drafts not yet created on disk (developer Workspace). */
  drafts?: readonly string[];
  missing: readonly MissingItem[];
}

/** The folder as listed, opened folders expanded in place. Folders not yet listed show one quiet loading row. */
export function diskRows(listings: ReadonlyMap<string, FolderListing>, opened: ReadonlySet<string>, options: DiskRowOptions): ExplorerRow[] {
  const rows: ExplorerRow[] = [];
  const drafts = new Map<string, string[]>();
  // A draft may live in folders that are not on disk yet; they get rows of their own, never a listing request.
  const draftFolders = new Map<string, Set<string>>();
  for (const draft of options.drafts ?? []) {
    const at = draft.lastIndexOf('/'); const parent = at < 0 ? '' : draft.slice(0, at); drafts.set(parent, [...drafts.get(parent) ?? [], draft.slice(at + 1)]);
    const parts = draft.split('/');
    for (let index = 1; index < parts.length; index++) { const above = parts.slice(0, index - 1).join('/'); draftFolders.set(above, (draftFolders.get(above) ?? new Set()).add(parts[index - 1]!)); }
  }
  const unlisted: FolderListing = { state: 'ready', entries: [], total: 0 };
  const walk = (folder: string, depth: number, dimmed: boolean, draftOnly = false) => {
    const listing = draftOnly ? unlisted : listings.get(folder);
    if (!listing || listing.state === 'loading' && !listing.entries.length) { rows.push({ path: `${folder}\u0000loading`, name: 'Loading…', depth, parent: folder, folder: false, note: 'loading' }); return; }
    if (listing.state !== 'ready' && listing.state !== 'loading') {
      rows.push({ path: `${folder}\u0000error`, name: listing.state === 'missing' ? 'No longer on disk' : listing.state === 'refused' ? 'Not listed: a link or a protected folder' : listing.error ?? 'This folder cannot be read', depth, parent: folder, folder: false, note: 'error' });
      return;
    }
    const names = new Set(listing.entries.map(entry => entry.name));
    for (const entry of listing.entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      const isFolder = entry.kind === 'folder';
      const dim = dimmed || !!entry.ignored || !!entry.heavy;
      const evidence = isFolder ? undefined : options.marks.get(path);
      rows.push({ path, name: entry.name, depth, parent: folder, folder: isFolder, kind: entry.kind, dim, protected: entry.protected, evidence, size: entry.size, mtime: entry.mtime, activity: isFolder ? options.folders.get(path) : undefined });
      if (isFolder && !entry.protected && opened.has(path)) walk(path, depth + 1, dim);
    }
    for (const name of [...draftFolders.get(folder) ?? []].filter(name => !names.has(name)).sort(collator.compare)) {
      const path = folder ? `${folder}/${name}` : name;
      rows.push({ path, name, depth, parent: folder, folder: true, draft: true, description: 'Folder of a local draft; not created on disk.' });
      if (opened.has(path)) walk(path, depth + 1, false, true);
    }
    for (const name of (drafts.get(folder) ?? []).filter(name => !names.has(name)).sort(collator.compare)) {
      rows.push({ path: folder ? `${folder}/${name}` : name, name, depth, parent: folder, folder: false, kind: 'file', draft: true, description: 'Local draft; file not created on disk.' });
    }
    if (listing.state === 'loading' || listing.entries.length < listing.total) rows.push({ path: `${folder}\u0000more`, name: `Listing ${listing.total.toLocaleString()} entries…`, depth, parent: folder, folder: false, note: 'more' });
    else if (listing.truncated) rows.push({ path: `${folder}\u0000truncated`, name: `Showing the first ${listing.total.toLocaleString()} entries`, depth, parent: folder, folder: false, note: 'truncated' });
  };
  walk('', 0, false);
  appendMissing(rows, opened, options.missing);
  return rows;
}

export function appendMissing(rows: ExplorerRow[], opened: ReadonlySet<string>, missing: readonly MissingItem[]) {
  if (!missing.length) return;
  rows.push({ path: NOT_ON_DISK_GROUP, name: 'Not on disk', depth: 0, parent: '', folder: true, missing: true, count: missing.length, description: `${missing.length} file${missing.length === 1 ? '' : 's'} this session touched that are no longer on disk: deleted, moved, or in a removed checkout. What the agent saw stays readable.` });
  if (opened.has(NOT_ON_DISK_GROUP)) for (const item of missing) rows.push({ path: item.path, name: item.label, depth: 1, parent: NOT_ON_DISK_GROUP, folder: false, kind: 'file', evidence: item.evidence, missing: true, metadata: item.metadata, description: item.description });
}

/** A tree built from paths alone: the Touched filter, and the session's files when the folder cannot be read. */
export function pathRows(paths: readonly { path: string; evidence: string }[], opened: ReadonlySet<string>, options: { base?: string; depth?: number; folders?: ReadonlyMap<string, number> } = {}): ExplorerRow[] {
  const rows: ExplorerRow[] = [];
  type Node = { folders: Map<string, Node>; files: Map<string, string> };
  const tree: Node = { folders: new Map(), files: new Map() };
  for (const { path, evidence } of paths) {
    const parts = path.split('/');
    let node = tree;
    for (const part of parts.slice(0, -1)) { let next = node.folders.get(part); if (!next) { next = { folders: new Map(), files: new Map() }; node.folders.set(part, next); } node = next; }
    if (!node.files.has(parts.at(-1)!)) node.files.set(parts.at(-1)!, evidence);
  }
  const count = (node: Node): number => node.files.size + [...node.folders.values()].reduce((sum, child) => sum + count(child), 0);
  const walk = (node: Node, folder: string, key: string, depth: number) => {
    for (const name of [...node.folders.keys()].sort(collator.compare)) {
      const path = folder ? `${folder}/${name}` : name, id = key ? `${key}/${name}` : name, child = node.folders.get(name)!;
      rows.push({ path: id, name, depth, parent: key, folder: true, kind: 'folder', activity: options.folders?.get(path) ?? count(child) });
      if (opened.has(id)) walk(child, path, id, depth + 1);
    }
    for (const name of [...node.files.keys()].sort(collator.compare)) {
      const id = key ? `${key}/${name}` : name;
      rows.push({ path: id, name, depth, parent: key, folder: false, kind: 'file', evidence: node.files.get(name) });
    }
  };
  walk(tree, '', options.base ?? '', options.depth ?? 0);
  return rows;
}

/**
 * What the session touched when its folder cannot be listed (no reading access, a bundle, a folder that is gone): the
 * session's own checkout as a tree, each other checkout on disk as one folder, and other removed checkouts under Not on disk.
 * When the session's own folder is gone its files still form the tree; the caption says the folder is not on disk.
 */
export function touchedRows(placed: readonly PlacedFile[], opened: ReadonlySet<string>): ExplorerRow[] {
  const own = placed.filter(file => file.group.session);
  const rows = pathRows(own.map(file => ({ path: file.relative, evidence: file.evidence })), opened);
  const others = new Map<string, PlacedFile[]>();
  for (const file of placed) if (!file.group.session && file.group.onDisk === 'present') others.set(file.group.root, [...others.get(file.group.root) ?? [], file]);
  for (const [root, files] of [...others].sort((a, b) => collator.compare(a[1][0]!.group.label, b[1][0]!.group.label))) {
    const group = files[0]!.group, id = GROUP_PREFIX + key(root);
    rows.push({ path: id, name: group.branch ?? group.label, depth: 0, parent: '', folder: true, kind: 'folder', count: files.length, metadata: 'Other checkout', description: `${root} · ${files.length} file${files.length === 1 ? '' : 's'} touched in this checkout` });
    if (opened.has(id)) rows.push(...pathRows(files.map(file => ({ path: file.relative, evidence: file.evidence })), opened, { base: id, depth: 1 }));
  }
  const missing = placed.filter(file => !file.group.session && file.group.onDisk !== 'present');
  appendMissing(rows, opened, missingItems({ marks: new Map(), folders: new Map(), local: [], removed: missing, elsewhere: new Map() }, new Map()));
  return rows;
}

/** Every folder above a path, root first: what must be open for its row to show. */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/'), out = [''];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}

/** The checkout this session's work happened in, when it is on disk and is not the folder being browsed. */
export function workedElsewhere(view: EvidenceView): { group: CheckoutGroup; files: number } | undefined {
  const best = [...view.elsewhere.values()].sort((a, b) => b.files - a.files)[0];
  return best && best.files > view.marks.size ? best : undefined;
}

const units = ['B', 'KB', 'MB', 'GB'];
export function formatBytes(bytes: number): string {
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${unit ? value.toFixed(value < 10 ? 1 : 0) : value} ${units[unit]}`;
}

/** A row's accessible description: what kind of thing it is, as a person would say it. */
export function rowDescription(row: ExplorerRow): string | undefined {
  if (row.description) return row.description;
  const parts: string[] = [];
  if (row.kind === 'link') parts.push('Link; not followed');
  if (row.protected) parts.push('Protected; listed by name only');
  if (row.dim) parts.push(row.folder ? 'Ignored or generated folder' : 'Ignored file');
  if (row.size !== undefined) parts.push(formatBytes(row.size));
  return parts.join(' · ') || undefined;
}
