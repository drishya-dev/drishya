// Explicit opt-in CLI setup (`drishya setup`): installs or removes zero-LLM prompt hooks for Claude Code, Codex, and Antigravity.
// Never invoked by serve, embed, open, embed-mcp, observers, controllers, or npm lifecycle scripts; never touches session journals or credentials.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { VERSION, dataDir } from './app.ts';
import { PaneGrants } from './pane-grants.ts';
import type { PaneHost } from './embed-host.ts';
import { PANE_LINK_LINE, type HookHarness } from './embed-hook.ts';

export interface SetupEnv {
  home?: string;
  claudeHome?: string;
  codexHome?: string;
  antigravityConfig?: string;
  nodePath?: string;
  cliPath?: string;
  platform?: NodeJS.Platform;
  /** Write into this repository's harness folders instead of the user-level ones. */
  projectRoot?: string;
  /** The hook puts a one-use pane link in its message instead of starting the system browser. */
  link?: boolean;
}

export interface SetupAction {
  harness: HookHarness;
  target: string;
  status: 'installed' | 'unchanged' | 'removed' | 'would-install' | 'would-remove' | 'absent';
  /** This run wrote or rewrote the hook itself (Codex skips a changed hook until it is reviewed again). */
  hookChanged?: boolean;
  command?: string;
  note?: string;
  /** What a printed line calls this action when it is not one harness's (the shared git exclude). */
  label?: string;
  /** Every file this action writes (or would write, or removes). */
  files: string[];
}

const ALL_HARNESSES: HookHarness[] = ['claude-code', 'codex', 'antigravity'];
const HOOK_TIMEOUT_SEC = 65;
const SKILL_MARKER = '<!-- managed-by: drishya setup -->';

function openCommandHint(harness: HookHarness, nodePath: string, cliPath: string, platform: NodeJS.Platform, extraArgs: string): string {
  if (!cliPath) return `drishya open ${extraArgs}`.trim();
  if (platform === 'win32') return `& ${psQuote(nodePath)} ${psQuote(cliPath)} open ${extraArgs}`.trim();
  return `${posixQuote(nodePath)} ${posixQuote(cliPath)} open ${extraArgs}`.trim();
}

function skillContentFor(harness: HookHarness, nodePath: string, cliPath: string, platform: NodeJS.Platform): string {
  const trigger = harness === 'codex' ? '`/drishya` or `$drishya`' : '`/drishya`';
  const sessionArgs = harness === 'antigravity'
    ? '--harness antigravity'
    : harness === 'codex'
      ? `--session "${platform === 'win32' ? '$env:CODEX_THREAD_ID' : '$CODEX_THREAD_ID'}" --harness codex`
      : '--session "${CLAUDE_SESSION_ID}" --harness claude-code';
  const run = openCommandHint(harness, nodePath, cliPath, platform, `${sessionArgs} --json --home-if-missing`);
  const paneTool = harness === 'codex'
    ? "the Codex app's built-in Browser, with its Browser plugin: in its JavaScript tool, `const b = await agent.browsers.get('iab'); const t = await b.tabs.new(); await t.goto(url)`"
    : harness === 'claude-code'
      ? "the Claude desktop app's Browser pane (its `preview_start` or `navigate` browser tool)"
      : "your own in-app browser tool";
  // The hook (Claude Code) may have made the link already: then no command is needed and the model makes one browser call.
  const ready = harness === 'claude-code' ? `\nIf the message already has a line starting "${PANE_LINK_LINE}", the link is made: skip the command, open that exact URL as the \`"pane":true\` item below says, and stop.\n` : '';
  const exact = harness === 'antigravity'
    ? 'Antigravity has no id variable here: this opens the newest session of the workspace you are in.'
    : harness === 'codex'
      ? 'If the thread id variable is empty, drop the `--session` option.'
      : 'If `${CLAUDE_SESSION_ID}` was not replaced by an id, drop the `--session` option.';
  return `---
name: drishya
description: Open the current agent session live in Drishya, in this app's own pane. Use when the user types ${trigger}.
---
${SKILL_MARKER}

# Open this session in Drishya
${ready}
Run this once. The command itself calls no model and prints one JSON line:

\`\`\`sh
${run}
\`\`\`

${exact}

- \`"opened":"system-browser"\`: this app has no pane, so Drishya opened your system browser. Say "Opened in Drishya." and stop.
- \`"url"\` with \`"pane":true\`: this app has its own pane. Open that exact \`url\` in ${paneTool}. Do not open a system browser, and do not fetch the page with curl or a web tool. The link is single-use and good for 60 seconds, so do not retry it; run the command again for a new one. Do not look at the page afterwards. Say "Opened in Drishya." and stop.
- \`"what":"home"\`: no session of this checkout could be found yet (a brand-new session has no journal until its first reply), so the link is Drishya's home page; say so in the same line and that the person can pick the session there.
- \`"error"\`: say its \`message\` in one line and stop.

Never edit harness settings or open a window of your own to make this work.
`;
}

function updateManagedSkillFile(
  skillDir: string,
  content: string,
  opts: { remove: boolean; dryRun: boolean },
): 'installed' | 'unchanged' | 'removed' | 'absent' | 'would-install' | 'would-remove' | 'skipped-custom' {
  const skillPath = join(skillDir, 'SKILL.md');
  if (opts.remove) {
    if (!existsSync(skillPath)) return 'absent';
    const current = readFileSync(skillPath, 'utf8');
    if (!current.includes(SKILL_MARKER)) return 'skipped-custom';
    if (opts.dryRun) return 'would-remove';
    rmSync(skillDir, { recursive: true, force: true });
    return 'removed';
  }
  if (existsSync(skillPath)) {
    const current = readFileSync(skillPath, 'utf8');
    if (current === content) return 'unchanged';
    if (!current.includes(SKILL_MARKER)) return 'skipped-custom';
  }
  if (opts.dryRun) return 'would-install';
  mkdirSync(skillDir, { recursive: true });
  const tmp = `${skillPath}.drishya-${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, skillPath);
  return 'installed';
}

function envDefaults(overrides: SetupEnv = {}): Required<Omit<SetupEnv, 'projectRoot' | 'link'>> & { projectRoot?: string } {
  const home = overrides.home ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir();
  const claudeHome = overrides.claudeHome ?? process.env.DRISHYA_CLAUDE_HOME ?? join(home, '.claude');
  const codexHome = overrides.codexHome ?? process.env.DRISHYA_CODEX_HOME ?? process.env.CODEX_HOME ?? join(home, '.codex');
  const antigravityConfig = overrides.antigravityConfig ?? process.env.DRISHYA_ANTIGRAVITY_CONFIG ?? join(home, '.gemini', 'config');
  const rawEntry = overrides.cliPath ?? process.argv[1] ?? '';
  let cliPath = rawEntry;
  try { if (rawEntry) cliPath = realpathSync(rawEntry); } catch { /* keep resolved path if symlink check fails */ }
  return {
    home,
    claudeHome,
    codexHome,
    antigravityConfig,
    nodePath: overrides.nodePath ?? process.execPath,
    cliPath: cliPath ? resolve(cliPath) : '',
    platform: overrides.platform ?? process.platform,
    ...(overrides.projectRoot ? { projectRoot: resolve(overrides.projectRoot) } : {}),
  };
}

/** The repository root: the nearest folder at or above `from` that holds `.git` (a folder, or a file for a worktree). */
export function findProjectRoot(from: string): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error(`--project needs a git repository: no .git at or above ${resolve(from)}.`);
    dir = up;
  }
}

const EXCLUDE_MARK = '# drishya setup --project';
/**
 * Project files hold absolute paths of this machine, so they stay out of commits: appended to `.git/info/exclude`, which
 * is local to this clone and never committed. Returns that file's path when it was changed.
 */
function excludeLocally(root: string, entries: string[], opts: { remove: boolean; dryRun: boolean }): string | undefined {
  const gitDir = join(root, '.git');
  const path = join(gitDir, 'info', 'exclude');
  try { if (!statSync(gitDir).isDirectory()) return undefined; } catch { return undefined; }
  // Read it and accept "not there", rather than check first and then write what may have changed in between.
  let current = '';
  try { current = readFileSync(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const lines = current.split('\n');
  const block = [EXCLUDE_MARK, ...entries];
  const has = entries.every(e => lines.includes(e));
  if (opts.remove) {
    if (!lines.includes(EXCLUDE_MARK)) return undefined;
    if (opts.dryRun) return path;
    const kept = lines.filter(l => l !== EXCLUDE_MARK && !entries.includes(l));
    writeFileSync(path, kept.join('\n').replace(/\n+$/, '\n'));
    return path;
  }
  if (has) return undefined;
  if (opts.dryRun) return path;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, current.replace(/\n*$/, current ? '\n' : '') + block.join('\n') + '\n');
  return path;
}

function checkPathChars(s: string): void {
  if (!s || /[\r\n\0]/.test(s)) {
    throw new Error('Hook executable path contains unsupported control characters.');
  }
}

function psQuote(s: string): string {
  checkPathChars(s);
  return `'${s.replace(/'/g, "''")}'`;
}

function posixQuote(s: string): string {
  checkPathChars(s);
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function cmdQuote(s: string): string {
  checkPathChars(s);
  if (/["%!]|\\$/.test(s)) {
    throw new Error('Hook executable path contains characters unsupported by Windows cmd quoting.');
  }
  return `"${s}"`;
}

/** Format the shell invocation each harness's hook runner expects on this platform. */
export function hookCommandFor(harness: HookHarness, nodePath: string, cliPath: string, platform: NodeJS.Platform = process.platform, link = false): string {
  const tail = `hook ${harness}${link ? ' --link' : ''}`;
  if (platform === 'win32') {
    // Codex on Windows executes hook commands inside PowerShell, which requires `& '...'` to invoke quoted paths.
    if (harness === 'codex') return `& ${psQuote(nodePath)} ${psQuote(cliPath)} ${tail}`;
    return `${cmdQuote(nodePath)} ${cmdQuote(cliPath)} ${tail}`;
  }
  return `${posixQuote(nodePath)} ${posixQuote(cliPath)} ${tail}`;
}

function isDrishyaHookCommand(command: unknown, harness: HookHarness): boolean {
  if (typeof command !== 'string') return false;
  if (harness === 'claude-code' && /drishya-hook\.mjs\b/i.test(command)) return true;
  return /(?:drishya|apps[\\/]+daemon[\\/]+src[\\/]+cli\.[mt]?js)\b/i.test(command) && new RegExp(`\\bhook\\s+${harness}\\b`).test(command);
}

type JsonObj = Record<string, unknown>;

function readJsonFile(path: string): JsonObj {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return parsed as JsonObj;
}

function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.drishya-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  renameSync(tmp, path);
}

/** Merge a single UserPromptSubmit matcher group into `{ hooks: { UserPromptSubmit: [...] } }` (Claude Code & Codex). */
function updateUserPromptHookFile(
  path: string,
  harness: 'claude-code' | 'codex',
  command: string,
  opts: { remove: boolean; dryRun: boolean },
): SetupAction['status'] {
  const root = readJsonFile(path);
  const existingHooks = (root.hooks && typeof root.hooks === 'object' && !Array.isArray(root.hooks)) ? { ...(root.hooks as JsonObj) } : {};
  const currentList = Array.isArray(existingHooks.UserPromptSubmit) ? (existingHooks.UserPromptSubmit as unknown[]) : [];
  const nextList: unknown[] = [];
  let hadEntry = false;
  let alreadyMatches = false;

  for (const group of currentList) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) { nextList.push(group); continue; }
    const rec = group as JsonObj;
    const inner = Array.isArray(rec.hooks) ? (rec.hooks as unknown[]) : undefined;
    if (!inner) { nextList.push(group); continue; }
    const kept = inner.filter((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
      const e = entry as JsonObj;
      if (!isDrishyaHookCommand(e.command, harness)) return true;
      hadEntry = true;
      if (e.type === 'command' && e.command === command && e.timeout === HOOK_TIMEOUT_SEC) alreadyMatches = true;
      return false;
    });
    if (kept.length > 0) nextList.push({ ...rec, hooks: kept });
  }

  if (opts.remove) {
    if (!hadEntry) return 'absent';
    if (opts.dryRun) return 'would-remove';
    if (nextList.length > 0) existingHooks.UserPromptSubmit = nextList;
    else delete existingHooks.UserPromptSubmit;
    if (Object.keys(existingHooks).length > 0) root.hooks = existingHooks;
    else delete root.hooks;
    if (harness === 'codex' && Object.keys(root).length === 0) rmSync(path, { force: true });
    else writeJsonAtomic(path, root);
    return 'removed';
  }

  if (alreadyMatches && !opts.dryRun && existsSync(path)) return 'unchanged';
  if (alreadyMatches && opts.dryRun && existsSync(path)) return 'unchanged';
  if (opts.dryRun) return 'would-install';
  nextList.push({ hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SEC }] });
  existingHooks.UserPromptSubmit = nextList;
  root.hooks = existingHooks;
  writeJsonAtomic(path, root);
  return 'installed';
}

function updateAntigravityPlugin(
  configRoot: string,
  skillContent: string,
  opts: { remove: boolean; dryRun: boolean },
): { target: string; status: SetupAction['status'] } {
  const pluginDir = join(configRoot, 'plugins', 'drishya');
  const manifestPath = join(pluginDir, 'plugin.json');
  const hooksPath = join(pluginDir, 'hooks.json');
  const skillPath = join(pluginDir, 'skills', 'drishya', 'SKILL.md');
  const wantedManifest = {
    name: 'drishya',
    description: 'Open the current session in Drishya via /drishya.',
  };

  if (opts.remove) {
    if (!existsSync(pluginDir)) return { target: pluginDir, status: 'absent' };
    if (opts.dryRun) return { target: pluginDir, status: 'would-remove' };
    rmSync(pluginDir, { recursive: true, force: true });
    return { target: pluginDir, status: 'removed' };
  }

  // Do not install hooks.json for Antigravity yet: current Antigravity PreInvocation panics inside ScrubInternalFields.
  const matches = existsSync(manifestPath) && !existsSync(hooksPath) && existsSync(skillPath)
    && (() => {
      try {
        return JSON.stringify(readJsonFile(manifestPath)) === JSON.stringify(wantedManifest)
          && readFileSync(skillPath, 'utf8') === skillContent;
      } catch { return false; }
    })();
  if (matches) return { target: pluginDir, status: 'unchanged' };
  if (opts.dryRun) return { target: pluginDir, status: 'would-install' };
  writeJsonAtomic(manifestPath, wantedManifest);
  if (existsSync(hooksPath)) rmSync(hooksPath, { force: true });
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, skillContent);
  return { target: pluginDir, status: 'installed' };
}

function combineStatus(a: SetupAction['status'], b: ReturnType<typeof updateManagedSkillFile>): SetupAction['status'] {
  if (b === 'skipped-custom') return a;
  if (a === 'installed' || b === 'installed') return 'installed';
  if (a === 'removed' || b === 'removed') return 'removed';
  if (a === 'would-install' || b === 'would-install') return 'would-install';
  if (a === 'would-remove' || b === 'would-remove') return 'would-remove';
  return a;
}

export function runSetup(
  harnesses: HookHarness[],
  opts: { remove?: boolean; dryRun?: boolean } = {},
  envOverrides: SetupEnv = {},
): SetupAction[] {
  const env = envDefaults(envOverrides);
  if (!opts.remove && !env.cliPath) {
    throw new Error('Could not locate the installed drishya CLI entrypoint.');
  }
  const remove = !!opts.remove;
  const dryRun = !!opts.dryRun;
  const results: SetupAction[] = [];

  const root = env.projectRoot;
  for (const harness of harnesses) {
    const command = remove ? '' : hookCommandFor(harness, env.nodePath, env.cliPath, env.platform, !!envOverrides.link);
    // A project skill is committed-looking text, so it names `drishya` when that resolves on PATH; where it does not (npm's global
    // bin is often missing from PATH) it carries this machine's node and cli paths, or an agent would hit "command not found".
    const skillCli = root && drishyaOnPath(process.env.PATH) ? '' : env.cliPath;
    const skill = remove ? '' : skillContentFor(harness, env.nodePath, skillCli, env.platform);
    if (harness === 'claude-code') {
      const target = root ? join(root, '.claude', 'settings.local.json') : join(env.claudeHome, 'settings.json');
      const skillDir = root ? join(root, '.claude', 'skills', 'drishya') : join(env.claudeHome, 'skills', 'drishya');
      const hookStatus = updateUserPromptHookFile(target, 'claude-code', command, { remove, dryRun });
      const skillStatus = updateManagedSkillFile(skillDir, skill, { remove, dryRun });
      results.push({ harness, target, status: combineStatus(hookStatus, skillStatus), files: [target, join(skillDir, 'SKILL.md')], ...(remove ? {} : { command }) });
    } else if (harness === 'codex') {
      const target = root ? join(root, '.codex', 'hooks.json') : join(env.codexHome, 'hooks.json');
      const skillDir = root ? join(root, '.agents', 'skills', 'drishya') : join(env.codexHome, 'skills', 'drishya');
      const hookStatus = updateUserPromptHookFile(target, 'codex', command, { remove, dryRun });
      const skillStatus = updateManagedSkillFile(skillDir, skill, { remove, dryRun });
      results.push({
        harness,
        target,
        status: combineStatus(hookStatus, skillStatus),
        files: [target, join(skillDir, 'SKILL.md')],
        hookChanged: hookStatus === 'installed',
        ...(remove ? {} : { command, note: root ? 'Use /drishya or $drishya (trust this project and confirm /hooks once in Codex).' : 'Use /drishya or $drishya (confirm /hooks trust once in Codex CLI).' }),
      });
    } else if (root) {
      // Antigravity has no working hook (its PreInvocation hook panics upstream): a workspace skill is the only entry.
      const skillDir = join(root, '.agent', 'skills', 'drishya');
      const status = updateManagedSkillFile(skillDir, skill, { remove, dryRun });
      results.push({ harness, target: skillDir, status: status === 'skipped-custom' ? 'unchanged' : status, files: [join(skillDir, 'SKILL.md')],
        ...(remove ? {} : { note: 'Registers a /drishya workspace skill (a model turn); run `drishya open` in the terminal for the zero-model launch.' }) });
    } else {
      const { target, status } = updateAntigravityPlugin(env.antigravityConfig, skill, { remove, dryRun });
      results.push({
        harness,
        target,
        status,
        files: [join(target, 'plugin.json'), join(target, 'skills', 'drishya', 'SKILL.md')],
        ...(remove ? {} : { note: 'Registers /drishya skill; run `drishya open` in terminal for zero-LLM launch.' }),
      });
    }
  }
  if (root) {
    const ignored = excludeLocally(root, ['/.claude/settings.local.json', '/.claude/skills/drishya/', '/.codex/hooks.json', '/.agents/skills/drishya/', '/.agent/skills/drishya/'], { remove, dryRun });
    if (ignored) results.push({ harness: harnesses[0]!, label: 'git exclude', target: ignored, status: remove ? (dryRun ? 'would-remove' : 'removed') : (dryRun ? 'would-install' : 'installed'), files: [ignored], note: 'Keeps these machine-specific files out of commits (local to this clone).' });
  }
  return results;
}

/**
 * `npx drishya setup` runs a copy in npx's temporary cache. Hooks written for that copy would point at a folder npm clears,
 * so the copy has to be installed for real first.
 */
export function inNpxCache(path: string): boolean {
  return /[\\/]_npx[\\/]/.test(path);
}

export interface InstallResult { cliPath?: string; error?: string }
export type RunNpm = (args: string[]) => Promise<{ status: number | null; stdout?: string; error?: string }>;

/**
 * npm's own script, run by this node: no shell, and no `npm.cmd` shim (which Node refuses to start without one). Found from
 * the variable npm and npx set for what they run, else beside this node.
 */
function npmEntry(): string | undefined {
  const fromNpm = process.env.npm_execpath;
  const beside = [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const candidates = [
    ...(fromNpm ? [/npm-cli\.c?js$/.test(fromNpm) ? fromNpm : join(dirname(fromNpm), 'npm-cli.js')] : []),
    ...beside,
  ];
  return candidates.find((path) => existsSync(path));
}

const runNpm: RunNpm = (args) => new Promise((resolveRun) => {
  const entry = npmEntry();
  if (!entry) return resolveRun({ status: null, error: 'npm was not found next to this node' });
  let stdout = '';
  let settled = false;
  const child = spawn(process.execPath, [entry, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const done = (result: { status: number | null; error?: string }) => { if (settled) return; settled = true; clearTimeout(timer); resolveRun({ ...result, stdout }); };
  const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } done({ status: null, error: 'timed out' }); }, 5 * 60_000);
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { if (stdout.length < 16_384) stdout += chunk; });
  child.on('error', (error) => done({ status: null, error: error.message }));
  child.on('close', (code) => done({ status: code }));
});

/** `npm install -g drishya@<this version>`, then the installed copy's CLI path. Nothing is written to any harness here. */
export async function installGlobally(version: string, run: RunNpm = runNpm): Promise<InstallResult> {
  const install = await run(['install', '-g', `drishya@${version}`]);
  if (install.error || install.status !== 0) return { error: `npm install -g drishya@${version} failed${install.error ? ` (${install.error})` : ''}. Install it yourself, then run drishya setup.` };
  const root = await run(['root', '-g']);
  const base = root.status === 0 ? (root.stdout ?? '').trim().split(/\r?\n/).pop() : '';
  if (!base) return { error: 'npm did not say where it installed Drishya. Run drishya setup from the installed copy.' };
  const cliPath = join(base, 'drishya', 'apps', 'daemon', 'src', 'cli.mjs');
  return existsSync(cliPath) ? { cliPath } : { error: `Drishya was installed but ${cliPath} is missing. Run drishya setup from the installed copy.` };
}

/**
 * What setup did to one file, in words that are true of it: a shared settings or hooks file is edited (only Drishya's entry
 * goes in or out, the file stays), the git exclude file gets or loses Drishya's lines, and only files Drishya made are written
 * or deleted.
 */
export function fileVerb(file: string, remove: boolean, dryRun: boolean): string {
  const name = file.split(/[\\/]/).pop() ?? '';
  const w = dryRun ? 'would ' : '';
  if (name === 'settings.json' || name === 'settings.local.json' || name === 'hooks.json') return remove ? `${w}remove the Drishya hook from` : `${w}add the Drishya hook to`;
  if (name === 'exclude') return remove ? `${w}remove Drishya's lines from` : `${w}add Drishya's lines to`;
  return remove ? `${w}delete` : `${w}write`;
}

/**
 * Whether Codex's own config records a review of this hook file's UserPromptSubmit hook. Codex keeps that as
 * `[hooks.state.'<hooks.json path>:user_prompt_submit:<group>:<hook>']` with a `trusted_hash` (seen in a real Codex app config); an
 * unreviewed or changed hook is skipped until trusted (the Codex hooks docs). Read-only: Drishya never edits Codex's config, and it
 * cannot recompute the hash, so `entry` means "listed", not "current".
 */
export function codexHookTrust(codexHome: string, hooksFile: string): 'entry' | 'none' {
  let text: string;
  try { text = readFileSync(join(codexHome, 'config.toml'), 'utf8'); } catch { return 'none'; }
  // TOML basic strings double their backslashes; a literal string does not. Compare on one separator and lower case.
  const norm = (value: string) => value.replace(/\\\\/g, '\\').replace(/\//g, '\\').toLowerCase();
  const want = norm(hooksFile);
  for (const line of text.split('\n')) {
    const key = /^\s*\[hooks\.state\.(?:'([^']+)'|"([^"]+)")\]\s*$/.exec(line);
    const name = key && (key[1] ?? key[2]);
    if (name && norm(name).startsWith(want + ':user_prompt_submit:')) return 'entry';
  }
  return 'none';
}

/** What /drishya does in each harness, for the line setup ends with: Antigravity's is a skill, so a model turn. */
export function usageLines(targets: HookHarness[]): string[] {
  const lines: string[] = [];
  if (targets.includes('claude-code')) lines.push('Claude Code: /drishya (a terminal: no model call; the desktop app: the first open is one skill turn, then it switches the open Browser pane with no model call)');
  if (targets.includes('codex')) lines.push('Codex: /drishya or $drishya (the CLI: no model call; the app: the first open is one skill turn, then no model call)');
  if (targets.includes('antigravity')) lines.push('Antigravity: /drishya is a skill, so it takes one model turn; `drishya open` in its terminal takes none');
  return lines;
}

/** Whether a `drishya` command is found on PATH (setup never edits PATH; it says so when it is not). */
export function drishyaOnPath(pathVar: string | undefined, platform: NodeJS.Platform = process.platform, exists: (path: string) => boolean = existsSync): boolean {
  const names = platform === 'win32' ? ['drishya.cmd', 'drishya.exe', 'drishya.bat', 'drishya.ps1'] : ['drishya'];
  const separator = platform === 'win32' ? ';' : ':';
  return (pathVar ?? '').split(separator).filter(Boolean).some((dir) => names.some((name) => exists(join(dir, name))));
}

/**
 * A one-use link that opens the latest session of this checkout (else the latest anywhere) in a pane, so the first open needs no
 * model. Opening it in the app's Browser pane also remembers that pane (read-only), which is what lets `/drishya` switch it with
 * no model afterwards. It starts Drishya if none runs. Undefined when there is no session to show yet.
 */
export async function paneLink(host?: PaneHost): Promise<{ url: string; port: number; fixedPort: boolean } | undefined> {
  const { embedClient } = await import('./embed-instance.ts');
  const { embedPreferredPort } = await import('./embed-runtime.ts');
  // The link is bound to the app it is for: only that app's /drishya hook will switch the pane it opens.
  const client = embedClient(dataDir(), process.argv[1]!, process.env, { host });
  for (const wanted of [{ latest: true as const, cwd: process.cwd() }, { latest: true as const }]) {
    try {
      const launched = await client.open(wanted);
      const wantedPort = embedPreferredPort();
      return { url: launched.url, port: launched.port, fixedPort: wantedPort === 0 || launched.port === wantedPort };
    } catch { /* try the next, or give up */ }
  }
  return undefined;
}

export async function setupCommand(rest: string[], install: (version: string) => Promise<InstallResult> | InstallResult = installGlobally, link: (host?: PaneHost) => Promise<{ url: string; port: number; fixedPort: boolean } | undefined> = paneLink): Promise<void> {
  const { values } = parseArgs({
    args: rest,
    allowPositionals: false,
    options: {
      harness: { type: 'string' },
      remove: { type: 'boolean' },
      print: { type: 'boolean' },
      json: { type: 'boolean' },
      project: { type: 'boolean' },
      link: { type: 'boolean' },
      install: { type: 'boolean' },
      'pane-link': { type: 'boolean' },
    },
  });
  let targets: HookHarness[];
  if (!values.harness || values.harness === 'all') {
    targets = [...ALL_HARNESSES];
  } else if (values.harness === 'claude-code' || values.harness === 'codex' || values.harness === 'antigravity') {
    targets = [values.harness];
  } else {
    throw new Error(`Unknown harness "${values.harness}" (expected all, claude-code, codex, or antigravity)`);
  }
  const projectRoot = values.project ? findProjectRoot(process.cwd()) : undefined;
  // One step from nothing: `npx drishya setup` (or `drishya setup --install`) installs Drishya globally, then registers the
  // hooks and skills for that installed copy. Not on --print or --remove, which write and install nothing.
  let installedCli: string | undefined;
  const fromCache = inNpxCache(envDefaults().cliPath);
  if (!values.remove && !values.print && (values.install || fromCache)) {
    console.log(`  installing  npm install -g drishya@${VERSION}`);
    const result = await install(VERSION);
    if (result.error || !result.cliPath) {
      console.log(`  ${result.error ?? 'Drishya could not be installed.'}`);
      process.exitCode = 1;
      return;
    }
    installedCli = result.cliPath;
  } else if (fromCache && values.print) {
    console.log('  (running from npx: setup would first run npm install -g drishya@' + VERSION + ')');
  }
  const actions = runSetup(targets, { remove: !!values.remove, dryRun: !!values.print }, { ...(projectRoot ? { projectRoot } : {}), ...(values.link ? { link: true } : {}), ...(installedCli ? { cliPath: installedCli } : {}) });
  // Removing Drishya's hooks also forgets every remembered pane (read-only tabs that sign in without a link).
  let revokedPanes = 0;
  if (values.remove) {
    const grants = new PaneGrants(dataDir());
    revokedPanes = values.print ? grants.count() : grants.revokeAll();
  }
  if (values.json) {
    process.stdout.write(JSON.stringify({ ok: true, actions, ...(values.remove ? { remembered_panes: values.print ? { would_revoke: revokedPanes } : { revoked: revokedPanes } } : {}) }) + '\n');
    return;
  }
  // Every file written, one per line, so nothing is changed silently.
  for (const a of actions) {
    console.log(`  ${(a.label ?? a.harness).padEnd(12)} ${a.status}`);
    if (a.status !== 'unchanged' && a.status !== 'absent') for (const file of a.files) console.log(`  ${''.padEnd(12)} ${fileVerb(file, !!values.remove, !!values.print)}  ${file}`);
    if (a.note && (a.status === 'installed' || a.status === 'would-install')) console.log(`  ${''.padEnd(12)} note: ${a.note}`);
  }
  if (values.remove && revokedPanes > 0) console.log(`  remembered panes ${values.print ? 'would be revoked' : 'revoked'}: ${revokedPanes}`);
  if (!values.remove && !values.print) {
    console.log('');
    for (const line of usageLines(targets)) console.log(`  ${line}`);
    // In an app with its own Browser pane, hand over the first link too, so the very first open needs no model either.
    const { detectHost, paneHostOf } = await import('./embed-host.ts');
    if (values['pane-link'] || detectHost().pane) {
      // A pane belongs to one app, and only that app's /drishya switches it. Inside an app that is the app; from a terminal it is
      // each app whose harness is being set up (Claude Code: the Claude desktop app; Codex: the ChatGPT app), one link each.
      const here = paneHostOf(detectHost());
      const hosts: PaneHost[] = here ? [here] : [...(targets.includes('claude-code') ? ['claude-desktop' as const] : []), ...(targets.includes('codex') ? ['codex-app' as const] : [])];
      const names: Record<PaneHost, string> = { 'claude-desktop': 'the Claude desktop app', 'codex-app': 'the ChatGPT (Codex) app' };
      let any = false;
      for (const h of hosts.length ? hosts : [undefined]) {
        const opened = await link(h).catch(() => undefined);
        if (!opened) continue;
        any = true;
        console.log(`\n  Open this once in ${hosts.length > 1 && h ? names[h] + "'s" : "your app's"} Browser pane (valid for 60 seconds, one use): ${opened.url}`);
        if (!opened.fixedPort) console.log(`  Note: Drishya is listening on port ${opened.port} because its usual port is taken, so a saved pane tab cannot reconnect after a restart.`);
      }
      if (any) console.log('  After that, /drishya switches that pane to the current session with no model call. A pane is switched only by the app it was opened from.');
      else if (values['pane-link']) console.log('\n  There is no session to show yet. Run drishya setup --pane-link again after the agent has replied once.');
    }
    // Codex skips a hook nobody reviewed, and then /drishya is an ordinary model turn. Say so, and what to do.
    if (targets.includes('codex')) {
      const codexHome = envDefaults().codexHome;
      for (const a of actions) {
        if (a.harness !== 'codex' || (a.status !== 'installed' && a.status !== 'unchanged')) continue;
        const hooksFile = a.files.find(f => f.endsWith('hooks.json'));
        if (!hooksFile) continue;
        const reviewed = codexHookTrust(codexHome, hooksFile) === 'entry';
        const how = 'In the Codex app open Review hooks (in the composer, or Settings > Hooks) and trust it; in the CLI run /hooks.';
        console.log(!reviewed
          ? `
  Codex has not reviewed ${hooksFile} yet, so it skips it and /drishya takes a model turn. ${how}`
          : a.hookChanged
            ? `
  This run changed the hook in ${hooksFile}, so Codex skips it (and /drishya takes a model turn) until you review it again. ${how}`
            : `
  Codex lists a review for ${hooksFile}. If /drishya still takes a model turn, review the hook again: ${how}`);
      }
      const { embedPreferredPort } = await import('./embed-runtime.ts');
      if (embedPreferredPort() > 0) console.log(`  If the Codex app runs no hook for you, its Browser can open http://127.0.0.1:${embedPreferredPort()}/?embed=1 (bookmark it): after a pane was opened once from a link, it shows your newest session, with no model call, while Drishya runs (it stays up for 24 hours after a remembered pane was last used).`);
    }
    if (!drishyaOnPath(process.env.PATH) && envDefaults(installedCli ? { cliPath: installedCli } : {}).cliPath) {
      const env = envDefaults(installedCli ? { cliPath: installedCli } : {});
      const open = env.platform === 'win32' ? `& ${psQuote(env.nodePath)} ${psQuote(env.cliPath)} open` : `${posixQuote(env.nodePath)} ${posixQuote(env.cliPath)} open`;
      console.log(`\n  \`drishya\` is not on your PATH, so typing it in a terminal will not work (setup does not change PATH). Use: ${open}`);
    }
  }
}
