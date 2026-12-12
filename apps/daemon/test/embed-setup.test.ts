import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
// This session may itself be an app with a pane: setup would then try to open a real one.
process.env.DRISHYA_HOST = 'terminal';
import { findProjectRoot, hookCommandFor, runSetup } from '../src/embed-setup.ts';

it('formats per-harness commands correctly on Windows and POSIX (including Codex PowerShell `&` quoting)', () => {
  const winNode = 'C:\\Program Files\\nodejs\\node.exe';
  const winCli = 'C:\\Users\\Alice Smith\\npm\\node_modules\\drishya\\apps\\daemon\\src\\cli.mjs';
  expect(hookCommandFor('codex', winNode, winCli, 'win32')).toBe(`& '${winNode}' '${winCli}' hook codex`);
  expect(hookCommandFor('claude-code', winNode, winCli, 'win32')).toBe(`"${winNode}" "${winCli}" hook claude-code`);
  expect(hookCommandFor('antigravity', winNode, winCli, 'win32')).toBe(`"${winNode}" "${winCli}" hook antigravity`);
  expect(hookCommandFor('codex', '/usr/local/bin/node', "/opt/o'neil/cli.mjs", 'linux')).toBe("'/usr/local/bin/node' '/opt/o'\\''neil/cli.mjs' hook codex");
  for (const bad of ['C:\\evil"calc\\cli.mjs', 'C:\\dir\\%TEMP%\\cli.mjs', 'C:\\dir\\!var!\\cli.mjs', 'C:\\trailing\\', 'C:\\bad\nline\\cli.mjs']) {
    expect(() => hookCommandFor('claude-code', winNode, bad, 'win32')).toThrow();
  }
  expect(() => hookCommandFor('codex', winNode, 'C:\\bad\nline\\cli.mjs', 'win32')).toThrow();
});

it('installs, keeps idempotent, preserves existing settings/hooks, and cleanly removes all three harnesses', () => {
  const root = mkdtempSync(join(tmpdir(), 'drishya-setup-'));
  try {
    const claudeHome = join(root, '.claude');
    const codexHome = join(root, '.codex');
    const agConfig = join(root, '.gemini', 'config');
    const cliPath = join(root, 'pkg', 'apps', 'daemon', 'src', 'cli.mjs');
    mkdirSync(claudeHome, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(agConfig), { recursive: true });
    mkdirSync(join(root, 'pkg', 'apps', 'daemon', 'src'), { recursive: true });
    writeFileSync(cliPath, '// cli');

    // Seed pre-existing user hooks & unrelated config that setup must preserve untouched.
    writeFileSync(join(claudeHome, 'settings.json'), JSON.stringify({
      theme: 'dark',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo guard' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo custom-prompt-check' }] }],
      },
    }, null, 2));
    writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo codex-user-hook' }] }],
      },
    }, null, 2));

    const env = { home: root, claudeHome, codexHome, antigravityConfig: agConfig, nodePath: '/usr/bin/node', cliPath, platform: 'linux' as const };

    // Dry run touches nothing.
    const dry = runSetup(['claude-code', 'codex', 'antigravity'], { dryRun: true }, env);
    expect(dry.map(a => a.status)).toEqual(['would-install', 'would-install', 'would-install']);
    expect(existsSync(join(agConfig, 'plugins', 'drishya'))).toBe(false);

    // Install writes all three cleanly.
    const installed = runSetup(['claude-code', 'codex', 'antigravity'], {}, env);
    expect(installed.map(a => a.status)).toEqual(['installed', 'installed', 'installed']);

    const claudeJson = JSON.parse(readFileSync(join(claudeHome, 'settings.json'), 'utf8'));
    expect(claudeJson.theme).toBe('dark');
    expect(claudeJson.hooks.PreToolUse).toHaveLength(1);
    expect(claudeJson.hooks.UserPromptSubmit).toHaveLength(2);

    const codexJson = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8'));
    expect(codexJson.hooks.UserPromptSubmit).toHaveLength(2);

    const agManifest = JSON.parse(readFileSync(join(agConfig, 'plugins', 'drishya', 'plugin.json'), 'utf8'));
    expect(agManifest.name).toBe('drishya');
    expect(existsSync(join(agConfig, 'plugins', 'drishya', 'hooks.json'))).toBe(false);
    expect(readFileSync(join(agConfig, 'plugins', 'drishya', 'skills', 'drishya', 'SKILL.md'), 'utf8')).toContain(cliPath);
    expect(readFileSync(join(claudeHome, 'skills', 'drishya', 'SKILL.md'), 'utf8')).toContain(cliPath);
    expect(readFileSync(join(codexHome, 'skills', 'drishya', 'SKILL.md'), 'utf8')).toContain(cliPath);

    // Second run is idempotent.
    const again = runSetup(['claude-code', 'codex', 'antigravity'], {}, env);
    expect(again.map(a => a.status)).toEqual(['unchanged', 'unchanged', 'unchanged']);

    // Removal deletes only Drishya entries and removes plugin folder + managed skills.
    const removed = runSetup(['claude-code', 'codex', 'antigravity'], { remove: true }, env);
    expect(removed.map(a => a.status)).toEqual(['removed', 'removed', 'removed']);
    expect(existsSync(join(claudeHome, 'skills', 'drishya', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(codexHome, 'skills', 'drishya', 'SKILL.md'))).toBe(false);
    expect(JSON.parse(readFileSync(join(claudeHome, 'settings.json'), 'utf8')).hooks.UserPromptSubmit).toEqual([
      { hooks: [{ type: 'command', command: 'echo custom-prompt-check' }] },
    ]);
    expect(JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).hooks.UserPromptSubmit).toEqual([
      { hooks: [{ type: 'command', command: 'echo codex-user-hook' }] },
    ]);
    expect(existsSync(join(agConfig, 'plugins', 'drishya'))).toBe(false);

    // Removing when already absent reports absent.
    const removedAgain = runSetup(['claude-code', 'codex', 'antigravity'], { remove: true }, env);
    expect(removedAgain.map(a => a.status)).toEqual(['absent', 'absent', 'absent']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('--project writes into the repository\'s own harness folders, lists every file, keeps them out of commits, and removes cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'drishya-setup-project-'));
  const pathBefore = process.env.PATH;
  try {
    const repo = join(root, 'repo'), home = join(root, 'home'), cliPath = join(root, 'pkg', 'cli.mjs');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    mkdirSync(join(root, 'pkg'), { recursive: true });
    writeFileSync(cliPath, '// cli');
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '# keep\n*.log\n');
    expect(findProjectRoot(join(repo, 'src', 'deep'))).toBe(repo);
    expect(() => findProjectRoot(root)).toThrow(/git repository/);
    const env = { home, claudeHome: join(home, '.claude'), codexHome: join(home, '.codex'), antigravityConfig: join(home, '.gemini', 'config'), nodePath: '/usr/bin/node', cliPath, platform: 'linux' as const, projectRoot: repo };
    const all = ['claude-code', 'codex', 'antigravity'] as const;

    const dry = runSetup([...all], { dryRun: true }, env);
    expect(dry.flatMap(a => a.files).sort()).toEqual([
      join(repo, '.agent', 'skills', 'drishya', 'SKILL.md'), join(repo, '.agents', 'skills', 'drishya', 'SKILL.md'), join(repo, '.claude', 'settings.local.json'),
      join(repo, '.claude', 'skills', 'drishya', 'SKILL.md'), join(repo, '.codex', 'hooks.json'), join(repo, '.git', 'info', 'exclude'),
    ].sort());
    expect(existsSync(join(repo, '.claude'))).toBe(false); // a dry run writes nothing

    // With `drishya` on PATH a project skill names it; without, it carries this machine's paths (checked below).
    const bin = join(root, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'drishya'), ''); writeFileSync(join(bin, 'drishya.cmd'), '');
    process.env.PATH = bin; // restored in the finally below
    const done = runSetup([...all], {}, env);
    expect(done.map(a => a.status)).toEqual(['installed', 'installed', 'installed', 'installed']);
    // Nothing user-level was touched, and the hook paths are absolute while the project skill names no machine path.
    expect(existsSync(home)).toBe(false);
    expect(JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command).toContain(cliPath);
    expect(readFileSync(join(repo, '.claude', 'skills', 'drishya', 'SKILL.md'), 'utf8')).not.toContain(cliPath);
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/settings.local.json');
    expect(runSetup([...all], {}, env).map(a => a.status)).toEqual(['unchanged', 'unchanged', 'unchanged']);

    runSetup([...all], { remove: true }, env);
    expect(existsSync(join(repo, '.claude', 'skills', 'drishya'))).toBe(false);
    expect(existsSync(join(repo, '.codex', 'hooks.json'))).toBe(false);
    expect(existsSync(join(repo, '.agent', 'skills', 'drishya'))).toBe(false);
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toBe('# keep\n*.log\n');
  } finally {
    process.env.PATH = pathBefore;
    rmSync(root, { recursive: true, force: true });
  }
});

it('--link writes the hook command with --link, and only then', () => {
  expect(hookCommandFor('claude-code', '/usr/bin/node', '/opt/d/cli.mjs', 'linux', true)).toBe("'/usr/bin/node' '/opt/d/cli.mjs' hook claude-code --link");
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const cli = 'C:\\Users\\Alice\\cli.mjs';
  expect(hookCommandFor('codex', node, cli, 'win32', true)).toBe(`& '${node}' '${cli}' hook codex --link`);
  expect(hookCommandFor('claude-code', '/usr/bin/node', '/opt/d/cli.mjs', 'linux')).not.toMatch(/--link/);
});

it('the installed skill hands the link to the host\'s own pane, never to a system browser it starts itself', () => {
  const root = mkdtempSync(join(tmpdir(), 'drishya-setup-skill-'));
  try {
    const cliPath = join(root, 'pkg', 'cli.mjs');
    const env = { home: root, claudeHome: join(root, '.claude'), codexHome: join(root, '.codex'), antigravityConfig: join(root, '.gemini', 'config'), nodePath: '/usr/bin/node', cliPath, platform: 'linux' as const };
    runSetup(['claude-code', 'codex'], {}, env);
    const claude = readFileSync(join(root, '.claude', 'skills', 'drishya', 'SKILL.md'), 'utf8');
    const codex = readFileSync(join(root, '.codex', 'skills', 'drishya', 'SKILL.md'), 'utf8');
    for (const skill of [claude, codex]) {
      expect(skill).toContain('--json --home-if-missing');
      expect(skill).toContain('"pane":true');
      expect(skill).toMatch(/Do not open a system browser/);
      expect(skill).toContain("/usr/bin/node'"); // the exact node and cli, not a bare drishya on PATH
    }
    expect(claude).toContain('preview_start');
    expect(claude).toContain('--session "${CLAUDE_SESSION_ID}" --harness claude-code');
    expect(codex).toContain('--session "$CODEX_THREAD_ID" --harness codex');
    // The ChatGPT app's model is told the Browser plugin's calls for its own in-app browser, and to stop once the link is open.
    // Only the Claude skill knows the hook may have made the link already (the Codex hook asks for none yet).
    expect(claude).toContain('"Drishya pane link (one use, valid 60 seconds):"');
    expect(codex).not.toContain('Drishya pane link');
    expect(codex).toContain("agent.browsers.get('iab')");
    expect(codex).toContain('t.goto(url)');
    for (const skill of [claude, codex]) {
      expect(skill).toContain('Do not look at the page afterwards');
      expect(skill).not.toMatch(/xdg-open|start "|Start-Process|open -a/); // no way to start a browser of its own
      expect(skill.length).toBeLessThan(2600); // short: it is read on every /drishya that reaches the model
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('one step from nothing: a copy running from npx is installed globally first, and hooks point at the installed copy', async () => {
  const { inNpxCache, installGlobally, setupCommand } = await import('../src/embed-setup.ts');
  expect(inNpxCache(String.raw`C:\Users\a\AppData\Local\npm-cache\_npx\abc123\node_modules\drishya\apps\daemon\src\cli.mjs`)).toBe(true);
  expect(inNpxCache('/home/a/.npm/_npx/abc/node_modules/drishya/cli.mjs')).toBe(true);
  expect(inNpxCache('/usr/lib/node_modules/drishya/apps/daemon/src/cli.mjs')).toBe(false);
  const root = mkdtempSync(join(tmpdir(), 'drishya-install-'));
  try {
    const cli = join(root, 'global', 'drishya', 'apps', 'daemon', 'src', 'cli.mjs');
    mkdirSync(join(root, 'global', 'drishya', 'apps', 'daemon', 'src'), { recursive: true });
    writeFileSync(cli, '// cli');
    const calls: string[][] = [];
    const ok = async (args: string[]) => { calls.push(args); return args[0] === 'root' ? { status: 0, stdout: `${join(root, 'global')}\n` } : { status: 0 }; };
    expect(await installGlobally('1.2.3', ok)).toEqual({ cliPath: cli });
    expect(calls).toEqual([['install', '-g', 'drishya@1.2.3'], ['root', '-g']]);
    // A failed install writes nothing and says so; nothing is registered for a copy that is not there.
    expect((await installGlobally('1.2.3', async () => ({ status: 1 }))).error).toMatch(/npm install -g drishya@1\.2\.3 failed/);
    expect((await installGlobally('1.2.3', async (args) => args[0] === 'root' ? { status: 0, stdout: `${join(root, 'nowhere')}\n` } : { status: 0 })).error).toMatch(/missing/);
    expect((await installGlobally('1.2.3', async () => ({ status: null, error: 'ENOENT' }))).error).toMatch(/ENOENT/);

    // `setup --install` installs, then registers for the installed copy, into a temporary home.
    const home = join(root, 'home');
    mkdirSync(home);
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home; process.env.USERPROFILE = home;
    const lines: string[] = [];
    const log = console.log; console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try { await setupCommand(['--harness', 'claude-code', '--install'], () => ({ cliPath: cli })); }
    finally { console.log = log; process.env.HOME = saved.HOME; process.env.USERPROFILE = saved.USERPROFILE; }
    expect(lines.join('\n')).toContain('npm install -g drishya@');
    const settingsPath = join(process.env.DRISHYA_CLAUDE_HOME ?? join(home, '.claude'), 'settings.json'); // the test setup points it at a synthetic home
    const settings = readFileSync(settingsPath, 'utf8');
    expect(settings).toContain(JSON.stringify(cli).slice(1, -1)); // the installed copy, as the JSON file spells it
    // And a failed install stops before any file is written.
    const home2 = join(root, 'home2'); mkdirSync(home2);
    process.env.HOME = home2; process.env.USERPROFILE = home2;
    console.log = () => {};
    process.exitCode = 0;
    try { await setupCommand(['--harness', 'claude-code', '--install'], () => ({ error: 'npm said no' })); }
    finally { console.log = log; process.env.HOME = saved.HOME; process.env.USERPROFILE = saved.USERPROFILE; }
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(readFileSync(settingsPath, 'utf8')).toBe(settings); // nothing was written for the copy that is not there
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('says what setup did to each file in words that are true of it', async () => {
  const { fileVerb } = await import('../src/embed-setup.ts');
  // Shared files are edited, never deleted: only Drishya's entry goes in or out.
  expect(fileVerb('/h/.claude/settings.json', true, false)).toBe('remove the Drishya hook from');
  expect(fileVerb('C:\\h\\.codex\\hooks.json', false, false)).toBe('add the Drishya hook to');
  expect(fileVerb('/r/.git/info/exclude', true, true)).toBe("would remove Drishya's lines from");
  // Files Drishya made are written and deleted.
  expect(fileVerb('/h/.claude/skills/drishya/SKILL.md', true, false)).toBe('delete');
  expect(fileVerb('/h/.claude/skills/drishya/SKILL.md', false, true)).toBe('would write');
});

it('ends with what /drishya does per harness (Antigravity is a skill, so a model turn) and whether drishya is on PATH', async () => {
  const { usageLines, drishyaOnPath } = await import('../src/embed-setup.ts');
  const all = usageLines(['claude-code', 'codex', 'antigravity']).join('\n');
  expect(all).toMatch(/Antigravity: \/drishya is a skill, so it takes one model turn/);
  expect(usageLines(['antigravity']).join('')).not.toMatch(/no model call;/);
  expect(usageLines(['codex'])).toHaveLength(1);
  const norm = (path: string) => path.split('\\').join('/');
  const has = (...files: string[]) => (path: string) => files.map(norm).includes(norm(path));
  expect(drishyaOnPath('/a:/b', 'linux', has('/b/drishya'))).toBe(true);
  expect(drishyaOnPath('/a:/b', 'linux', has())).toBe(false);
  expect(drishyaOnPath(undefined, 'linux', has())).toBe(false);
  expect(drishyaOnPath('C:\\x;C:\\npm', 'win32', has('C:\\npm\\drishya.cmd'))).toBe(true);
});

it('a project skill carries the absolute node and cli paths when drishya is not on PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'drishya-setup-path-'));
  try {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    const cliPath = join(root, 'pkg', 'cli.mjs');
    const env = { home: join(root, 'home'), nodePath: '/usr/bin/node', cliPath, platform: 'linux' as const, projectRoot: repo };
    const savedPath = process.env.PATH; process.env.PATH = join(root, 'empty-bin');
    try { runSetup(['claude-code', 'codex'], {}, env); } finally { process.env.PATH = savedPath; }
    for (const file of [join(repo, '.claude', 'skills', 'drishya', 'SKILL.md'), join(repo, '.agents', 'skills', 'drishya', 'SKILL.md')]) {
      const skill = readFileSync(file, 'utf8');
      expect(skill).toContain("'/usr/bin/node' '" + cliPath + "' open");
      expect(skill).not.toMatch(/^drishya open/m);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('--remove also forgets every remembered pane, and --print only says how many it would', async () => {
  const { setupCommand } = await import('../src/embed-setup.ts');
  const { PaneGrants } = await import('../src/pane-grants.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-setup-panes-'));
  const saved = { home: process.env.DRISHYA_HOME, claude: process.env.DRISHYA_CLAUDE_HOME, userprofile: process.env.USERPROFILE, homeDir: process.env.HOME };
  process.env.DRISHYA_HOME = join(root, 'data'); process.env.DRISHYA_CLAUDE_HOME = join(root, '.claude'); process.env.USERPROFILE = root; process.env.HOME = root;
  const lines: string[] = [];
  const log = console.log; console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    const grants = new PaneGrants(process.env.DRISHYA_HOME);
    await grants.issue(); await grants.issue();
    await setupCommand(['--harness', 'claude-code', '--remove', '--print']);
    expect(grants.count()).toBe(2); // a dry run changes nothing
    expect(lines.join('\n')).toMatch(/remembered panes would be revoked: 2/);
    lines.length = 0;
    await setupCommand(['--harness', 'claude-code', '--remove']);
    expect(grants.count()).toBe(0);
    expect(lines.join('\n')).toMatch(/remembered panes revoked: 2/);
  } finally {
    console.log = log;
    for (const [k, v] of [['DRISHYA_HOME', saved.home], ['DRISHYA_CLAUDE_HOME', saved.claude], ['USERPROFILE', saved.userprofile], ['HOME', saved.homeDir]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000); // remembering a pane restricts its folder with PowerShell, slow on a hosted Windows runner

it('setup hands over a one-use pane link in an app with a pane (or with --pane-link), and says when the usual port was taken', async () => {
  const { setupCommand } = await import('../src/embed-setup.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-setup-link-'));
  const saved = { host: process.env.DRISHYA_HOST, claude: process.env.DRISHYA_CLAUDE_HOME, userprofile: process.env.USERPROFILE, homeDir: process.env.HOME, data: process.env.DRISHYA_HOME };
  process.env.DRISHYA_HOME = join(root, 'data'); process.env.DRISHYA_CLAUDE_HOME = join(root, '.claude'); process.env.USERPROFILE = root; process.env.HOME = root;
  const url = `http://127.0.0.1:7878/?embed=1&recording=rec_0123456789abcdef#launch=${'A'.repeat(43)}`;
  const run = async (args: string[], link: (host?: string) => Promise<{ url: string; port: number; fixedPort: boolean } | undefined>) => {
    const lines: string[] = [];
    const log = console.log; console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try { await setupCommand(args, () => ({ error: 'no install here' }), link); } finally { console.log = log; }
    return lines.join('\n');
  };
  try {
    process.env.DRISHYA_HOST = 'pane';
    const pane = await run(['--harness', 'claude-code'], async () => ({ url, port: 7878, fixedPort: true }));
    expect(pane).toContain(`Open this once in your app's Browser pane`);
    expect(pane).toContain(url);
    expect(pane).toMatch(/switches that pane to the current session with no model call/);
    expect(pane).not.toMatch(/usual port is taken/);
    expect(await run(['--harness', 'claude-code'], async () => ({ url: url.replace('7878', '49152'), port: 49152, fixedPort: false }))).toMatch(/port 49152 because its usual port is taken/);
    // A terminal gets no link unless it asks; asking with no session yet says so.
    process.env.DRISHYA_HOST = 'terminal';
    expect(await run(['--harness', 'claude-code'], async () => ({ url, port: 7878, fixedPort: true }))).not.toContain('launch=');
    expect(await run(['--harness', 'claude-code', '--pane-link'], async () => ({ url, port: 7878, fixedPort: true }))).toContain('launch=');
    expect(await run(['--harness', 'claude-code', '--pane-link'], async () => undefined)).toMatch(/no session to show yet/);
    // Dry runs and removal never open anything.
    expect(await run(['--harness', 'claude-code', '--print', '--pane-link'], async () => { throw new Error('must not open'); })).not.toContain('launch=');
    // A pane belongs to one app. From a terminal, each app being set up gets its own link, made for that app; a single harness one.
    const asked: (string | undefined)[] = [];
    const both = await run(['--pane-link'], async (host) => { asked.push(host); return { url: url.replace('A', host === 'codex-app' ? 'C' : 'B'), port: 7878, fixedPort: true }; });
    expect(asked).toEqual(['claude-desktop', 'codex-app']);
    expect(both).toMatch(/once in the Claude desktop app's Browser pane/);
    expect(both).toMatch(/once in the ChatGPT \(Codex\) app's Browser pane/);
    asked.length = 0;
    await run(['--harness', 'codex', '--pane-link'], async (host) => { asked.push(host); return { url, port: 7878, fixedPort: true }; });
    expect(asked).toEqual(['codex-app']);
    // Inside an app it is that app's link, whatever else is being set up.
    const was = { entry: process.env.CLAUDE_CODE_ENTRYPOINT, code: process.env.CLAUDECODE };
    process.env.DRISHYA_HOST = '';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'; process.env.CLAUDECODE = '1';
    asked.length = 0;
    await run(['--pane-link'], async (host) => { asked.push(host); return { url, port: 7878, fixedPort: true }; });
    expect(asked).toEqual(['claude-desktop']);
    for (const [k, v] of [['CLAUDE_CODE_ENTRYPOINT', was.entry], ['CLAUDECODE', was.code]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  } finally {
    for (const [k, v] of [['DRISHYA_HOST', saved.host], ['DRISHYA_HOME', saved.data], ['DRISHYA_CLAUDE_HOME', saved.claude], ['USERPROFILE', saved.userprofile], ['HOME', saved.homeDir]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

it('reads, never edits, Codex config to say whether a hook was reviewed (the [hooks.state] entry format a real Codex app writes)', async () => {
  const { codexHookTrust } = await import('../src/embed-setup.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-codex-trust-'));
  try {
    const hooks = String.raw`C:\Users\Some One\.codex\hooks.json`;
    expect(codexHookTrust(root, hooks)).toBe('none'); // no config at all
    const literal = `[hooks.state]\n[hooks.state.'${hooks}:user_prompt_submit:0:0']\ntrusted_hash = "sha256:00"\n`;
    writeFileSync(join(root, 'config.toml'), literal);
    expect(codexHookTrust(root, hooks)).toBe('entry');
    expect(codexHookTrust(root, hooks.toLowerCase().split(String.fromCharCode(92)).join('/'))).toBe('entry'); // other separator and case
    expect(codexHookTrust(root, String.raw`C:\Users\Other\.codex\hooks.json`)).toBe('none');
    writeFileSync(join(root, 'config.toml'), `[hooks.state."${hooks.split(String.fromCharCode(92)).join(String.fromCharCode(92, 92))}:user_prompt_submit:0:0"]\ntrusted_hash = "x"\n`); // a basic string doubles backslashes
    expect(codexHookTrust(root, hooks)).toBe('entry');
    writeFileSync(join(root, 'config.toml'), `[hooks.state.'${hooks}:post_tool_use:0:0']\ntrusted_hash = "x"\n`); // another event does not count
    expect(codexHookTrust(root, hooks)).toBe('none');
    expect(readFileSync(join(root, 'config.toml'), 'utf8')).toContain('post_tool_use'); // untouched
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('says when the Codex hook it just wrote still needs review, even if an older one was reviewed', async () => {
  const { setupCommand } = await import('../src/embed-setup.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-codex-review-'));
  const saved = { home: process.env.DRISHYA_HOME, codex: process.env.DRISHYA_CODEX_HOME, userprofile: process.env.USERPROFILE, homeDir: process.env.HOME };
  const codex = join(root, '.codex');
  process.env.DRISHYA_HOME = join(root, 'data'); process.env.DRISHYA_CODEX_HOME = codex; process.env.USERPROFILE = root; process.env.HOME = root;
  const lines: string[] = [];
  const log = console.log;
  const run = async () => { lines.length = 0; console.log = (...a: unknown[]) => { lines.push(a.join(' ')); }; try { await setupCommand(['--harness', 'codex']); } finally { console.log = log; } return lines.join('\n'); };
  try {
    expect(await run()).toContain('Codex has not reviewed');
    // A review is on record, and this run changes nothing: only the soft line.
    writeFileSync(join(codex, 'config.toml'), `[hooks.state.'${join(codex, 'hooks.json')}:user_prompt_submit:0:0']\ntrusted_hash = "sha256:00"\n`);
    expect(await run()).toContain('Codex lists a review');
    // The same record, but the hook is written again: Codex skips a changed hook until it is reviewed.
    rmSync(join(codex, 'hooks.json'));
    expect(await run()).toContain('This run changed the hook');
  } finally {
    console.log = log;
    for (const [name, value] of [['DRISHYA_HOME', saved.home], ['DRISHYA_CODEX_HOME', saved.codex], ['USERPROFILE', saved.userprofile], ['HOME', saved.homeDir]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
