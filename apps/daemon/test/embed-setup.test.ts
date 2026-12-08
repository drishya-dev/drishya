import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { hookCommandFor, runSetup } from '../src/embed-setup.ts';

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
    const agHooks = JSON.parse(readFileSync(join(agConfig, 'plugins', 'drishya', 'hooks.json'), 'utf8'));
    expect(agManifest.name).toBe('drishya');
    expect(agHooks['drishya-zero-llm'].PreInvocation[0].command).toContain('hook antigravity');
    expect(existsSync(join(agConfig, 'plugins', 'drishya', 'skills', 'drishya', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(claudeHome, 'skills', 'drishya', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(codexHome, 'skills', 'drishya', 'SKILL.md'))).toBe(true);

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
