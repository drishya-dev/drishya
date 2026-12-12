import { describe, expect, it } from 'vitest';
import { NOT_ON_DISK_GROUP, ancestorsOf, checkoutGroups, diskRows, evidenceLocation, evidenceView, missingItems, pathRows, placeEvidence, relativeTo, rowDescription, touchedRows, workedElsewhere, type FolderListing } from '../src/lib/folder-explorer.ts';
import type { RecordedFileRoot } from '../src/lib/worktree-files.ts';

const ready = (entries: FolderListing['entries'], extra: Partial<FolderListing> = {}): FolderListing => ({ state: 'ready', entries, total: entries.length, ...extra });
const file = (path: string, ...roles: string[]) => ({ path, roles: roles.length ? roles : ['read'] });

// The shape of the real session that prompted #602: the session's main checkout, an agent worktree inside it that is now
// removed, and two nested cwds of that worktree recorded as separate roots.
const main = 'C:\\work\\drishya';
const roots: RecordedFileRoot[] = [
  { root: main, prefix: 'worktree-aaaaaaaaaa', onDisk: 'present', branch: 'claude/x' },
  { root: `${main}\\.local\\wt-one`, prefix: 'worktree-bbbbbbbbbb', onDisk: 'removed', branch: 'claude/one' },
  { root: `${main}\\.local\\wt-one\\apps\\ui`, prefix: 'worktree-cccccccccc', onDisk: 'removed', branch: 'claude/one' },
  { root: 'C:\\agents\\worker', prefix: 'worktree-dddddddddd', onDisk: 'present', branch: 'feature' },
];

describe('placing the session’s files', () => {
  it('folds a nested cwd of the same checkout into it, so a removed worktree is listed once', () => {
    const group = checkoutGroups(roots, main);
    expect(group(`${main}\\.local\\wt-one\\apps\\ui`)!.root).toBe(`${main}\\.local\\wt-one`);
    expect(group(`${main}\\src`)!.root).toBe(main);
    expect(group(`${main}\\src`)!.session).toBe(true);
    const placed = placeEvidence([file('worktree-bbbbbbbbbb/apps/ui/a.ts'), file('worktree-cccccccccc/a.ts'), file('worktree-cccccccccc/b.ts', 'write')], roots, main);
    expect(placed.map(item => [item.group.label, item.relative])).toEqual([['wt-one', 'apps/ui/a.ts'], ['wt-one', 'apps/ui/b.ts']]);
    const view = evidenceView(placed, main);
    const items = missingItems(view, new Map());
    expect(items.map(item => item.label)).toEqual(['apps/ui/a.ts', 'apps/ui/b.ts']);
    expect(items.every(item => item.metadata === 'claude/one' && item.path.startsWith(NOT_ON_DISK_GROUP + '/'))).toBe(true);
  });
  it('keeps a worktree inside the main folder as its own checkout, and offers it when the work happened there', () => {
    const nested: RecordedFileRoot[] = [roots[0]!, { root: `${main}\\.claude\\worktrees\\task`, prefix: 'worktree-eeeeeeeeee', onDisk: 'present', branch: 'claude/task', checkout: true }, { root: `${main}\\apps\\ui`, prefix: 'worktree-1111111111', onDisk: 'present' }];
    const group = checkoutGroups(nested, main);
    expect(group(`${main}\\.claude\\worktrees\\task\\src`)!.label).toBe('task');
    expect(group(`${main}\\apps\\ui\\src`)!.root).toBe(main);
    const placed = placeEvidence([file('worktree-eeeeeeeeee/a.ts', 'write'), file('worktree-eeeeeeeeee/b.ts'), file('worktree-1111111111/c.ts')], nested, main);
    expect(placed.map(item => [item.group.label, item.relative])).toEqual([['task', 'a.ts'], ['task', 'b.ts'], ['drishya', 'apps/ui/c.ts']]);
    const view = evidenceView(placed, main);
    // Physically inside the main folder, so marked there too; the offer comes from where the work was.
    expect([...view.marks.keys()]).toEqual(['.claude/worktrees/task/a.ts', '.claude/worktrees/task/b.ts', 'apps/ui/c.ts']);
  });
  it('never places search output, mentions or an unknown namespace', () => {
    const placed = placeEvidence([file('App.tsx', 'search-hit'), file('docs/x.md', 'mentioned'), file('worktree-ffffffffff/a.ts'), file('/abs/a.ts'), file('../up.ts'), file('src/a.ts')], roots, main);
    expect(placed.map(item => item.evidence)).toEqual(['src/a.ts']);
  });
  it('marks rows in the browsed folder by their current path, with the captured path as identity', () => {
    const placed = placeEvidence([file('src/a.ts', 'read', 'write'), file('worktree-aaaaaaaaaa/src/b.ts'), file('worktree-dddddddddd/lib/c.ts')], roots, main);
    const view = evidenceView(placed, 'c:/work/drishya');
    expect([...view.marks]).toEqual([['src/a.ts', 'src/a.ts'], ['src/b.ts', 'worktree-aaaaaaaaaa/src/b.ts']]);
    expect(view.folders.get('src')).toBe(2);
    expect([...view.elsewhere.values()].map(item => [item.group.label, item.files])).toEqual([['worker', 1]]);
    // Browsing the worker checkout instead: its file is marked there and the main files are elsewhere.
    const worker = evidenceView(placed, 'C:\\agents\\worker');
    expect([...worker.marks.keys()]).toEqual(['lib/c.ts']);
    expect(workedElsewhere(worker)).toMatchObject({ files: 2, group: { session: true } });
  });
  it('puts a deleted file under Not on disk only when the disk says it is gone', () => {
    const view = evidenceView(placeEvidence([file('src/a.ts'), file('src/gone.ts', 'write')], roots, main), main);
    expect(missingItems(view, new Map([['src/a.ts', true], ['src/gone.ts', false]])).map(item => item.label)).toEqual(['src/gone.ts']);
    expect(missingItems(view, new Map())).toEqual([]); // not yet confirmed: nothing claimed missing
  });
  it('locates captured folders and paths on disk', () => {
    expect(evidenceLocation('worktree-dddddddddd/lib', roots, main)).toBe('C:/agents/worker/lib');
    expect(evidenceLocation('src', roots, main)).toBe('C:/work/drishya/src');
    expect(evidenceLocation('worktree-0000000000/x', roots, main)).toBeUndefined();
    expect(relativeTo('C:/WORK/drishya/src/a.ts', 'c:\\work\\drishya')).toBe('src/a.ts');
    expect(relativeTo('/home/a/repo/x', '/home/a/Repo')).toBeUndefined();
    expect(relativeTo('C:/work/drishya', 'C:/work/drishya')).toBeUndefined();
    expect(ancestorsOf('a/b/c.ts')).toEqual(['', 'a', 'a/b']);
  });
});

describe('rows', () => {
  const listings = new Map<string, FolderListing>([
    ['', ready([{ name: 'empty', kind: 'folder' }, { name: 'node_modules', kind: 'folder', heavy: true }, { name: 'src', kind: 'folder' }, { name: '.env', kind: 'file', protected: true }, { name: 'logo.png', kind: 'file', size: 2048 }, { name: 'yarn.lock', kind: 'file' }, { name: 'link', kind: 'link' }])],
    ['src', ready([{ name: 'a.ts', kind: 'file' }, { name: 'gen', kind: 'folder', ignored: true }])],
    ['src/gen', ready([{ name: 'out.ts', kind: 'file' }])],
    ['empty', ready([])],
  ]);
  it('lists the folder as it is, with marks on the right rows and dimmed ignored entries', () => {
    const rows = diskRows(listings, new Set(['', 'src', 'src/gen', 'empty']), { marks: new Map([['src/a.ts', 'src/a.ts']]), folders: new Map([['src', 1]]), missing: [] });
    expect(rows.map(row => `${'  '.repeat(row.depth)}${row.name}`)).toEqual(['empty', 'node_modules', 'src', '  a.ts', '  gen', '    out.ts', '.env', 'logo.png', 'yarn.lock', 'link']);
    const by = new Map(rows.map(row => [row.path, row]));
    expect(by.get('src/a.ts')!.evidence).toBe('src/a.ts');
    expect(by.get('src')!.activity).toBe(1);
    expect(by.get('src/gen/out.ts')!.dim).toBe(true);
    expect(by.get('node_modules')!.dim).toBe(true);
    expect(by.get('.env')!.protected).toBe(true);
    expect(rowDescription(by.get('logo.png')!)).toBe('2.0 KB');
    expect(rowDescription(by.get('link')!)).toBe('Link; not followed');
    expect(rows.some(row => row.missing)).toBe(false);
  });
  it('shows a quiet row while a folder loads, a status for one that cannot be read, and the rest of a large folder coming', () => {
    const rows = diskRows(new Map([['', ready([{ name: 'a', kind: 'folder' }, { name: 'b', kind: 'folder' }, { name: 'c', kind: 'folder' }])], ['b', { state: 'missing', entries: [], total: 0 }], ['c', { state: 'loading', entries: [{ name: 'x', kind: 'file' }], total: 12_000 }]]), new Set(['', 'a', 'b', 'c']), { marks: new Map(), folders: new Map(), missing: [] });
    expect(rows.filter(row => row.note).map(row => [row.parent, row.note, row.name])).toEqual([['a', 'loading', 'Loading…'], ['b', 'error', 'No longer on disk'], ['c', 'more', 'Listing 12,000 entries…']]);
  });
  it('adds drafts that are not on disk yet, and the Not on disk group last', () => {
    const missing = [{ path: `${NOT_ON_DISK_GROUP}/src/gone.ts`, evidence: 'src/gone.ts', label: 'src/gone.ts', description: 'gone' }];
    const closed = diskRows(listings, new Set(['', 'src']), { marks: new Map(), folders: new Map(), drafts: ['src/new.ts', 'src/a.ts'], missing });
    expect(closed.filter(row => row.draft).map(row => row.path)).toEqual(['src/new.ts']);
    const nested = diskRows(listings, new Set(['', 'new', 'new/nested']), { marks: new Map(), folders: new Map(), drafts: ['new/nested/draft.ts'], missing: [] });
    expect(nested.filter(row => row.draft).map(row => [row.path, row.folder, row.depth])).toEqual([['new', true, 0], ['new/nested', true, 1], ['new/nested/draft.ts', false, 2]]);
    expect(closed.at(-1)).toMatchObject({ path: NOT_ON_DISK_GROUP, name: 'Not on disk', count: 1, folder: true });
    const open = diskRows(listings, new Set(['', NOT_ON_DISK_GROUP]), { marks: new Map(), folders: new Map(), missing });
    expect(open.at(-1)).toMatchObject({ name: 'src/gone.ts', missing: true, evidence: 'src/gone.ts', depth: 1 });
  });
  it('lists a 10k-entry folder in one pass', () => {
    const entries = Array.from({ length: 10_000 }, (_, i) => ({ name: `f${i}.ts`, kind: 'file' as const }));
    const began = performance.now();
    const rows = diskRows(new Map([['', ready([{ name: 'big', kind: 'folder' }])], ['big', ready(entries)]]), new Set(['', 'big']), { marks: new Map(), folders: new Map(), missing: [] });
    expect(rows.length).toBe(10_001);
    expect(performance.now() - began).toBeLessThan(250);
  });
  it('builds the session’s touched files when the folder cannot be read', () => {
    const placed = placeEvidence([file('src/a.ts'), file('src/b/c.ts'), file('worktree-dddddddddd/lib/c.ts'), file('worktree-bbbbbbbbbb/x.ts')], roots, main);
    const rows = touchedRows(placed, new Set(['']));
    expect(rows.map(row => row.name)).toEqual(['src', 'feature', 'Not on disk']);
    expect(rows[0]).toMatchObject({ folder: true, activity: 2 });
    expect(rows[1]).toMatchObject({ metadata: 'Other checkout', count: 1 });
    const open = touchedRows(placed, new Set(['', 'src', 'src/b', rows[1]!.path]));
    expect(open.map(row => `${row.depth}${row.name}`)).toEqual(['0src', '1b', '2c.ts', '1a.ts', '0feature', '1lib', 'Not on disk'].map(value => value === 'Not on disk' ? '0Not on disk' : value));
  });
  it('keeps the session’s files as the tree when its own folder is gone', () => {
    const gone: RecordedFileRoot[] = [{ root: '/home/dev/shop', prefix: 'worktree-9999999999', onDisk: 'removed' }];
    const placed = placeEvidence([file('src/checkout/guard.ts'), file('src/cart/discount.ts')], gone, '/home/dev/shop');
    expect(touchedRows(placed, new Set(['', 'src', 'src/checkout'])).map(row => row.path)).toEqual(['src', 'src/cart', 'src/checkout', 'src/checkout/guard.ts']);
  });
  it('builds a plain tree from paths', () => {
    const rows = pathRows([{ path: 'b.ts', evidence: 'b.ts' }, { path: 'a/z.ts', evidence: 'a/z.ts' }, { path: 'a/y/x.ts', evidence: 'a/y/x.ts' }], new Set(['', 'a', 'a/y']));
    expect(rows.map(row => row.path)).toEqual(['a', 'a/y', 'a/y/x.ts', 'a/z.ts', 'b.ts']);
  });
});
