/**
 * Where a command is running, from the environment the host app gives it. Only one question matters: does this host have its
 * own pane that a link should open in? If it does, Drishya must never start a separate system-browser window (the point of
 * the in-app view is the app's own side pane); if it does not, a terminal, the system browser is the only place there is.
 *
 * Verified: the Claude desktop app's Code tab sets `CLAUDE_CODE_ENTRYPOINT=claude-desktop` (and a desktop app version);
 * `claude -p` sets `sdk-cli`. Codex sets `CODEX_THREAD_ID`, and the npm-installed Codex CLI also sets `CODEX_MANAGED_BY_NPM`.
 * Not verified: what the Codex app sets (no variable tells it apart from a non-npm CLI, so a Codex run without the npm marker
 * is treated as the app, the safe side: it prints a link and starts nothing), and anything for Antigravity (its IDE has no
 * embedded browser, so it is a terminal host).
 */
export type HostKind = 'claude-desktop' | 'claude-cli' | 'codex-app' | 'codex-cli' | 'antigravity' | 'terminal';

export interface HostInfo {
  kind: HostKind;
  /** The host shows a link in its own pane, so the system browser is never started for it. */
  pane: boolean;
}

export function detectHost(env: NodeJS.ProcessEnv = process.env): HostInfo {
  // An explicit override, for a host this table does not know and for tests.
  if (env.DRISHYA_HOST === 'pane') return { kind: 'terminal', pane: true };
  if (env.DRISHYA_HOST === 'terminal') return { kind: 'terminal', pane: false };
  if (env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop') return { kind: 'claude-desktop', pane: true };
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) return { kind: 'claude-cli', pane: false };
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) {
    return env.CODEX_MANAGED_BY_NPM ? { kind: 'codex-cli', pane: false } : { kind: 'codex-app', pane: true };
  }
  return { kind: 'terminal', pane: false };
}
