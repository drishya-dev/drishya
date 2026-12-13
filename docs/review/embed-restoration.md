# Corrected embed restoration — 21 November 2026

Scope: issue #562, restoring the embed functionality from reverted #549 onto `3d35036d`. The unrelated expanded-card, toolbox/hover and branch-facts polish from #549 is excluded. The existing shared main layout remains the basis of the embed view.

## Corrections and evidence

The final #549 head `41c0dfc0` already fixed Claude hook JSON nesting, passed the hook session identifier, resolved domain-relative SDDL aliases, and restored horizontal expanded-card scrolling. Those earlier findings are not reported as new defects here. The generic card rules are outside this focused restoration.

Two residual hook problems were reproduced before fixing: invalid/missing session IDs fell back to newest-session selection, and Windows command lookup executed a checkout-local `drishya.cmd`. The reference hook now requires the exact native ID and absolute checkout; Windows runs the actual global npm package Node entry from absolute PATH entries outside that checkout, without a shell. Invalid checkout/session input blocks with a fixed explanation. Installation and timeout errors are explicit. Setup uses an absolute hook path and a 65-second outer timeout for its 60-second child bound. The guide no longer promises zero latency.

Windows embed tests also failed with `DISCOVERY_UNSAFE (icacls remove: exit 1332)` for orphaned account trustees inherited into scratch folders. Numeric `icacls /remove` still attempted account resolution. A fixed, encoded System32 PowerShell script calls the .NET directory ACL API to replace the protected DACL with the current-user allow entry. The path travels through an environment value; no captured value enters script text. The existing independent SDDL verification still fails closed. A deterministic orphaned-account regression supplements the original explicit-foreign-trustee test. No real Drishya home ACL was changed.

## Verification

- Fresh worktree with its own frozen-lockfile install; no shared node_modules.
- Typecheck and UI production build passed.
- Four focused embed unit files: 26 passed, including hook selection/shadowing, orphaned Windows trustees, worker lifecycle, MCP and slow imports.
- Embed view/security browser specs: 15 passed, Chrome, two workers, at the agreed embed-only 360 minimum plus 600 and 1440.
- `package:verify`: packed isolated offline install, loopback-only network walk, Claude/Codex fixture imports, authenticated API and restart passed; security 712 passed, five existing skips.
- Real `content-parity` acceptance in scratch storage: Claude `rec_6b23303f`, 59.6 MB, 3256 operations; Codex `rec_0f40bebd`, 48.6 MB, 3214 operations.
- Real scratch embed panes at 600 and 1440: Claude `rec_b4eb42b6`, 108711 bytes; Codex `rec_dffd9ae1`, 213184 bytes. Both reached Session work with the pinned-view status, no Home brand button and no document horizontal overflow. Private screenshots remain under `.local/embed-evidence/` and are not committed.
- Focused independent code review of the hook and ACL corrections: no actionable findings.

## Remaining acceptance limits

This is a draft restoration, not a merge authorization or full-gate claim. The full batch gate was not run here. Genuine existing recordings were read-only imported and displayed; no fresh signed-in native `/drishya` hook/MCP invocation or actual desktop-host pane integration was performed. Claude's native executable is unavailable on this machine. The import and browser evidence must not be described as proof of those native integrations. Maintainer review and hosted cross-platform CI remain before merge.

## Hosted Windows follow-up

The initial Windows check (run 44873373918) passed 1923 tests but timed out the iframe-refusal test at 5312 ms against Vitest's 5000 ms default. That test serially starts six cold CLI processes; it is not a runtime refusal failure. It now has a 30-second test bound and each child a five-second bound. Local focused coverage was rerun before pushing this adjustment.

## Exact selection and private handoff, 25 November 2026

Updated the draft against main `4d87d40d`. A native ID now follows recorded identity when present, and multiple matches require an exact Drishya recording ID. The MCP tool accepts exact selection only. An ordinary MCP host receives no launch credential and starts no worker. A host that declares the private capability gets the credential only through the private handoff, or can request the system browser without receiving a credential. The latter reports an OS launch request, so a returned result does not imply the browser opened. Explicit `--latest` remains a separate terminal option.

Channel loss now asks the owned worker to close without waiting on a pending launch first. A completed request cannot subsequently open a browser after its client closes. Windows invokes System32's opener with startup commands disabled. The Windows MCP setup shows the absolute Node and package paths as separate arguments. Launch codes remain one-use, recording-bound for the exchange and expire after 60 seconds. The ordinary session cookie retains the existing daemon API, workspace consent and controller boundaries.

- Defect regressions reproduced contradictory/ambiguous identity, model-visible fallback, the delayed channel-close race and Windows opener resolution before the fixes. Both typechecks, the rebuilt UI, 31 focused units across five files with two unit workers, and 15 Edge embed browser checks with two workers passed. The 360 px cases were limited to desktop embed. There were no focused browser retries or skips.
- Genuine display in scratch storage passed at 600 and 1440 px for Claude `rec_b4eb42b6` (108,711 bytes) and Codex `rec_f1c7bb44` (174,722 bytes), four checks per recording.
- An ephemeral signed-in Codex 0.171.0-alpha.13 run issued one actual MCP tool call and got the expected private-handoff refusal. It used an exact synthetic recording ID and did not launch a browser. This proves the genuine runtime can reach the refusal path.
- Independent review checked credential handling, exact identity, pending-close ownership, documentation and Windows invocation. The final re-review found no actionable issues in those changes.

The Claude desktop app is signed out and a standalone Claude Code CLI was unavailable. A fresh native hook launch and successful OS browser navigation remain unverified. Keep the PR draft until a supported desktop host demonstrates private handoff, credential exclusion from host/model tools and persistence, and navigation, popup and guest close/reopen behaviour. The browser guest suite and display checks do not establish those outcomes.

## Zero-LLM cross-harness hook & setup convenience, 8 December 2026

- Added `drishya hook <claude-code|codex|antigravity>` (`apps/daemon/src/embed-hook.ts`) inside the CLI bundle itself so npm installs include the pre-LLM hook handler directly without copying repository script files.
- Added explicit opt-in `drishya setup [--harness all|claude-code|codex|antigravity] [--remove] [--print] [--json]` (`apps/daemon/src/embed-setup.ts`) to install or remove Claude Code (`~/.claude/settings.json` `UserPromptSubmit`), Codex (`~/.codex/hooks.json` `UserPromptSubmit`, PowerShell `& '...'` invocation on Windows), and Antigravity (`~/.gemini/config/plugins/drishya/` `PreInvocation`) zero-LLM hooks while keeping `serve`, `embed`, `open`, `embed-mcp`, observers, controllers, and npm install scripts free of native config writes.
- Guarded `embedWorker(true)`'s idle timer in `apps/daemon/src/embed-runtime.ts` with an in-flight request counter (`busy > 0`) so short idle timeouts do not exit the worker mid-import before `openEmbed` completes.

## Open that works: one process, three steps, 9 December 2026

- **Resumed sessions:** a native session is matched on its journal file name first and the stated ID second, so a resumed Claude Code session opens the conversation you are in. Unit-tested with a resumed journal. On this PC the repro copies were byte-identical, so the real-session check could not tell the two apart.
- **One Drishya per home:** `serve.pid` (from #592) is the single instance record, extended with `kind` and `instanceId`. `serve`, `open`, `embed`, the hook and `embed-mcp` find it and ask it for a one-use link; a detached worker starts only when none runs. Discovery stays credential-free (single-use claim files). See [embed-launcher](../guides/embed-launcher.md#processes).
- **Scoped discovery:** with `--harness` only that harness is searched, and an exact ID goes straight to its journal by directory listing.
- **Speed:** an already-imported session opens in 0.31 s (1.09 GB Codex session); the first open of that session took 43.8 s and streams progress. 64, 223 and 319 MB sessions also opened with no timeout. The Claude lineage search no longer blocks the first open.
- **Cleanup:** the record is released on every exit path and pruned on a dead pid or refused port; leftover claim files and the earlier per-worker discovery files are swept.
- **Setup:** `drishya setup --project` writes into the repository (and `.git/info/exclude`), every file is printed, `--link` puts a one-use link in the hook message, and a bare `drishya` opens this folder's newest session.
- **Not run:** the Codex hook (only the skill route under `codex exec`), clicking a hook-message link in the Claude desktop app, the Antigravity GUI route and `.agent/skills` location, and the user's own global `drishya` in their real hook.
