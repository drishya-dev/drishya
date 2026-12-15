# Drishya 0.2.0 release notes

**Drishya opens beside your agent.** Type `/drishya` (Codex app: `$drishya`) and the session you are in opens in the app's own Browser pane. Once a Drishya tab is open there, every later `/drishya` switches it with no model call.

Set it up once with `npx drishya setup`; it prints every file it writes, and `drishya setup --remove` takes out only what it added. Opening does not send a prompt, approve a request or grant workspace access.

## What is new

- **`/drishya` in your agent's app.** One Drishya runs per data folder, and a second `serve` reuses it. [The guide](guides/embed.md) has the per-host details.
- **Files is the folder on disk.** Ignored and generated folders are dimmed and collapsed, and what the session read, edited or created is marked on the real rows. A 10,000-entry folder lists in about 33 ms.
- **`drishya ps` and `drishya stop`** list and end every running Drishya, whichever data folder it uses.
- **Large live sessions stay responsive.** Reading and the repository map run in workers. On 158 MB, 304 MB and 1,037 MB journals, event-loop stalls while a session grows fell from 142–735 ms to 24–37 ms, and a new step on a 1.09 GB session shows in about 0.7 s instead of 1.5 s. A failed read fails that session only, with Retry, and a redacted local log records crashes (Settings → Privacy → Open log folder).
- **Antigravity live following** uses about a third of the CPU on a 47.9 MB session, and its reading runs in the same workers.
- **Node 20 and 22** get one clear message and the command that runs Drishya on Node 24.
- **Clearer cards and history**: recorded and live Screen frames, chosen answer labels, file-history reads and edits, both branches in a comparison, and more. The [changelog](../CHANGELOG.md#020---2026-12-15) lists them.

## Hosts

What `/drishya` does depends on the app you are in. A hook cannot open a Browser pane, so the first open in an app needs the model; after that nothing does.

| Host | What `/drishya` does | Model calls |
|---|---|---|
| Claude desktop app | Opens the session in the app's Browser pane; later calls switch the open tab | First open: 2 calls (the hook hands the model a ready link). After that: 0 |
| ChatGPT app (Codex) | The same, in the app's Browser, once **Review hooks** trusts the hook | First open: one skill turn. After that: 0 |
| Claude Code and Codex CLIs | Opens your system browser (a terminal has no pane) | 0 |
| Antigravity | The skill opens your system browser; `drishya` in its terminal does the same. Antigravity has no built-in browser pane | Skill: one turn. Terminal: 0 |

- Each pane belongs to the app that opened it, so the ChatGPT app never moves Claude's tab.
- Measured cost of a first open, in tokens: a long session (about 288k context) took 3 calls, about 1.7k new input and output tokens plus 863k cache reads; a short fresh session after the 2-call change took about 116k cache reads and about 150 output tokens.
- **Antigravity stays read-only.** It has no supported way for another program to resume a conversation and send a prompt. Drishya follows and replays Antigravity sessions; it does not prompt them.
- Not yet confirmed: the pane switch as it looks inside the ChatGPT app. The hook, the link and the model-free switch were checked on Windows with the Claude desktop app, and the hook in the ChatGPT app; see [the guide](guides/embed.md) for what each check covered.

## Platform verification

- **Windows 11, Node.js 24, Edge, 15 December, on the release candidate (`main` at `d8924c9c`):**
  - typecheck clean; 322 unit files (2,171 passed, 2 skipped); the security suite (816 passed, 5 skipped); `package:verify` (offline install of the packed tarball, Claude Code and Codex import, demo bundle, authenticated API, persisted restart);
  - the browser suite with 3 workers: 1,048 + 79 passed and 28 skipped. One spec, `investigation-finishing.spec.ts:98`, fails every time in this Edge build (a computed `align-items` value of `flow-start` where the spec expects `flex-start`); it fails the same without this release's changes. Four timing-sensitive `conversation-switch` specs failed once in the full run and passed when run alone.
- **The packed tarball** (`npm pack`, then installed into a scratch folder with its own data folder): `drishya --version` prints 0.2.0, `serve` answers and refuses data requests without the launch token, and `ps`, `stop` and `open --json --home-if-missing` behave as documented. `stop` frees the port.
- **`release.yml` dry run** (publish off) passed on Ubuntu with Node 24: install, `package:verify`, `pnpm audit` and `npm pack --dry-run`.
- Continuous integration runs the build, type checks, unit and security tests, package checks and the browser suite on Windows, Ubuntu and macOS. The macOS browser job has load-related flakes, and a macOS runner that was abandoned made two `main` runs red with no test failing.
- macOS and Linux were not run by hand for 0.2.0. Node 20 and 22 are covered by a CI job that installs the packed tarball on them; they were not run by hand either.
- The fixes in `drishya ps`/`stop`, the Files explorer and the workers were each checked on real Claude Code and Codex sessions in their pull requests (#605, #610, #604, #623); Antigravity live following was measured on one 47.9 MB session (#593, #615).

## Known limits and planned for 0.2.x

- The Stop button in Settings, a size cap on the task log, and a clearer message when Windows still holds the port after a forced stop are planned for a 0.2.x patch. Until then `drishya stop` is the way to end a Drishya.
- Files lists binary, large and ignored files but does not read them.
- The CLI package is `drishya` and requires Node.js 24 or newer. It supports window widths of 600 px and above. Session data stays on your machine and the server listens on loopback. The [README](../README.md) covers installation, first run, privacy and uninstall.
