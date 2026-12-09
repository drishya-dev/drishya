import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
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
  } finally { rmSync(root, { recursive: true, force: true }); }
});
