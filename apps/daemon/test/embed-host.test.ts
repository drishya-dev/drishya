import { expect, it } from 'vitest';
import { detectHost } from '../src/embed-host.ts';

it('tells an app with its own pane from a terminal, from the variables the hosts set', () => {
  // Observed on this machine: the Claude desktop Code tab, `claude -p`, and the npm Codex CLI.
  expect(detectHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_DESKTOP_APP_VERSION: '18.1' })).toEqual({ kind: 'claude-desktop', pane: true });
  expect(detectHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toEqual({ kind: 'claude-cli', pane: false });
  expect(detectHost({ CLAUDECODE: '1' })).toEqual({ kind: 'claude-cli', pane: false });
  expect(detectHost({ CODEX_THREAD_ID: 't1', CODEX_MANAGED_BY_NPM: '1' })).toEqual({ kind: 'codex-cli', pane: false });
  // Not observed: no variable separates the Codex app, so a Codex run without the npm marker is treated as the app.
  expect(detectHost({ CODEX_THREAD_ID: 't1' })).toEqual({ kind: 'codex-app', pane: true });
  expect(detectHost({})).toEqual({ kind: 'terminal', pane: false });
  expect(detectHost({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', DRISHYA_HOST: 'terminal' }).pane).toBe(false);
  expect(detectHost({ DRISHYA_HOST: 'pane' }).pane).toBe(true);
});
