# Drishya in your agent workspace

Open the session you are in, live, beside your work. Three steps, and no model is involved in opening it.

```sh
npm i -g drishya      # 1. install
drishya setup         # 2. once: registers /drishya in your harnesses, prints every file it writes
/drishya              # 3. in Claude Code or Codex. In any terminal: drishya  (or: drishya open)
```

- `drishya setup` is the only command that edits a harness's files. It prints each file it writes. `drishya setup --print` shows them without writing, `drishya setup --remove` takes out only what it added, and `drishya setup --project` writes into the current repository's harness folders instead of your home folder (and lists them in `.git/info/exclude`, because they hold this machine's paths).
- `drishya setup --link` makes the hook put a one-use link in its message instead of starting the system browser, for a host app that opens a clicked link in its own pane. The link is valid for 60 seconds and lands in that app's transcript, so it is opt-in.
- Opening does not send a prompt, approve a request or grant workspace access. The pane hides the composer and "Enable workspace reading".

## What opens where

| Harness | Zero model calls | Uses a model turn | Opens in |
|---|---|---|---|
| **Claude Code** (CLI and desktop Code tab) | `/drishya` (the `UserPromptSubmit` hook blocks the prompt before the model sees it), `!drishya open`, or `drishya` in a terminal | `/drishya` when the hook is not installed (the skill runs `drishya open`) | The system browser. With `setup --link`, a link in the hook's message. |
| **Codex** (CLI and app) | `/drishya` or `$drishya` once you trust the hook in `/hooks`, or `drishya` in a terminal | The `drishya` skill, where the app's skill pill bypasses the hook | The system browser. With `setup --link`, a link in the message. |
| **Antigravity** | `drishya` in its terminal | The `/drishya` skill (Antigravity's `PreInvocation` hook panics upstream, so there is no hook) | The system browser |

### What was run, and what was not

Checked on a Windows PC with real sessions, a scratch Drishya home, and a temporary home for `setup`:

- **Claude Code, `claude -p '/drishya'`:** with the hook, the prompt was blocked with 0 model turns and the session opened in about 3.6 to 4.1 s from the command line, Claude's own start-up included. With only the skill, it took 2 model turns and about 8.8 s.
- **Codex 0.165, `codex exec '/drishya'`:** the model found and read the project skill and ran `drishya open`; it failed in that test only because `drishya` was not on `PATH` in the scratch. **The Codex hook itself was not run** (a `-c hooks` override would not parse, and a real hook needs the `/hooks` trust step in the CLI).
- **Claude desktop app:** the view loads in its in-app browser pane, with the composer and "Enable workspace reading" hidden. **Not run:** clicking a link from the hook's message to land in that pane.
- **Antigravity:** the Antigravity GUI route and the workspace `.agent/skills` location were **not run**.
- **Speed:** a session that is already imported opens in under a second (0.31 s for a 1.09 GB Codex session). The first open imports it: 43.8 s for that 1.09 GB session, and progress is streamed so a big first import does not time out. Sessions of 64, 223 and 319 MB also opened.
- A brand-new session has no journal until its first reply is written, so `/drishya` on the very first prompt says so and asks you to try again.

## One Drishya per home

There is one Drishya process per data folder (`<home>/serve.pid`). `drishya`, `open`, `embed`, the hooks and `embed-mcp` all look for it and ask it for a one-use link; they start a detached one only when none runs, and it stops by itself ten minutes after the last view closes. A `drishya serve` you already run is the same process. Discovery holds no credential: the launcher leaves a one-use claim file in a folder only you can read, the running Drishya consumes it, and the link's code is exchanged for the ordinary HttpOnly session cookie. No token is placed in a URL or in a file a page can read.

---

`drishya open` picks this folder's newest session across Claude Code, Codex, and Antigravity, opens the view and prints one line. Options: `--session <id>` for one exact session (it goes straight to that session's journal), `--harness claude-code|codex|antigravity` to look in one harness only, `--print` to print the one-time 60-second link.

Requires Node 24 or newer.

## In-harness shell escape

`!drishya open` runs locally in Claude Code (terminal or desktop) and returns when the launcher finishes. In Codex, use it where your version has shell escape; otherwise run `drishya open` in an adjacent terminal.

## What `setup` registers

Claude Code (`~/.claude/settings.json` `UserPromptSubmit` and `skills/drishya`), Codex (`~/.codex/hooks.json` and `skills/drishya`) and Antigravity (`~/.gemini/config/plugins/drishya/` skill). The hook command embeds the resolved `node` and `cli.mjs` paths, so it works when npm's global bin folder is not on `PATH`; on Windows Codex runs it in PowerShell, so it is written as `& '<node>' '<cli.mjs>' hook codex`. A `--project` skill names `drishya` on `PATH` instead of absolute paths. Drishya never edits harness files at install time or from `serve`, `embed`, `open` or `embed-mcp`.

For a manual Claude Code setup, copy [`drishya-hook.mjs`](drishya-hook.mjs) into `~/.claude/` and point `UserPromptSubmit` at it (timeout `65`). Both it and `drishya hook` fail closed when the exact session or checkout is unavailable.

---

## Using an in-app split pane

A compatible desktop host opens the view in its private top-level guest. Hosts without private handoff can request an ordinary system browser window. Host-specific acceptance is pending. The view runs on `127.0.0.1`. Opening it does not send prompts, approve requests or grant workspace access.

## Agent route: turn it on (opt-in, per harness, for in-app split panes)

Drishya never edits your harness MCP or skill files automatically. When using a compatible desktop host pane, add these opt-in entries yourself (and remove them the same way).

### 1. The tool: `drishya.open_view`

A local MCP server the agent calls with the exact session ID to request a private pane or a system browser.

**Claude Code** (also used by the Claude desktop app's Code tab):

```sh
claude mcp add --scope user drishya -- drishya embed-mcp
```

On Windows, pass the absolute Node executable and the installed package's absolute CLI path as separate arguments.

```powershell
claude mcp add --scope user drishya -- 'C:\Program Files\nodejs\node.exe' '<global npm root>\drishya\apps\daemon\src\cli.mjs' embed-mcp
```

Use the paths from `(Get-Command node).Source` and `npm root -g` on your machine.

**Codex** (CLI and app):

```sh
codex mcp add drishya -- drishya embed-mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.drishya]
command = "drishya"
args = ["embed-mcp"]
```

On Windows, set `command` to the absolute Node executable and `args` to the absolute package CLI path followed by `embed-mcp`. Use single-quoted TOML strings for Windows paths.

**Antigravity and other MCP clients**: add a stdio server named `drishya` that runs `drishya embed-mcp`.

### 2. The command: `/drishya`

A skill that tells the agent how to find the current session and where to open the link. Copy [`drishya-skill/SKILL.md`](drishya-skill/SKILL.md) to:

- **Claude Code**: `~/.claude/skills/drishya/SKILL.md` (every project) or `.claude/skills/drishya/SKILL.md` (one project). Type `/drishya`.
- **Codex**: your Codex skills folder, `~/.codex/skills/drishya/SKILL.md` or a project's `.agents/skills/drishya/SKILL.md`, as your Codex version supports. Invoke it as `/drishya` or `$drishya`.

The skill also works without the tool. It uses `drishya embed … --open` to hand the exact session to the system browser.

### Turn it off

`claude mcp remove drishya` or `codex mcp remove drishya`, and delete the `drishya` skill folder you created. Nothing else was changed.

## How it finds "this session"

- **Claude Code** gives the skill its session ID (`${CLAUDE_SESSION_ID}`), so the pane shows exactly this conversation.
- **Codex** sets `CODEX_THREAD_ID` in the agent's shell, so the same holds.
- When the current session ID is unavailable, select the recording in Drishya. The separate terminal option `--latest` explicitly requests the newest recording.

## The link

A compatible desktop host receives the launch link through a private handoff. Its one-use code selects the recording and expires after **60 seconds**. The page removes the code from the address bar before exchanging it for the ordinary HttpOnly session cookie. To reopen a signed-out pane, start a fresh launch for the same session.

For hosts without private handoff, use the system browser (`systemBrowser: true` in the tool or `drishya embed --open` in a terminal). The tool returns a cleaned route. Host support requires a private guest that keeps the launch away from its model and browser tools.

## How long it runs

- Through the tool, the view lives as long as the agent session's MCP server.
- Through `drishya embed`, it runs in the background and stops by itself ten minutes after the last pane closed.
- It never touches a `drishya serve` you already run, and the two can be open at once.

## Narrow panes

The pane opens on Conversation, the narrowest complete way to read a session, and works from 360 px wide. Work, Files and the rest of the session view are the same as in the full app; there is no session library in a pane.

## Commands

```sh
drishya setup [--harness all|claude-code|codex|antigravity] [--remove] [--print]
drishya open [--session <id>] [--harness H] [--print] [--json]   # no agent, no model call
drishya hook <claude-code|codex|antigravity>                      # zero-LLM prompt hook handler (stdin/stdout)
drishya embed --session <harness-session-id> [--cwd DIR]          # this exact session
drishya embed --latest --cwd DIR                                   # newest session in this checkout
drishya embed <rec_…>                                              # an imported Drishya recording
  --open     open the system browser instead of printing the link
  --attach   keep the view tied to this process (for a host app that owns it)
drishya embed-mcp                                                  # the MCP server above
```

Details for host apps and the security contract: [embed-launcher.md](embed-launcher.md) and [the EMBED contract](../review/embed-1-in-app.md).
