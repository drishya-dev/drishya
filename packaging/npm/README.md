<!-- The README shown on npmjs.com. scripts/build-package.ts copies it into the package as README.md.
     npm does not resolve relative links, so every link and image here is absolute. -->

# Drishya

**See what your coding agent is doing, and review it like an engineer.**
<sub>दृश्य · *that which is seen*</sub>

![Drishya following a Claude Code session: the prompt, the file the agent read and the search it ran shown as the real content, the repository's files on the left and the tools used on the right.](https://raw.githubusercontent.com/drishya-dev/drishya/main/docs/readme/live-view.png)

Your agent reads thirty files, runs ten commands, watches a test fail and edits two lines. A chat or a terminal folds most of that into one narrow column.
Drishya shows you all of it, as it happens: the real files, output and diffs, next to your repository, with the tools to review the change. It runs on your machine and sends nothing anywhere.

## Quick start

Requires **Node.js 24 or newer**.

```bash
npx drishya serve
```

**On Node 20 or 22?** Check with `node -v`. Drishya will not run on them, but you can run it on Node 24 without changing your global Node version:

- **Volta** (macOS, Linux, Windows): `volta run --node 24 npx drishya serve`
- **mise** (macOS, Linux, Windows): `mise x node@24 -- npx drishya serve`
- **fnm** (macOS, Linux, Windows, after `fnm install 24`): `fnm exec --using=24 npx drishya serve`
- **nvm** (macOS, Linux, after `nvm install 24`): `nvm exec 24 npx drishya serve`

Or install it:

```bash
npm install -g drishya
drishya serve
```

`serve` opens Drishya in your browser. **Home** lists the sessions it finds on this machine; open one to follow it live or replay it. No sessions yet? Open `http://127.0.0.1:7878/?demo` for a sample.

## Open it from your agent

Run `npx drishya setup` once. It installs Drishya globally, adds `/drishya` for Claude Code, Codex and Antigravity, and prints every file it writes (`--print` shows them without writing). Then type `/drishya` (Codex app: `$drishya`) and the session you are in opens, live.

| Where | What happens |
|---|---|
| Claude desktop app | Opens in the app's Browser pane. Open the link `setup` prints once (run it inside the app, or with `--pane-link`); after that `/drishya` switches the tab with no model reply. |
| ChatGPT (Codex) app | `$drishya` or `@drishya`, in the app's Browser. Approve the hook once under **Review hooks**. The pane switch in this app is not yet confirmed end to end. |
| Claude Code and Codex CLIs | Opens your system browser. |
| Antigravity | Opens your system browser. It is read-only: Drishya follows and replays it. |
| Any terminal | `drishya` or `drishya open`. |

A pane you opened once is remembered, read-only; revoke it in Settings → Privacy → Remembered panes. `drishya setup --remove` takes out everything setup added. [The guide](https://github.com/drishya-dev/drishya/blob/main/docs/guides/embed.md) has the details.

## Seeing and stopping Drishya

`drishya ps` lists every running Drishya and the sessions it follows (`--watch` or `drishya top` keeps it open; `--json` is for scripts). `drishya stop` stops the one on this data folder; name another by ID, port or folder. `serve` runs until you stop it. The Drishya that `/drishya` starts in the background stops itself about ten minutes after the last view closes, or stays up for 24 hours after its last use while a remembered pane exists.

## What you get

- **Watch live:** every read, search, command, test and edit, as the agent takes it, shown as the real content.
- **Read along:** the file the agent is working on, beside its work, with every earlier action and diff on it. Files is the real folder on disk, ignored and generated folders dimmed, with what the session read and edited marked.
- **Steer:** answer approvals and send the next prompt to a Claude Code or Codex session.
- **Review:** Workspace, Changes for branches and pull requests, and the Git graph, each showing which agent touched what.
- **Replay and search:** every session from every agent on one Home.

| Agent | Live view | Replay | Send prompts |
|---|:-:|:-:|:-:|
| Claude Code | ✓ | ✓ | ✓ |
| Codex | ✓ | ✓ | ✓ |
| Antigravity | ✓ | ✓ | – |

## Commands

| Command | What it does |
|---|---|
| `drishya serve [--port 7878] [--no-open]` | Start the app |
| `drishya setup [--harness H] [--project] [--print] [--remove]` | Add or remove `/drishya` for your agents |
| `drishya open [--session ID] [--home]` | Open this folder's newest session in your browser, or in the app's pane |
| `drishya ps [--watch] [--json]` | List every running Drishya (also `status`; `top` is `ps --watch`) |
| `drishya stop [id\|port\|folder]` | Stop a Drishya. `--session ID` stops following one session; `--all [--yes]` stops every one |
| `drishya sources [--json]` | List the sessions found on this machine |
| `drishya import <path>` | Import one session journal |
| `drishya import --latest [claude-code\|codex]` | Import the most recent session |
| `drishya list` | List imported recordings |
| `drishya export <recording> --out <file>` | Write a sanitized replay bundle |
| `drishya forget <recording>` | Remove a recording from the store |
| `drishya storage` | Show disk use |

## Privacy

- **Reads** your agents' journals, read-only, and a repository's files only after you allow it.
- **Stores** redacted copies in `~/.drishya`. Keys, tokens and `.env` contents are redacted before anything is stored, indexed, exported or shown. Redaction is best effort, so review an export before you share it.
- **Logs** crashes and stalls to a local file with secrets redacted (Settings → Privacy → Open log folder). Nothing sends it anywhere.
- **Sends** nothing: no telemetry, analytics, crash reports or update checks.
- **Listens** on `127.0.0.1` only, and every request for your data needs the launch token. Keep the port on your own machine; don't tunnel or forward it.

Every claim above is a test you can run: see [Security, tested](https://github.com/drishya-dev/drishya#security-tested).

## Uninstall

If you ran `drishya setup`, run `drishya setup --remove` first. Then stop Drishya (`drishya stop`, or Ctrl+C), delete `~/.drishya` (`%USERPROFILE%\.drishya` on Windows), and run `npm uninstall -g drishya` if you installed it.

## Links

[GitHub](https://github.com/drishya-dev/drishya) · [Website](https://drishya-dev.github.io/drishya/) · [Report a bug or request a feature](https://github.com/drishya-dev/drishya/issues/new/choose) · [Report a vulnerability](https://github.com/drishya-dev/drishya/blob/main/SECURITY.md)

Apache-2.0. The Drishya name and logo are not licensed for other products ([TRADEMARKS.md](https://github.com/drishya-dev/drishya/blob/main/TRADEMARKS.md)).
