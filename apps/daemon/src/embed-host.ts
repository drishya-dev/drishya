/**
 * Where a command is running, from the environment the host app gives it. Only one question matters: does this host have its
 * own pane that a link should open in? If it does, Drishya must never start a separate system-browser window (the point of
 * the in-app view is the app's own side pane); if it does not, a terminal, the system browser is the only place there is.
 *
 * Verified: the Claude desktop app's Code tab sets `CLAUDE_CODE_ENTRYPOINT=claude-desktop` (and a desktop app version);
 * `claude -p` sets `sdk-cli`.
 * Codex gives its shell commands `CODEX_THREAD_ID` (the npm CLI also `CODEX_MANAGED_BY_NPM`) but gives its **hooks neither**.
 * The ChatGPT (Codex) app starts its app-server with `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` ("Codex Desktop", or
 * "codex_work_desktop"), which hooks inherit; the CLI's hooks have no such variable (docs/guides/embed.md has the probe).
 * A shell command with a thread id and no npm marker is also treated as the app, the safe side: it prints a link and starts
 * nothing. Antigravity has no embedded browser, so it is a terminal host.
 */
export type HostKind = 'claude-desktop' | 'claude-cli' | 'codex-app' | 'codex-cli' | 'antigravity' | 'terminal';

export interface HostInfo {
  kind: HostKind;
  /** The host shows a link in its own pane, so the system browser is never started for it. */
  pane: boolean;
}

const CODEX_APP_ORIGINATORS = new Set(['Codex Desktop', 'codex_work_desktop']);

/**
 * The apps whose Browser pane a Drishya tab can sit in, and so the only hosts a pane can belong to. A pane is bound to the host
 * whose launcher issued its one-use link; a hook switches only the panes of its own host (a Claude desktop `/drishya` must never
 * move a tab inside the ChatGPT app, or the reverse).
 */
export const PANE_HOSTS = ['claude-desktop', 'codex-app'] as const;
export type PaneHost = (typeof PANE_HOSTS)[number];
export const isPaneHost = (value: unknown): value is PaneHost => typeof value === 'string' && (PANE_HOSTS as readonly string[]).includes(value);
/** The pane host a detected host is, or undefined for a terminal and every host that has no pane of its own. */
export const paneHostOf = (host: HostInfo): PaneHost | undefined => (isPaneHost(host.kind) ? host.kind : undefined);

export function detectHost(env: NodeJS.ProcessEnv = process.env): HostInfo {
  // An explicit override, for a host this table does not know and for tests.
  if (env.DRISHYA_HOST === 'pane') return { kind: 'terminal', pane: true };
  if (env.DRISHYA_HOST === 'terminal') return { kind: 'terminal', pane: false };
  if (env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop') return { kind: 'claude-desktop', pane: true };
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) return { kind: 'claude-cli', pane: false };
  if (CODEX_APP_ORIGINATORS.has(env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? '')) return { kind: 'codex-app', pane: true };
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) {
    return env.CODEX_MANAGED_BY_NPM ? { kind: 'codex-cli', pane: false } : { kind: 'codex-app', pane: true };
  }
  return { kind: 'terminal', pane: false };
}
