import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findFiles, folderPath, folderRoute, gitignoreRule, IgnoreRules, listFolder, presentPaths } from '../src/folder-listing.ts';

let dir: string, root: string;
const put = (path: string, text = 'x') => { const file = join(root, ...path.split('/')); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
const link = (target: string, path: string, folder: boolean) => {
  try { symlinkSync(target, join(root, path), folder ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'); return true; } catch { return false; }
};
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drishya-folders-')); root = join(dir, 'repo'); mkdirSync(root); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('gitignore rules', () => {
  const test = (line: string, path: string) => gitignoreRule(line)!.re.test(path);
  it('reads Git patterns', () => {
    expect(test('*.log', 'a/b/c.log')).toBe(true);
    expect(test('/build', 'build')).toBe(true);
    expect(test('/build', 'src/build')).toBe(false);
    expect(test('docs/*.md', 'docs/a.md')).toBe(true);
    expect(test('docs/*.md', 'docs/x/a.md')).toBe(false);
    expect(test('**/cache', 'a/b/cache')).toBe(true);
    expect(test('a/**/z', 'a/z')).toBe(true);
    expect(test('a/**/z', 'a/b/c/z')).toBe(true);
    expect(test('out/**', 'out/x/y')).toBe(true);
    expect(test('file[0-9].txt', 'file3.txt')).toBe(true);
    expect(test('file[!0-9].txt', 'file3.txt')).toBe(false);
    expect(test('\\#hash', '#hash')).toBe(true);
    expect(gitignoreRule('# comment')).toBeUndefined();
    expect(gitignoreRule('   ')).toBeUndefined();
    expect(gitignoreRule('!keep.log')!.negate).toBe(true);
    expect(gitignoreRule('logs/')!.dirOnly).toBe(true);
  });
  it('lets a later rule and a deeper file re-include, but never inside an ignored folder', async () => {
    put('.gitignore', '*.log\n!keep.log\nskip/\n');
    put('sub/.gitignore', '!sub.log\n');
    const rules = new IgnoreRules(root);
    expect(await rules.matches('a.log', false)).toBe(true);
    expect(await rules.matches('keep.log', false)).toBe(false);
    expect(await rules.matches('sub/sub.log', false)).toBe(false);
    expect(await rules.matches('sub/other.log', false)).toBe(true);
    expect(await rules.folder('skip')).toBe(true);
    expect(await rules.folder('skip/inner')).toBe(true);
    expect(await rules.matches('skip', false)).toBe(false); // folder-only rule
  });
});

describe('listing one folder', () => {
  it('lists every file and empty folder, folders first, in reading order, with flags', async () => {
    put('.gitignore', '.local/\n*.tmp\n');
    put('src/a.ts'); put('README.md', 'hello'); put('image.png'); put('yarn.lock'); put('file10.txt'); put('file2.txt'); put('x.tmp');
    put('node_modules/pkg/index.js'); put('.local/notes.txt'); put('.env', 'SECRET=1'); put('.git/HEAD', 'ref');
    mkdirSync(join(root, 'empty'));
    const page = await listFolder(root, '');
    expect(page.entries.map(entry => entry.name)).toEqual(['.local', 'empty', 'node_modules', 'src', '.env', '.gitignore', 'file2.txt', 'file10.txt', 'image.png', 'README.md', 'x.tmp', 'yarn.lock']);
    const by = new Map(page.entries.map(entry => [entry.name, entry]));
    expect(by.get('.local')).toMatchObject({ kind: 'folder', ignored: true });
    expect(by.get('node_modules')).toMatchObject({ kind: 'folder', heavy: true });
    expect(by.get('empty')).toEqual({ name: 'empty', kind: 'folder' });
    expect(by.get('x.tmp')!.ignored).toBe(true);
    expect(by.get('README.md')).toMatchObject({ kind: 'file', size: 5 });
    expect(by.get('README.md')!.mtime).toBeGreaterThan(0);
    // Protected files show by name only: no size, no time.
    expect(by.get('.env')).toEqual({ name: '.env', kind: 'file', protected: true });
    expect(page).toMatchObject({ total: 12, hasMore: false, ignored: false, truncated: false });
  });
  it('marks everything inside an ignored folder as ignored', async () => {
    put('.gitignore', 'gen/\n'); put('gen/deep/a.ts');
    expect((await listFolder(root, 'gen')).ignored).toBe(true);
    expect((await listFolder(root, 'gen/deep')).entries[0]).toMatchObject({ name: 'a.ts', ignored: true });
  });
  // Creating files one by one is slow on a CI runner with a virus scanner, so the folder is made once, in one folder, with
  // enough entries for three pages; the explicit limit only keeps a slow disk from failing a correct listing.
  it('pages a large folder in order', { timeout: 60_000 }, async () => {
    mkdirSync(join(root, 'big'));
    for (let i = 0; i < 1_200; i++) writeFileSync(join(root, 'big', `f${i}.txt`), 'x');
    const first = await listFolder(root, 'big', 0, 500), last = await listFolder(root, 'big', 1_000, 500);
    expect(first).toMatchObject({ total: 1_200, hasMore: true, start: 0 });
    expect(first.entries[0]!.name).toBe('f0.txt');
    expect(first.entries[499]!.name).toBe('f499.txt');
    expect(last.entries.length).toBe(200);
    expect(last.hasMore).toBe(false);
    expect(last.entries.at(-1)!.name).toBe('f1199.txt');
  });
  it('lists a root reached through a linked parent, while a link inside it is still refused', async () => {
    put('src/a.ts');
    mkdirSync(join(dir, 'elsewhere')); writeFileSync(join(dir, 'elsewhere', 'secret.txt'), 'x');
    const via = join(dir, 'via');
    try { symlinkSync(dir, via, process.platform === 'win32' ? 'junction' : 'dir'); } catch { return; } // links unavailable here
    const reached = join(via, 'repo'); // the macOS shape: the folder was approved as /var/…, which is really /private/var/…
    expect((await listFolder(reached, '')).entries.map(entry => entry.name)).toEqual(['src']);
    expect((await listFolder(reached, 'src')).entries.map(entry => entry.name)).toEqual(['a.ts']);
    expect(await presentPaths(reached, ['src/a.ts', 'src/none.ts'])).toEqual([true, false]);
    expect((await findFiles(reached, 'a.ts')).paths).toEqual([{ path: 'src/a.ts' }]);
    if (link(join(dir, 'elsewhere'), 'out-link', true)) await expect(listFolder(reached, 'out-link')).rejects.toMatchObject({ status: 403 });
  });
  it.skipIf(process.platform !== 'win32')('lists a root given by its short Windows name, in any case', async () => {
    // A name over eight characters gets an 8.3 short name (`A-LONG~1`) where the volume makes them, as the runner's profile does.
    root = join(dir, 'a-long-parent-folder-name', 'repo'); mkdirSync(root, { recursive: true });
    put('src/a.ts');
    let short = '';
    short = (spawnSync('cmd', ['/d', '/s', '/c', `for %I in ("${root}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).stdout ?? '').trim().replace(/^"|"$/g, '');
    const reached = [root.toUpperCase(), ...short && short.toLowerCase() !== root.toLowerCase() ? [short] : []];
    for (const form of reached) expect((await listFolder(form, 'src')).entries.map(entry => entry.name)).toEqual(['a.ts']);
    expect(await presentPaths(reached.at(-1)!, ['src/a.ts'])).toEqual([true]);
  });
  it('refuses traversal, absolute paths, Git internals and protected folders', async () => {
    for (const bad of ['..', '../x', 'a/../b', './a', '/etc', 'C:/Windows', 'a\\b', 'a//b', '.git', 'src/.git', 'a:b']) expect(() => folderPath(bad), bad).toThrow();
    put('config/credentials/token.txt');
    expect(() => folderPath('config/credentials')).toThrow(/protected/);
    expect(folderPath('src/deep')).toBe('src/deep');
    expect(folderPath(null)).toBe('');
  });
  it('lists links as links and never follows them, in or out of the root', async () => {
    mkdirSync(join(dir, 'outside')); writeFileSync(join(dir, 'outside', 'secret.txt'), 'x');
    put('src/a.ts');
    const made = link(join(dir, 'outside'), 'out-link', true) && link(join(root, 'src'), 'in-link', true);
    if (!made) return; // links unavailable on this machine
    const page = await listFolder(root, '');
    expect(page.entries.find(entry => entry.name === 'out-link')).toEqual({ name: 'out-link', kind: 'link' });
    await expect(listFolder(root, 'out-link')).rejects.toMatchObject({ status: 403 });
    await expect(listFolder(root, 'in-link')).rejects.toMatchObject({ status: 403 });
    expect(await presentPaths(root, ['out-link/secret.txt', 'in-link/a.ts', 'out-link', 'src/a.ts'])).toEqual([false, false, true, true]);
    expect((await findFiles(root, 'secret')).paths).toEqual([]);
  });
  it('says a missing folder is not on disk', async () => {
    await expect(listFolder(root, 'gone')).rejects.toMatchObject({ status: 404 });
  });
});

describe('present and find', () => {
  it('answers which recorded paths exist now', async () => {
    put('src/a.ts'); put('.env'); put('credentials/inner.txt');
    expect(await presentPaths(root, ['src/a.ts', 'src/b.ts', '../repo/src/a.ts', '', '.git/HEAD', '.env', 'credentials/inner.txt'])).toEqual([true, false, false, false, false, true, false]);
  });
  it('finds files by path, skipping ignored, dependency and protected folders', async () => {
    put('.gitignore', 'gen/\n'); put('src/widget.ts'); put('docs/widget.md'); put('gen/widget.ts'); put('node_modules/widget/index.js'); put('credentials/widget');
    const found = await findFiles(root, 'WIDGET');
    expect(found.paths.map(item => item.path).sort()).toEqual(['docs/widget.md', 'src/widget.ts']);
    expect(found.partial).toBe(false);
    for (let i = 0; i < 30; i++) put(`many/widget${i}.ts`);
    expect(await findFiles(root, 'widget', 5)).toMatchObject({ limited: true });
    expect((await findFiles(root, 'widget', 200, { entries: 3, ms: 1_000 })).partial).toBe(true);
  });
});

describe('the route', () => {
  const url = (path: string) => new URL(`http://x/v1/recordings/r/workspace/${path}`);
  it('needs the workspace approval for every route and rechecks it afterwards', async () => {
    put('src/a.ts');
    const refused = { root: async () => { throw Object.assign(new Error('approve this session workspace first'), { status: 403 }); } };
    for (const [sub, method] of [['folder', 'GET'], ['find', 'GET'], ['present', 'POST']] as const) {
      await expect(folderRoute(refused, 'r', sub, method, url(`${sub}?q=a`), async () => ({ paths: ['src/a.ts'] }))).rejects.toMatchObject({ status: 403 });
    }
    let calls = 0;
    const revokedDuring = { root: async () => (calls++ ? join(dir, 'elsewhere') : root) };
    await expect(folderRoute(revokedDuring, 'r', 'folder', 'GET', url('folder'), async () => ({}))).rejects.toMatchObject({ status: 403 });
    const approved = { root: async () => root };
    expect(await folderRoute(approved, 'r', 'folder', 'GET', url('folder?path=src'), async () => ({}))).toMatchObject({ entries: [{ name: 'a.ts' }] });
    await expect(folderRoute(approved, 'r', 'present', 'POST', url('present'), async () => ({ paths: 'src/a.ts' }))).rejects.toMatchObject({ status: 400 });
    await expect(folderRoute(approved, 'r', 'folder', 'GET', url('folder?path=..'), async () => ({}))).rejects.toMatchObject({ status: 403 });
    await expect(folderRoute(approved, 'r', 'folder', 'GET', url('folder?count=999999'), async () => ({}))).rejects.toMatchObject({ status: 400 });
  });
});
