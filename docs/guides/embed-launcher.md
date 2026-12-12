# Embed launcher: reference for host apps

For setup in Claude Code or Codex, see [embed.md](embed.md). The [embed contract](../review/embed-1-in-app.md) defines the private handoff and host acceptance.

## Five lines for a host app

```sh
drishya embed --json --session "$NATIVE_SESSION_ID" --harness codex --cwd "$PROJECT"
# -> {"url":"http://127.0.0.1:PORT/?embed=1&recording=rec_…#launch=<one-use code>","port":PORT,"recordingId":"rec_…","mode":"top-level"}
# Load `url` once as a top-level page in your webview or browser tab (never an iframe). The code signs in once, for 60 s.
# The page swaps it for an HttpOnly cookie and cleans the address bar. The view stops by itself 10 minutes after the pane closes (24 hours while a remembered pane exists).
# On failure: exit 1 and {"error":{"code","message"}}. Use the selected provider and its native session ID.
```

## Selectors

Exactly one of:

- `sessionId` / `drishya embed <rec_…>`: a recording already imported into this Drishya home.
- `nativeSessionId` / `--session <id>`: the harness's own session ID. It matches a discovered journal whose first records state that ID, or whose name is `<id>.jsonl` (Claude Code) or `rollout-…-<id>.jsonl` (Codex). IDs are 8–128 characters of `A-Z a-z 0-9 _ -`; nothing path-shaped is accepted.
- `latest: true` / `--latest`: the newest top-level session, by journal modification time, then stable identity.

Optionally `harness` / `--harness` (`claude-code`, `codex` or `antigravity`) restricts `latest` and `nativeSessionId` to one agent. `drishya open` is `--latest --cwd <current folder>` with the system browser (or `--print`), with a plain-text one-line result instead of JSON.

`cwd` / `--cwd` must be absolute. It is compared by canonical real path (case-folded on Windows); `latest` and `nativeSessionId` only consider journals in that exact checkout, and an explicit recording in another checkout is `CHECKOUT_MISMATCH`. Imports use the normal sealed ingest path, and passive following starts for the selected recording.

Errors exit nonzero with one JSON line, `{ "error": { "code", "message"[, "detail"] } }`, with fixed messages that never echo arguments, paths or content: `INVALID_SELECTION`, `CHECKOUT_UNAVAILABLE`, `CHECKOUT_MISMATCH`, `SESSION_NOT_FOUND`, `NO_SESSION`, `IMPORT_IN_PROGRESS` (a large first import is still running; try again, it continues), `IFRAME_UNSUPPORTED`, `EMBED_UNAVAILABLE`. Every `--frame-ancestor` value is refused before storage or any process starts.

## Processes

There is **one Drishya process per data folder**. Its record is `<Drishya home>/serve.pid` (`{ pid, port, kind, instanceId, … }`), created exclusively (a temp file then `linkSync`), so two starts can never both own it. `kind` says whether it is a `drishya serve` or a detached embed worker. Every entry point (`serve`, `open`, `embed`, the hook, `embed-mcp`) reads that record, checks the process is alive and the port answers, and asks that Drishya for a one-use pane link. Only when none runs does it start a detached embed worker. A dead pid or a refused port makes the record stale and it is removed; the owner removes its record on every exit path.

How a launcher proves itself to the running Drishya without a credential in any file a page can read: it creates `<Drishya home>/embed-discovery/claim-<32 hex>` (empty, in a folder only the current user can read) and quotes that name to `POST /v1/embed/open`. The server deletes the file to accept the claim, so it is single use and good for 30 seconds; a request without a live claim is refused. The request selects a recording and the response carries the launch code (`#launch=`, one use, 60 seconds). Nothing in the folder is a token, and the claim names no recording.

- **`drishya embed`** (default) asks the instance, prints the result and exits. A detached worker it had to start stops itself ten minutes after the last pane looked at it (24 hours while a remembered pane exists; `DRISHYA_EMBED_IDLE_MS`, `DRISHYA_EMBED_KEEP_ALIVE_MS`).
- **`drishya embed --attach`** also starts the worker with `--exit-with <pid>`, so it ends within a second of the launching host going away.
- **`drishya embed-mcp`** and the hook use the same client; there is no separate worker per MCP server.

A first import of a large journal can take minutes. The instance streams a short progress line every 5 seconds, and the launcher waits as long as they keep coming (60 seconds of silence means a hung instance and fails as `EMBED_UNAVAILABLE`). After 15 minutes it stops waiting and answers `IMPORT_IN_PROGRESS`, "still importing a large session, try again". The first open finishes the import without waiting for the Claude lineage search (`lineage: 'later'`), which runs in the background.

The folder is owner-only (Windows: System32 `whoami` and `icacls` remove inheritance and every other account, then read the DACL back as SDDL and fail closed with the failing step named in `detail`; POSIX 0700/0600 with an ownership check) and carries a `.private-v1` marker. Each launch sweeps claim files older than 30 seconds, and the files the earlier per-worker design left behind (`<32 hex>.json`). A launcher never contacts a listener on a port it was not given by a live record, and never sends it a token.

## The browser exchange

1. The pane loads `/?embed=1&recording=<id>#launch=<code>` as a top-level document.
2. `apps/ui/src/lib/embed-boot.ts`, the first module the page evaluates, reads the code into a module variable and replaces the address with `/?embed=1#/r/<id>` before any other module runs. The code never reaches storage, the DOM, logs or React state.
3. The page posts `{ code, recordingId }` to `POST /v1/embed/session` (same origin, `application/json`, at most 2 KiB, no query string or `Authorization`). Host, Origin and loopback checks run first.
4. A code is 32 random bytes, kept only as a SHA-256 digest with its recording and expiry, compared in constant time, and consumed exactly once, including under concurrent requests. Wrong recording, expired (60 s), evicted (over 32 outstanding), replayed or restarted-daemon codes all get the same 401.
5. Success sets the ordinary `HttpOnly; SameSite=Strict` session cookie with the usual expiry, cap and revocation, and answers `{ ok: true, recordingId }` with `Cache-Control: no-store`.

Framing stays refused: `X-Frame-Options: DENY` and CSP `frame-ancestors 'none'` on every response, normal and embed alike. **No header is relaxed.** The pane must be a top-level guest (a browser pane, Electron `WebContentsView`/`webview`, a tab or a window), never an HTML iframe.

A pane cookie is browser sign-in only. Workspace approval, controller consent and the idle-other-clients acknowledgement are still required before any composer acts; Antigravity and bundles stay passive.

## MCP: `drishya.open_view`

Stdio JSON-RPC: `initialize` (answers protocol `2024-11-05`, `2025-03-26` or `2025-06-18`), `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Clients see the tool as `drishya.open_view` (Codex) or `mcp__drishya__drishya_open_view` (Claude Code). Give an exact `nativeSessionId` or `sessionId`, with optional `harness`, `cwd` and `systemBrowser: true`. The server rejects ambiguous native IDs and reserves explicit `latest` selection for the local CLI.

What the tool returns:

- **Host without private handoff:** the tool returns `HOST_HANDOFF_UNAVAILABLE` before creating a worker. Use the system browser fallback.
- **`systemBrowser: true`:** Drishya asks the OS to open the link and reports `system-browser-requested`. The result carries the cleaned `/?embed=1#/r/<id>` route. If the OS does not open a window, use the exact recording ID with `drishya embed` in a local terminal.
- **A host that keeps `_meta` private** declares `capabilities.experimental["drishya.privateLaunch"] = {}` at `initialize` (an object: MCP's schema requires one, and clients reject `true`). It then gets the link in `_meta["drishya/privateLaunch"]` and the cleaned route in content.

## Desktop host apps

A host button uses `node <cli> embed --attach --session <native id> --harness <harness> --cwd <checkout>`. Pass arguments as an array with the absolute CLI and checkout paths. Read the JSON privately, check the origin and selected recording, and load the URL in the host's sandboxed top-level guest with Node access, popups and unexpected navigation disabled. Keep the owned process while the pane is open. Persist only the cleaned route. See the contract's §6 for T3 Code.

## Windows discovery ACL

The discovery directory gets a protected current-user-only DACL. System32 `whoami` identifies the user and `icacls` reads back nonlocalized SDDL. A fixed encoded System32 PowerShell script calls `.NET Directory.SetAccessControl` to replace the DACL in one operation; the directory is passed through the environment, never interpolated into script text. This handles orphaned account SIDs for which `icacls /remove` returns 1332. No ACL reset or widened intermediate DACL is used. Every subprocess has a 30-second bound and final verification fails closed. Tests use scratch homes only.
