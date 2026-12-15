# Drishya in your agent workspace

## Using `/drishya`

Type `/drishya` in your agent and the session you are in opens in Drishya, live, beside the agent. Opening does not send a prompt, approve a request or grant workspace access.

**Set it up once.**

```sh
npx drishya setup
```

It installs Drishya globally (`npm install -g drishya`), then adds a hook and a skill to Claude Code and Codex and a plugin with a skill to Antigravity, and prints every file it writes. `drishya setup --print` shows them without writing, `--harness claude-code|codex|antigravity` limits it to one agent, and `--project` writes into the current repository's harness folders instead of your home folder. It is the only command that edits an agent's files.

**What happens where you type it.**

| Where | Type | What happens |
|---|---|---|
| Claude desktop app | `/drishya` | Opens in the app's Browser pane. After the first open, it switches the open tab with no model reply and shows "Opened in Drishya." |
| ChatGPT (Codex) app | `$drishya` or `@drishya` | The same, in the app's Browser, once you trust the hook under **Review hooks**. The pane switch inside this app is not yet confirmed end to end. |
| Claude Code and Codex CLIs | `/drishya` (Codex: `$drishya`) | Opens your system browser. In the Codex CLI, trust the hook once with `/hooks`. |
| Antigravity | `/drishya` | Opens your system browser. It has no built-in browser pane, and Drishya never prompts it. |
| Any terminal | `drishya` or `drishya open` | Opens your system browser, with no agent involved. |

**The first open.** A hook cannot open a Browser pane, so the first open in an app needs one of two things:

- Open the link that `drishya setup` prints, once, in the app's Browser pane. Setup prints it when you run it inside the app, or with `--pane-link`; it is valid for 60 seconds and works once. That needs no model.
- Or type `/drishya` and let the model open it: one browser call, using a ready link.

Either way the pane is remembered, and every `/drishya` after that switches it with no model call. A pane belongs to the app that opened it, so the ChatGPT app never moves Claude's tab.

**Revoke a remembered pane.** Open **Settings → Privacy → Remembered panes** and choose Revoke. A remembered pane can read sessions only: it cannot send prompts, answer approvals, enable workspace reading or change settings.

**Stop Drishya.** `drishya ps` shows what is running; `drishya stop` ends it. The Drishya that `/drishya` starts in the background stops by itself about ten minutes after the last view closes, or stays up for 24 hours after its last use while a remembered pane exists. After a restart of your computer nothing listens until `/drishya` or `drishya` runs again.

**Remove it all.** `drishya setup --remove` takes out only what setup added and revokes every remembered pane. Run it before `npm uninstall -g drishya`.

The rest of this page is the engineering record: what each app was found to do, with dates, and what was and was not verified.

---

Open the session you are in, live, in your app's own pane. Three steps, and no model is needed to open it from a terminal.

```sh
npx drishya setup     # 1+2. installs Drishya globally if needed, then registers /drishya (prints every file it writes)
/drishya              # 3. in Claude Code or Codex. In any terminal: drishya  (or: drishya open)
```

Already installed? `drishya setup` alone is the second step. `drishya setup --install` installs first.

- `drishya setup` is the only command that edits a harness's files. It prints each file it writes. `--print` shows them without writing, `--remove` takes out only what it added, and `--project` writes into the current repository's harness folders instead of your home folder (and lists them in `.git/info/exclude`, because they hold this machine's paths).
- Inside an app that has its own pane, **nothing starts a separate browser window**. The link goes to the app's pane. A terminal has no pane, so `drishya` there opens your normal browser.
- `drishya setup --link` makes the hook put a one-use link in its message instead of stepping aside, for an app where you would rather click it. The link is valid for 60 seconds and lands in that app's transcript, so it is opt-in.
- Opening does not send a prompt, approve a request or grant workspace access. The pane hides the composer and "Enable workspace reading".

## What opens where

| Host | `/drishya` does | Model turn | Opens in |
|---|---|---|---|
| **Claude desktop app** (Code tab) | A Drishya tab connected in the Browser pane **that this app opened**: the hook switches it to this session and says "Opened in Drishya." (no model turn). Otherwise (pane closed, never opened, or opened from the ChatGPT app) the prompt goes through with a ready one-use link in its context, and the model makes one browser call to open it. `drishya setup` also prints a one-use link to open once, with no model | Only when no pane of this app is connected: 2 model calls | The app's Browser pane |
| **Claude Code CLI** | The hook blocks the prompt and opens the system browser | None | The system browser (a terminal has no pane) |
| **ChatGPT (Codex) app** | Type `$drishya` or `@drishya`. The same two cases, for the panes **this app opened**: a connected Drishya tab is switched ("Opened in Drishya."); otherwise the prompt goes through and the skill has the model run the command and open the link with the app's Browser plugin. The hook runs **only once reviewed**, and again after it changes ([details](#codex-how-drishya-is-typed-and-what-must-be-approved)) | Only when no pane of this app is connected | The app's Browser pane |
| **Codex CLI** | The reviewed hook opens the system browser | None | The system browser |
| **Antigravity** | The `/drishya` skill runs `drishya open`; there is no hook. Model-free: type `drishya` in its terminal. A panel inside the editor is [not possible today](#antigravity-why-there-is-no-panel-extension-10-december) | Yes with `/drishya`; none from the terminal | The system browser |
| Any terminal | `drishya` or `drishya open` | None | The system browser |

When the session cannot be named (a brand-new session has no journal until its first reply), the skill uses `--home-if-missing`: the link opens Drishya's home page in the same pane and you pick the session there. `drishya open --home` does the same on demand, and `--system-browser` forces a window.

### A connected pane: the hook switches it, with no model (10–11 December)

A hook's block message is plain text in the Claude desktop app and the Codex CLI (Yash's test, 9 December): the link in it is not clickable and nothing reaches the pane. So the hook never carries a link in a pane host. Instead, once a Drishya pane is open, `/drishya` is model-free there too:

1. The hook runs `drishya open --switch --session <id> --harness <harness>` in the checkout. That asks the Drishya already running for this data folder (same claim-file proof as every launcher call; it starts nothing) to show this session in its open panes.
2. The running Drishya finds or imports the session, then sends the panes it has open (their change stream carries `?embed=1`) one typed event, `embed-switch`, whose whole payload is `{"recordingId":"rec_…"}`. No link, code, token or path travels, and the pane ignores anything that is not a recording id of this data folder. The pane opens that session in place.
3. The hook replies "Opened in Drishya." and the prompt is blocked: no model turn. (Claude desktop shows a blocked prompt as a red "hook blocked your prompt" card; the text is the whole message, with no instruction in it.)

**When no pane is connected** (the first `/drishya`, a closed pane, a pane that was remembered but is not open, no Drishya running, a session it cannot name), the answer is `switched: 0` and the hook blocks nothing: the prompt goes through and the skill has the model open the one-use link in the app's own Browser, in one tool call. This is the only case that costs a model turn, and the system browser is never used. A tip that told the person to open the pane by hand was tried first (10 December) and read as a failure, not a result (Yash, 11 December). In Claude desktop the hook already made the link in the same call (`open --switch --link-if-none`) and hands it to the model as context, so the model makes only the browser call ([cost](#what-the-first-open-costs-11-december)). The whole hook call takes about 0.3 s when nothing is running, about 1 s when it has to start Drishya.

**Verified:** unit tests for the hook decision (switched, none open, bad output, failure, timeout, no exact session identity); a daemon test that only an embed stream hears the event and that it carries no credential; a Playwright spec where an open pane moves between two sessions and stays put for a session outside the data folder. **Not verified:** that a Browser pane in the real Claude desktop app or Codex app stays connected to its Drishya between two prompts (the pane's change stream is a normal Server-Sent Events connection; a host that suspends a background pane would just lead to the skill route).

### Remembered panes: no model after the first open (10 December, orchestrator decision for Yash)

The switch above only reaches a pane that is open and connected. To make `/drishya` model-free even when the pane was closed, a pane the person opened once is **remembered**, read-only:

- **One address.** The one Drishya per data folder prefers port 7878 (the `drishya serve` default, so serve and embed share it), and uses a random free port only when 7878 is taken; `drishya setup` then says so, because a saved tab cannot reconnect on another port. `DRISHYA_EMBED_PORT` picks another preferred port, 0 means random (the test suites use 0 so they never bind 7878).
- **The address keeps answering.** The background Drishya normally stops ten minutes after the last view closes. While a remembered pane exists it stays up for 24 hours after the last view or request (`DRISHYA_EMBED_KEEP_ALIVE_MS`; 0 turns this off), so a saved tab or a bookmark of `http://127.0.0.1:7878/?embed=1` works through a working day. Revoking every pane, or `drishya setup --remove`, ends it. It listens on loopback only and sends nothing. Chosen over starting at login: that would add an operating-system startup entry for something used only while an agent app is open. So **after a restart of the computer, or a day without use, nothing listens** until `/drishya` or `drishya` runs.
- **The grant.** Redeeming a one-use `#launch=` code also sets `drishya_pane`: 32 random bytes, HttpOnly, SameSite=Strict, Path=/, 30 days from its last use. Only its SHA-256 is stored, in `<data folder>/embed-discovery/pane-grants-v1.json` (the owner-only folder, written atomically with mode 0600); the cookie is never written anywhere on the computer, logged, or put in a URL. At most eight grants exist; the oldest is replaced.
- **What it can do.** It signs in only an allow-list of reads (`paneMayCall` in `server.ts`): the session list and each session's captured history, the change stream, the status of the controller and workspace (never their actions), the repository map, `history` paging, and the `refresh`/`live` calls that only keep this program's own copy current. Every other route, including prompts, approvals, interrupts, workspace reading, settings, export, import, Git, working-tree files, and the grants list itself, answers 403. The allow-list is closed by default: a route added later is unavailable to a pane until someone adds it. The Host and Origin checks, CORS and SameSite apply to it as to any request. `tests/security/19-pane-grant.test.ts` walks every route the server has and checks that the grant opens exactly the allow-list.
- **Why this is acceptable.** Anything that could take the cookie (code running as this user, reading the Browser pane's profile) can already read the harness journals directly, and other OS users cannot read the profile or the data folder. Web pages are stopped by SameSite=Strict, the Host/Origin checks and CORS.
- **A pane belongs to one app (11 December).** Yash's retest: `$drishya` in the ChatGPT app moved the Drishya tab inside Claude desktop's pane. Now the launcher says which app it runs in (`drishya open --host`, from its own environment; the hook states its app), and the server keeps that next to the one-use code, then with the session and the remembered pane (in the grant file, `host`). It is never in the link, and a page cannot send one (the sign-in body is exactly `code` and `recordingId`; anything else is refused). A switch reaches only open panes of the asking app; a request that names no app reaches only panes that have none (opened from a terminal, or remembered before this change: those take the no-pane route until opened again); a session left for a pane that was away (the pending focus) is handed only to a pane of the same app. `drishya setup --pane-link` makes one link per app being set up (Claude Code: Claude desktop; Codex: the ChatGPT app), or the app's own link inside an app.
- **Managing it.** Settings lists "Remembered panes" (last used, added) with a Revoke button; `drishya setup --remove` revokes all of them; signing out clears the cookie.
- **A tab that comes back.** An embed page loaded at the fixed address with no launch code signs in silently with the grant and, if a launcher left a session for it, shows that one. With no grant it shows one calm line (type `/drishya`, or run `drishya setup --pane-link`).
- **The hook, in order.** Pane host, `/drishya` (or the Codex forms): (1) a view is connected: it switches it and says "Opened in Drishya." (no model turn); (2) none is connected, whether or not a pane is remembered: the hook blocks nothing and the skill opens a one-use link in the app's Browser (one model turn). When a pane is remembered, the switch call also starts Drishya if needed and keeps the session for two minutes as the pending focus, so a saved tab that reconnects in that time shows it.
- **First open without a model.** `drishya setup` (in an app with a pane) or `drishya setup --pane-link` prints "Open this once in your app's Browser pane: <one-use link>" for the latest session of the checkout (else the latest anywhere); it lives 60 seconds and works once. Opening it remembers that pane.

**Verified:** the grant file (hash only, no cookie anywhere in the data folder, owner-only on POSIX); the cookie attributes; the route scope against every route the server has; Origin, Host, tossed and flooded cookies; revocation by identity, by sign-out and with the stream dropped; 30-day sliding expiry; the stable port and its fallback with a real worker; the hook tiers; a Playwright run where a tab opened once reloads after Drishya restarted, signs in silently, is read-only, takes the session left for it while away, and is refused after revocation. **Not verified:** that the real Claude desktop or Codex app Browser pane keeps its cookies and its saved tab between app restarts (the Claude desktop docs say a "Keep cookies" option keeps cookies after the app quits, and say nothing about saved tabs); that Ctrl+Shift+B shows the saved tab (the docs name the shortcut; not run); the Codex app at all.

### What the first open costs (11 December)

Opening with no connected pane is the only case that uses the model; a connected pane costs 0 model calls. Token counts only, as the harness reports them (uncached input, cache write, cache read, output).

**Claude desktop, a long session** (the orchestrating session, Opus 5.5, about 288k tokens of existing context; its own measurement of the real first-open turn before the link moved into the hook): 3 model calls (run the command, `preview_start`, the reply): **8 + 1,377** new input (uncached + cache write), **863,214** cache-read input (3 × about 288k of conversation context), **353** output.

**A short fresh session** (this session's measurement, 12 December): `claude -p` with the project hook and skill of each build, project settings only, Opus 5.5, one prior turn so the session has a journal, then `/drishya`; the browser tool was a stand-in that opens nothing. Two runs of the before, three of the after:

| | Model calls | Uncached | Cache write | Cache read | Output | Wall time |
|---|---|---|---|---|---|---|
| Before (the model runs the command first; build 41c8f63f) | 3 | 8 | 6,785 / 14,859 | 178,184 / 167,939 | 268 / 274 | 7.3 / 8.4 s |
| After (the hook hands over the link; this build) | 2 | 4 | 6,685 / 6,665 / 6,673 | 116,677 / 116,661 / 115,945 | 153 / 149 / 148 | 4.6 / 5.0 / 5.0 s |

What it shows: the new work is small (about 6.7k tokens of cache write and 150 output tokens). What grows is **the cache read**, because every call rereads the cached context: about 58k per call in this short session, about 288k in the long one. So a short session costs far less, a long one pays that reread on each of its calls, and moving the link into the hook removes one of the calls (one third of the cache read, and about 45% of the output). In `claude -p` the browser tool is a stand-in and the tool list differs from the desktop app's, so read the table as the effect of the change, not as the desktop's absolute numbers.

**The link in the hook's context** (`open --switch --link-if-none`, Claude Code only). With no connected pane the same call that tried the switch also makes the one-use link (the model would have asked a command for the same link), and the hook returns it as `additionalContext` on a prompt it does not block. The Claude skill says: if the message has a line "Drishya pane link (one use, valid 60 seconds):", skip the command and open that URL. Reliability: the hook adds the link only when the answer is a loopback link with a valid launch code; with no journal yet (a brand-new session has none until its first reply), any failure, or a model that ignores it, the old route runs unchanged (the skill's own command makes a new link). The link is in the model's context and the transcript, as the command's printed link was before. This is the user-invoked `/drishya` hook; the passive capture observer, which AGENTS.md rule 10 forbids from returning context, is a different thing and unchanged. **Codex:** the hook's `additionalContext` was checked to reach the thread (a throwaway hook under the app's own `codex.exe` left it in the thread as a developer message), but the app's model has not been run on it, so the Codex hook still asks for no link.

### Codex: how `/drishya` is typed, and what must be approved

- The Codex docs say `prompt` in `UserPromptSubmit` is "User prompt that's about to be sent". They do **not** say whether a skill mention reaches the hook as typed or rewritten. The Codex app's prompt history on one PC (10 December, shapes only) held a skill mention as a Markdown link, `[$drishya](<path>/SKILL.md)`. The hook therefore accepts the whole prompt being just `/drishya`, `$drishya` or `@drishya`, or such a link, Windows paths included; a prompt with any other words goes to the model untouched. That the hook's `prompt` carries the same text as the history is **not verified**.
- The docs give `$skill` for the CLI and IDE and `@` for the app, and say enabled skills also appear in the app's slash list. They do not say a skill can register its own slash name, so `/drishya` may not exist in the Codex app; `@drishya` or `$drishya` are the forms to use there.
- **Hooks need approval.** Non-managed hooks "must be reviewed and trusted before they run": new or changed hooks are skipped until trusted. In the CLI run `/hooks`; the app's page names **Review hooks** in the composer (or Settings > Hooks) for plugin hooks and does not say whether it also covers `~/.codex/hooks.json`. After `drishya setup codex`, review and trust the Drishya hook there; until then only the skill runs.
- **After Review hooks the app runs the hook** (Yash's test, 10 December, build `b0c0ac89`): `$drishya` ran `UserPromptSubmit` once and it blocked the prompt, with no model call (the Runs 1, Blocked 1 counts in the hooks list). Before that review the app's turns showed no hook run: after `drishya setup`, open Review hooks and trust the Drishya hook. `setup` says when it has just changed the hook, or finds no review for it (it reads `config.toml`, never writes it).
- **That build opened the system browser, because it took the app for a terminal.** The app's hook gets neither `CODEX_THREAD_ID` nor `CODEX_SESSION_ID`; Drishya now reads the app's originator variable instead ([how](#how-drishya-knows-which-host-it-is-in)).
- A public report says a trusted user-level `UserPromptSubmit` hook did not run in Codex Desktop on Windows while the CLI ran it ([openai/codex#65819](https://github.com/openai/codex/issues/65819), 5 December, no maintainer reply). If your hook does not run, use the app's Browser: open `http://127.0.0.1:7878/?embed=1` (after one pane was opened there from a link). No model call; it shows the newest session.
- **How the app's model opens its Browser (read from the app's own Browser plugin, 26.1201, 11 December):** the in-app browser is the `iab` browser of the plugin's JavaScript tool. The plugin's API lists `agent.browsers.get(id)`, `browser.tabs.new()` and `tab.goto(url)` (not for the MCP-app mode), and its docs treat `iab` as the app's own browser. The skill names exactly these three calls and tells the model to stop afterwards. **Not verified:** that the app's model, given the skill, does this on a real turn (the Browser tool exists only inside the app, so a scratch run cannot show it); if it does not, the fallback is the app's Browser at the fixed address, never the system browser.
- **Not verified:** the pane route as seen inside the app (the message as the app shows it, the Browser pane switching, and the app's Browser keeping the cookie).

### Which `drishya` the skills and hooks run

`setup` knows the absolute `node` and the Drishya program that is running it. When `drishya` is on `PATH`, a project skill says plain `drishya`; when it is not (as in the Claude desktop app's shell), every skill and hook command carries those absolute paths, so the skill works with no install step and no `PATH` edit. User-level skills always carry them.

### How Drishya knows which host it is in

`drishya open` and the hook read the environment the host gives them (`apps/daemon/src/embed-host.ts`):

- **Claude desktop app:** `CLAUDE_CODE_ENTRYPOINT=claude-desktop`, together with `CLAUDE_CODE_DESKTOP_APP_VERSION`. Observed in a desktop Code-tab session. `claude -p` sets `CLAUDE_CODE_ENTRYPOINT=sdk-cli` and no desktop version, observed in a hook.
- **ChatGPT (Codex) app, in a hook:** the app starts its Codex with `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` (`Codex Desktop`, or `codex_work_desktop`), and hooks inherit it. Hooks get **no** `CODEX_THREAD_ID` or `CODEX_SESSION_ID`, in the app or the CLI. Observed on Windows, 10 December, with a throwaway hook that recorded names only, in temporary homes: the app's own `codex.exe` (app 26.1201, started with the variables the app's bundle sets) passed the originator through; `codex exec` and `codex app-server` from the CLI (0.160) gave the hook no Codex variable but `CODEX_HOME`. So an app hook takes the pane route, and a CLI hook is a terminal and opens the system browser.
- **Codex, in the agent's shell:** commands get `CODEX_THREAD_ID`; the npm-installed CLI also sets `CODEX_MANAGED_BY_NPM`. A thread id with no npm marker is treated as the app. That is the safe side: it prints a link and starts nothing. A non-npm Codex CLI would get a link to click instead of a window.
- `DRISHYA_HOST=pane` or `terminal` overrides the guess, for a host not listed here.

## How each host can show a URL in its own pane (research, 9 December 2026)

What the vendors' own pages say, and what was run. Where a page does not say, that is stated, not assumed.

**Claude desktop app, Code tab** ([Desktop docs](https://code.claude.com/docs/en/desktop), "Preview your app" and "Browse external sites")
- It has a Browser pane. Clicking an HTML, PDF or video path in the chat opens it there, and clicking an external link in the chat shows a first-time choice between the Browser pane and the default browser; Ctrl-click opens the default browser.
- The agent drives the pane with the app's browser tools. The page names no tool; this session's tool list shows `preview_start` and `navigate` among them. **Verified here:** a link printed by `drishya open --home --json` and handed to `navigate` loads in the pane, the one-use token is spent and the address bar is clean.
- The Browser tools are absent in SSH sessions (same page). Not stated: whether a link in a hook's message opens in the pane or the default browser. **Not run**, which is why the hook steps aside by default and `--link` is opt-in.
- Hooks run the same way in the desktop app ([Hooks](https://code.claude.com/docs/en/hooks)). That page does not give an environment variable that separates the app from the CLI; `CLAUDE_CODE_ENTRYPOINT` was observed (above).
- Plugins: a plugin is a folder with `.claude-plugin/plugin.json` and `skills/`, `hooks/hooks.json`, `.mcp.json`; a marketplace is `.claude-plugin/marketplace.json`; users run `claude plugin marketplace add <owner>/<repo>` then `claude plugin install <plugin>@<marketplace>` ([Plugins](https://code.claude.com/docs/en/plugins), [Marketplaces](https://code.claude.com/docs/en/plugin-marketplaces)). Not stated: a supported way for a plugin to install a global CLI. **Not built**: a plugin would bundle the skill but still need the `drishya` package, so `npx drishya setup` stays the install step.

**Codex app** ([Browser](https://learn.chatgpt.com/docs/browser?surface=app), [Hooks](https://learn.chatgpt.com/codex/hooks.md), [Plugins](https://learn.chatgpt.com/codex/plugins.md), [Skills](https://learn.chatgpt.com/codex/build-skills.md))
- The desktop app has an in-app Browser: a user opens a URL from its toolbar or from the chat, and can ask Codex to use it or write `@Browser`. The Browser is not available in the Codex CLI, and the IDE extension page mentions no browser. Not stated: whether a link in a thread or in shell output is clickable into it, and the name of the tool the agent calls. **Not run.**
- Hooks: `UserPromptSubmit` exists; `hooks.json` locations include `$CODEX_HOME/hooks.json` and a trusted project's `.codex/hooks.json`; hooks must be trusted (`/hooks` in the CLI), and the app has a "Review hooks" entry. Not stated: that a `UserPromptSubmit` hook can block a prompt with its own message (only `continue: false` and `systemMessage` are documented).
- Skills load from `.agents/skills` (repo) and `$HOME/.agents/skills`; `$skill` in the CLI and IDE, `@` in the app. `setup` still writes `~/.codex/skills/drishya`; the docs' user folder is `$HOME/.agents/skills` and **that location was not tried**.
- Plugins bundle skills, MCP servers and hooks and install from the app's Plugins tab or `/plugins` in the CLI. "The IDE extension doesn't support plugins." Not stated: install scripts, `codex://` links. **Not built.**

**Antigravity** ([Browser](https://antigravity.google/docs/ide/browser), [Hooks](https://antigravity.google/docs/hooks), [Plugins](https://antigravity.google/docs/plugins), [Skills](https://antigravity.google/docs/skills))
- "Antigravity IDE doesn't include a built-in browser": `/browser` drives the user's local Chrome through the DevTools MCP server. A built-in side-panel browser exists only in the separate Antigravity App (v2.30+). Not stated: that a chat link opens in an IDE pane; no URL-opening tool is named. So Drishya treats Antigravity as a terminal host and opens the system browser. **Not run in the GUI.**
- `PreInvocation` can block a prompt before the model, but it panics upstream (already recorded), so there is no hook. Skills load from `.agents/skills` (workspace, legacy `.agent/skills` still works) and `~/.gemini/config/skills`; plugins from `.agents/plugins/` and `~/.gemini/config/plugins/`, installed with `agy plugin install <git url or path>`. **Not built.**

### Antigravity: why there is no panel extension (10 December)

The idea was a small VS Code-style extension (which would also serve VS Code, Cursor and Windsurf) with a command that shows Drishya in a webview beside the editor. **It cannot work with Drishya's current security contract**, so none ships.

A throwaway extension was run in VS Code 1.149.1 on Windows with a scratch profile, framing pages from a scratch loopback server:

| Page sent | In a webview panel |
|---|---|
| Drishya's headers (`X-Frame-Options: DENY`, `frame-ancestors 'none'`) | Blocked: the page never runs |
| No framing header | Runs (the webview's CSP names the address in `frame-src`) |
| `frame-ancestors vscode-webview:` alone, or `vscode-file:` alone | Blocked |
| `frame-ancestors vscode-webview: vscode-file:` | Runs |
| Cookies from the framed page | Only `SameSite=None; Secure` is sent; `Strict` (Drishya's) and `Lax` are not |

A webview's content is always framed ([webview guide](https://code.visualstudio.com/api/extension-guides/webview): "an `iframe` within VS Code"), and `vscode.env.asExternalUri` changes nothing for a local address.

Drishya refuses framing on purpose ([decision, 14 November](../decisions/log.md); [the EMBED contract, iframe-only hosts](../review/embed-1-in-app.md)). That contract asks for a separate agreement first: one exact validated origin, per-instance opt-in, and a non-cookie credential held in memory. A webview's origin is random for each panel, so the agreement would have to name the `vscode-webview:` and `vscode-file:` schemes instead. Nothing was relaxed.

**Decided 10 December (orchestrating session): framing stays blocked and there is no panel extension.** Until Antigravity has a built-in browser, its users type `drishya` in its terminal, which opens the session in the system browser with no model call.

Also worth knowing:

- **Which Antigravity.** The `Antigravity` 2.39.0 app installed on this PC is not a VS Code build (its package is its own Electron app), so it cannot take such an extension. The same PC's `~/.antigravity/extensions` holds 24 gallery-installed VS Code extensions, left by a VS Code-style editor.
- Antigravity's docs ([extensions](https://antigravity.google/docs/ide/extensions), [browser](https://antigravity.google/docs/ide/browser), [plugins](https://antigravity.google/docs/plugins)) do not say which extension marketplace the IDE uses or whether it installs a `.vsix`. Its "plugins" (`agy plugin install`) are not VS Code extensions.
- Nothing was run inside Antigravity.

### What was run, and what was not

Checked on a Windows PC with real sessions, a scratch Drishya home, and a temporary home for `setup`:

- **Claude desktop app:** the pane flow was walked by hand in a desktop Code-tab session, the skill's own steps: `drishya open --home --json` (prints `pane:true` and the link, starts no window), then `navigate` in the Browser pane. The home page rendered. The skill as a Claude-run slash command inside the desktop app was **not run end to end**.
- **Claude Code, `claude -p '/drishya'`:** with the hook, the prompt was blocked with 0 model turns and the session opened in about 3.6 to 4.1 s, Claude's start-up included. With only the skill, 2 model turns and about 8.8 s (before the pane-aware skill, so the new skill's wording is untested in a model run).
- **Codex 0.165, `codex exec`:** the model found and read the project skill and ran `drishya open`; it failed only because `drishya` was not on `PATH` in the scratch.
- **The app's Codex with the real hook (10 December):** the app's own `codex.exe`, started as the app starts it, ran `drishya hook codex` from this branch in temporary homes with a dead model provider. With no pane remembered the hook stepped aside and started nothing; with a remembered pane that was not open it also let the prompt through (no tip, nothing blocked); with a pane open it switched it and said "Opened in Drishya.", each hook answer in about 1 s. The pane there was driven over HTTP, **not the app's Browser**.
- **Antigravity:** nothing was run in the GUI.
- **Install:** `npm install -g drishya@<version>` is run through an injectable runner in the unit tests; **it was not run against the npm registry** (the package may not be published yet).
- **Speed:** a session that is already imported opens in under a second (0.31 s for a 1.09 GB Codex session). The first open imports it: 43.8 s for that session, with streamed progress so it does not time out. 64, 223 and 319 MB sessions also opened.
- A brand-new session has no journal until its first reply, so `/drishya` on the very first prompt opens the home page (skill) or says so (hook).

## One Drishya per home

There is one Drishya process per data folder (`<home>/serve.pid`). `drishya`, `open`, `embed`, the hooks and `embed-mcp` all look for it and ask it for a one-use link; they start a detached one only when none runs, and it stops by itself ten minutes after the last view closes (24 hours while a remembered pane exists). A `drishya serve` you already run is the same process. Discovery holds no credential: the launcher leaves a one-use claim file in a folder only you can read, the running Drishya consumes it, and the link's code is exchanged for the ordinary HttpOnly session cookie. No token is placed in a URL or in a file a page can read.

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
- Through `drishya embed`, it runs in the background and stops by itself ten minutes after the last pane closed (24 hours while a remembered pane exists).
- It never touches a `drishya serve` you already run, and the two can be open at once.

## Narrow panes

The pane opens on Conversation, the narrowest complete way to read a session, and works from 360 px wide. Work, Files and the rest of the session view are the same as in the full app; there is no session library in a pane.

## Commands

```sh
drishya setup [--harness all|claude-code|codex|antigravity] [--install] [--project] [--link] [--remove] [--print]
drishya open [--session <id>] [--harness H] [--print] [--json]   # no agent, no model call; in an app with a pane it prints the link instead of opening a window
  --home              the home page, to pick a session there
  --home-if-missing   the home page when the session cannot be found
  --system-browser    open a window even inside an app with a pane
drishya                                                            # the same as: drishya open
drishya hook <claude-code|codex|antigravity> [--link]                    # zero-LLM prompt hook handler (stdin/stdout)
drishya embed --session <harness-session-id> [--cwd DIR]          # this exact session
drishya embed --latest --cwd DIR                                   # newest session in this checkout
drishya embed <rec_…>                                              # an imported Drishya recording
  --open     open the system browser instead of printing the link
  --attach   keep the view tied to this process (for a host app that owns it)
drishya embed-mcp                                                  # the MCP server above
```

Details for host apps and the security contract: [embed-launcher.md](embed-launcher.md) and [the EMBED contract](../review/embed-1-in-app.md).
