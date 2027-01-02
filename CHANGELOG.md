# Changelog

All notable changes to Drishya are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) once 1.0 is released; until then, minor versions may change behaviour.

The development before 0.1.0 happened in a private repository. Its task-by-task record is the [Product Work History](docs/PRODUCT_WORK_HISTORY.md).

## [Unreleased]

### Fixed

- **Pictures from Codex's MCP tools show on their cards.** A screenshot returned by a tool such as Codex's browser was read but never shown. Replay also no longer shows any action's picture before the step where its result arrived. Stored sessions are read again once, when you open them.
- **A screenshot shows whole on its card.** A wide picture had an empty band above it, and the bottom of every picture ran past the card. The frame now takes the picture's own shape and fits the card.
- **`/drishya` no longer fails now and then on Windows.** Starting Drishya could lose its own "ready" note if it was being read at that instant; the opening command then waited 30 seconds and gave up although Drishya was running.
- **A held "ready" note is saved as soon as it can be, on Windows.** If another program kept the note open for more than a second, Drishya gave up on it for good and `/drishya` could not find it. It now keeps trying in the background, and the log says when it starts waiting and when it recovers.
- **`drishya ps` no longer shows a running Drishya as "starting" for good, on Windows.** If another program held its listing open for more than a second while it started, the port was never saved: `drishya ps` could not ask it anything, `drishya stop <port>` did not find it, and `drishya stop <id>` ended its process instead of asking it to close. The listing is now saved as soon as it can be.
- **Antigravity output that stops inside a secret no longer keeps its first half.** Half a token can be too short for redaction to know, so it was stored and shown. A step's output over 256 KiB, or a plan over 1 MiB, now ends at its last whole line and is left out if it has none, and a running task's unfinished last line stays hidden behind a short note until it is complete or the task ends.
- **Shortened text no longer keeps the first half of a secret.** Session titles, long error-log entries, stored adapter errors and saved notes were shortened before secrets were hidden; now they are hidden first. A saved output or checkpoint over 4 MiB is shown up to its last whole line, and left out if it has none.
- **A password with spaces in it is hidden.** A quoted value after a name like `password`, `api_key` or `Authorization` stayed readable when it had a space in it, as a passphrase does. It is now hidden like any other, except where the words are clearly a form label or an error message. The first start after updating cleans sessions that were already stored.
- **Very large sessions are less likely to stop with "ran out of memory" when there was room.** A background worker using most of its memory limit could be ended for garbage that was about to be cleaned up.
- **A failed command's card shows what went wrong, not "Exit code 1".** Claude Code starts a failed command's output with that line, and the card stopped there. It now skips it and opens on the error or the failing test, including where a Python traceback ends. A passed test with "error" in its name is no longer taken for the failure.
- **Follow stays at the latest work when you switch views.** Switching between Work and Conversation just after opening a session could leave you far above the latest work, although Follow was on.
- **Long sessions always finish loading.** A session could stay on only its newest part when the live connection opened late or dropped at the wrong moment.
- **Scrolling up over a result no longer jumps back.** With the pointer over a long result, the page could move and then return to where it was: on every step after switching between Work and Conversation, and at the next new work while Follow was on. Arrow, Page, Home, End and Space keys pressed inside a result had the same fault.

## [0.2.1] - 2026-12-24

Headline: lighter, steadier on large sessions, and Stop in Settings.

### Added

- **Stop Drishya in Settings → About.** A confirmed Stop ends this Drishya the same way `drishya stop` does, and the page then says how to start it again. It is offered only on the page opened from `drishya serve`, never to a remembered pane or a pane an agent opened. Finishes #598.

### Changed

- **Lighter in use and at rest.** Sessions open sooner and scroll with fewer slow frames, an open session that nobody touches uses less than half the page CPU, and Home no longer reads every unchanged journal again each time it looks. Nothing looks or moves differently. [Measurements](docs/review/perf-5-use-and-rest.md)
- **Middle-sized sessions load a part at a time.** Sessions over 8 MB or 2,000 recorded events now open at the newest work, or at the place you left, and load earlier parts when you reach them, as very large ones already did. On a 24 MB session the work appears in 1.3 s instead of 4 s, and each new step costs a tenth of the reading. [Measurements](docs/review/perf-6-parts-first.md)

### Fixed

- A worker that runs out of memory on a very large session no longer takes the whole of Drishya down with it. Only that request fails, and the next one gets a worker with more room.
- Every session opens without first drawing its oldest work and throwing it away.
- A part of the history that fails to load is asked for again when Drishya is reachable, without a click, and the page keeps its place.
- A long reply that finishes loading above you while you scroll no longer moves the page. Nearby long replies are read before you reach them.
- Checklists in large sessions show their real revision number and what changed. Both were counted from the loaded part only.
- Stepping a replay back no longer blanks the page for a moment.
- A long Antigravity task log that keeps growing is stored at a bounded rate instead of whole at every look.
- The Git graph no longer jumps down a line when its branch facts load.
- Added and removed line colours reach the full width of a diff when it is scrolled sideways.
- **Long Antigravity task logs keep showing new output.** Only the first 256 KiB of a background task log was read, so anything written later never appeared. A longer log now shows its newest 256 KiB after an "Earlier output not shown" line. That part starts at a whole line and never inside a private key, so a cut line cannot hide the label redaction needs; if it has no line break at all, it is left out and the line says so. Each read stays bounded and the log is stored at the same bounded rate as a shorter one.
- **A taken port is explained.** `drishya serve` and `drishya stop` now name the port, what holds it (a Drishya that has just ended, another Drishya, or another program) and what to do next, instead of a raw `EADDRINUSE` error.

## [0.2.0] - 2026-12-15

Headline: Drishya opens beside your agent.

### Added

- **`/drishya` opens the session you are in, beside your agent.** Run `npx drishya setup` once, then type `/drishya` (Codex app: `$drishya`). In the Claude desktop app and the ChatGPT app it opens in the app's own Browser pane, and once a Drishya tab is open there, every later `/drishya` switches it with no model call. In a terminal, or in Antigravity, it opens your normal browser; `drishya` or `drishya open` does the same. One Drishya runs per data folder, and a second `serve` reuses it. See the [guide](docs/guides/embed.md) for what each host does and which parts could not be checked.
- **A real folder explorer in Files.** The tree is the folder on disk, with ignored and generated folders dimmed and collapsed. What the session read, edited or created is marked on the real rows, and files that are gone are listed once under "Not on disk". It needs the same per-checkout approval as reading files.
- **`drishya ps`** (also `status`) lists every Drishya running for you, whichever data folder it uses, with the sessions each is following. **`drishya ps --watch`** (or `drishya top`) keeps that view open and stops the selected session or instance with a key.
- **`drishya stop`** ends the Drishya on this data folder, one named by its ID, port or folder, or every one with `--all`, and frees the port. `drishya stop --session ID` stops following one session.
- **A local, redacted log** of crashes and stalls, opened from Settings → Privacy → Open log folder. Nothing leaves your machine.

### Changed

- **Large live sessions stay responsive.** Reading, parsing and the repository map now run in worker threads. On 158 MB, 304 MB and 1,037 MB journals, event-loop stalls while a session grows fell from 142–735 ms to 24–37 ms. A new step on a 1.09 GB session appears in about 0.7 s instead of 1.5 s, and history updates and Follow keep the visible passages while new work arrives.
- **Antigravity live following costs much less.** On a 47.9 MB session, total CPU fell from 278 s to 90 s and rebuilds from 62 to 1, and its reading runs in the same workers, so it no longer holds up the page. Existing history indexes rebuild once after upgrading.
- **Node 20 and 22 get one clear message.** Below Node 24, Drishya stops before it creates anything and prints the command that runs it on Node 24 with Volta, mise, fnm or nvm. Node 24 and newer are unchanged.
- **Clearer cards and history:** recorded and live Screen frames are told apart; a recorded answer shows the label that was chosen; file history names reads and edits and returns focus when it closes; focusing a tool shows its first use and total; Git comparisons name both branches; a finding shows its shared command once; structured data that cannot be shown as a table says why; long card previews scroll at rest; one answer form is shown per waiting agent question.
- **Reading:** Markdown for web and tool output, one line-number column on Antigravity reads, and only the request shown for Antigravity prompts that carry its own blocks.

### Fixed

- Interrupting `serve` while it starts no longer leaves an orphan process holding the database, and a second `serve` on one data folder warns instead of fighting over it.
- A failed import or read now fails only that session, with a "read failed" state and a Retry button, instead of taking Drishya down.
- A file chosen in Files before the tree knew of the approval opens in Workspace instead of the captured reader.
- A busy Drishya is given time to prove itself before `/drishya` gives up, and it proves itself before any claim is sent.

### Known limits

- Antigravity stays read-only: it has no supported way to send it a prompt. It has no built-in browser pane, so `/drishya` there opens your system browser.
- The pane routes were tried by hand on Windows only, and the ChatGPT app's pane switch is not yet confirmed end to end; see the [0.2.0 release notes](docs/release-notes-0.2.0.md#hosts).
- Planned for 0.2.x: a Stop button in Settings, a size cap on the task log, and a clearer message when Windows still holds the port after a forced stop.

## [0.1.1] - 2026-11-18

### Fixed

- **`npx drishya` on Node 25 and 26 installed the 0.0.1 placeholder.** 0.1.0 declared `node: >=24 <25`, so npm skipped it on newer Node and fell back to the placeholder. The package now declares `>=24`. No code changes.

## [0.1.0] - 2026-11-18

The first public release.

### Added

- **Live view and replay** of Claude Code and Codex sessions on one Home: every read, search, command, test and edit shown as the real captured content, in order, beside the repository's files. Read-only capture; secrets are redacted before anything is stored.
- **Reading tools:** the file the agent is on beside its work with that file's earlier changes, a Workspace for reading and drafting, Changes for comparing branches and pull requests with the session that edited each file, the Git graph, and search across all sessions.
- **Conversation and Work views** of the same session, and a repository map.
- **Opt-in controller** for Claude Code and Codex: after per-checkout consent, send the next prompt, answer questions and exact approvals, and interrupt the turn, through each harness's supported protocol. Capture never depends on it.
- **Three palettes** (Jet Black, Daylight, Midnight) and paired open and close motion for every surface, with reduced-motion and low-resource modes.
- **Security:** loopback-only daemon with a launch token and session cookie, Host and Origin checks, default-deny Git calls, a threat model and an automated suite (`pnpm test:security`), and no telemetry of any kind. See [SECURITY.md](SECURITY.md).
- **Packaging:** an installable CLI (`drishya serve`, `sources`, `import`, `list`, `export`, `forget`, `storage`) with no runtime dependencies, on Node.js 24.

### Known limits

- See the [0.1.0 release notes](docs/release-notes-0.1.0.md#platform-verification) for platform verification.
- Antigravity sessions are read after the fact; live following is planned (see the [roadmap](ROADMAP.md)).
- Agent journals are not a stable, documented format, so unknown records are shown as unknown rather than guessed.

[Unreleased]: https://github.com/drishya-dev/drishya/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/drishya-dev/drishya/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/drishya-dev/drishya/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/drishya-dev/drishya/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/drishya-dev/drishya/releases/tag/v0.1.0
