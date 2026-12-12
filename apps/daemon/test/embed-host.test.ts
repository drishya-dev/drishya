import { expect, it } from 'vitest';
import { detectHost } from '../src/embed-host.ts';

it('tells an app with its own pane from a terminal, from the variables the hosts set', () => {
  // Observed on this machine: the Claude desktop Code tab, `claude -p`, and the npm Codex CLI.
  expect(detectHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_DESKTOP_APP_VERSION: '18.1' })).toEqual({ kind: 'claude-desktop', pane: true });
  expect(detectHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toEqual({ kind: 'claude-cli', pane: false });
  expect(detectHost({ CLAUDECODE: '1' })).toEqual({ kind: 'claude-cli', pane: false });
  expect(detectHost({ CODEX_THREAD_ID: 't1', CODEX_MANAGED_BY_NPM: '1' })).toEqual({ kind: 'codex-cli', pane: false });
  // A shell command with a thread id and no npm marker is treated as the app.
  expect(detectHost({ CODEX_THREAD_ID: 't1' })).toEqual({ kind: 'codex-app', pane: true });
  expect(detectHost({})).toEqual({ kind: 'terminal', pane: false });
  expect(detectHost({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', DRISHYA_HOST: 'terminal' }).pane).toBe(false);
  expect(detectHost({ DRISHYA_HOST: 'pane' }).pane).toBe(true);
});

it('knows the Codex app from the originator its hooks inherit, and leaves a CLI hook a terminal', () => {
  // Observed 10 December: the environment a UserPromptSubmit hook got under the app's own codex.exe, and under the CLI.
  expect(detectHost({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop', LOG_FORMAT: 'json', RUST_LOG: 'warn' })).toEqual({ kind: 'codex-app', pane: true });
  expect(detectHost({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_work_desktop' })).toEqual({ kind: 'codex-app', pane: true });
  expect(detectHost({ CODEX_HOME: 'x' })).toEqual({ kind: 'terminal', pane: false });
  // Another client's originator is not the app.
  expect(detectHost({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_vscode' })).toEqual({ kind: 'terminal', pane: false });
  // Claude Code started from a shell the Codex app opened is still Claude Code.
  expect(detectHost({ CLAUDECODE: '1', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop' }).kind).toBe('claude-cli');
});
