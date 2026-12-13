# PERF-3: ordinary live steps against the 10 December targets

13 December 2026 · [Issue #582](https://github.com/drishya-dev/drishya/issues/582) · targets in the [decisions log](../decisions/log.md) · earlier numbers: [16 MiB bursts](perf-3-combined.md)

## Result

All four targets hold on the five sessions measured, after one daemon change. Before it, the 1.09 GB session failed target 1 (about 1.5 to 2.1 s).

| Target | Result with the change |
| --- | --- |
| Ordinary step (14 KB, 100 KB, 1 MB) visible in about 1 s, p95 | Pass. 0.26 to 0.68 s |
| Input p95 at most 200 ms while updates arrive, bursts included | Pass. At most 112 ms in ordinary steps and 168 ms in a 16 MiB burst, except [one run](#alternating-pairs) at 272 ms |
| A rare multi-MB burst may take a few seconds | 16 MiB visible in 1.5 to 3.0 s |
| Memory flat across appends | Pass. See [memory](#memory) |

## What was wrong

At 1.09 GB a step took 1.4 to 2.1 s, while the page itself was quick: the change notice reached it within 30 ms of the append, and it painted about 150 ms after the data arrived. The time was the history request, about 1 s. Of that, folding the new turn took about 110 ms and **saving the view to the history index took about 0.8 to 0.9 s**, before the reply was sent. The save rewrites every row of the view to find the few that changed, so it grows with the session, not with the step. The same wait delayed the page's further requests while it caught up with a burst.

## The change

The view in memory already answers every read, so a large view (6,000 observations or more) that was only appended to is now saved after the reply, once appends pause for 3 s, in the same chunks the background build uses ([history worker](../../apps/daemon/src/history-worker.ts)). Nothing the page shows or how it moves changes. Smaller views and rebuilt views are saved as before.

- Until the save lands, the stored revision is old, so a restart never takes the saved copy for current; it resumes the remembered fold and appends the tail.
- The waiting save is written at once before stored rows are swept (forgetting a session), when another large view takes its place, and on close. Closing right after appends to a very large session can take up to about a second longer.
- Artifact and prose lookups now read the view in memory instead of the saved rows.

At 1.09 GB, appends landing 0.6, 1.1 and 2.5 s after the previous step, including while a save is running, stayed at about 0.7 s.

## Measured

Two sets of runs, "main" first and then the change, not alternated; the [alternating pairs](#alternating-pairs) below are the fairer comparison for the first and third sessions. Medians of 3 runs; the three values are each run. "Step visible" runs from the append to the step's last sentence in the viewport, two frames painted, and is the p95 of 30 steps.

| Session (bytes, observations) | Step visible p95, before → after | 16 MiB burst visible, before → after | Burst input p95, before → after |
| --- | --- | --- | --- |
| Codex `01a13f4c` (166,440,091; 8,644) | 919 → **263 ms** (885/923/919 → 263/270/262) | 4.2 → 1.7 s | 248 → 96 ms |
| Codex `01a10c2c` (563,751,533; 30,634) | 653 → **324 ms** (1600/653/651 → 324/315/333) | 2.3 → 1.8 s | 104 → 88 ms |
| Codex `01a1484d` (1,095,491,166; 77,271) | 1,857 → **684 ms** (1857/1506/2126 → 684/681/728) | 5.0 → 3.0 s | 128 → 136 ms |
| Claude Code `52fc7d15` (157,139,327; 11,635) | 338 → **264 ms** (333/338/353 → 272/264/261) | 1.8 → 1.6 s | 112 → 120 ms |
| Claude Code `dd136b25` (319,038,727; 35,696) | 586 → **410 ms** (599/585/586 → 430/410/405) | 2.9 → 2.0 s | 104 → 104 ms |

All 450 steps of each set appeared. With the change, key-press p95 during ordinary steps was 40 ms on every session except 1.09 GB (96 to 104 ms), and long tasks had a p95 of at most 164 ms; the longest long task in any step or burst was 184 ms.

## Memory

Over 30 ordinary appends the page's JavaScript heap (after a forced collection) went up by at most 3 MiB, the same before and after the change. A longer run of 90 appends (about 34 MB) on both Claude Code sessions showed it levelling off at 18 and 22 MiB, with the number of on-screen elements staying bounded. The daemon's memory rose by 36 and 69 MiB over those 90 appends, in line with the content added, most of it in the first half.

## Method

- `pnpm ui:build`, then `node scripts/bench-live-steps.ts <journals>`; `--phases` adds the page's developer probe, request timings and the history worker's own timings.
- Each run: the real journal is copied (the source is only read) into a scratch directory; the daemon runs in its own process on a scratch store and empty harness homes and follows the copy by its own polling; Playwright Chromium (headless) at 1440 × 900 with default motion opens the session and waits for the background load to finish.
- 30 invented turns of about 14 KB, 100 KB and 1 MB are appended one at a time (shell calls with output, one edit, a closing sentence), then one 16 MiB burst of 100 KB turns. A key press is sent every 100 ms without waiting for the page, so a blocked page shows the delay.
- Windows 11, Node 24.14.0, i9-14900HX (32 logical CPUs), 31.6 GiB RAM, mains power.

## Limits

- One Windows machine. Claude Code and Codex only.
- Appends are invented turns in each harness's record format, not replayed real turns. Claude sub-agent files were not copied.
- The bursts are not the same shape as in the [earlier runs](perf-3-combined.md) (the last 16 MiB of the real journal), so those numbers are not comparable.
- The first "before" set ran with a desktop browser open (under one core).

## Alternating pairs

Main and the change run by run, so that drift in the machine affects both. Step visible p95 / 16 MiB burst visible / burst input p95.

| Pair | 166 MB main | 166 MB changed | 1.09 GB main | 1.09 GB changed |
| --- | --- | --- | --- | --- |
| 1 | 344 ms / 1.8 s / 112 ms | 277 ms / 1.7 s / 120 ms | 1,566 ms / 4.5 s / 144 ms | 690 ms / 3.0 s / 128 ms |
| 2 | 334 ms / 1.9 s / 104 ms | 266 ms / 1.6 s / 112 ms | 1,601 ms / 4.4 s / 112 ms | 1,325 ms / 5.2 s / 272 ms |
| 3 | 352 ms / 1.9 s / 136 ms | 261 ms / 1.7 s / 88 ms | 1,505 ms / 4.4 s / 128 ms | 702 ms / 3.0 s / 136 ms |

- **The 166 MB figures of the first "before" set did not repeat.** Main measured 0.33 to 0.35 s and 1.8 to 1.9 s for the burst here, against 0.92 s and 4.2 s above, so that set was slowed by something on the machine; its cause was not established. The same is likely of the 1.6 s first run at 564 MB. The change makes a smaller difference at 166 MB (about 75 ms) than the first table suggests.
- **The 1.09 GB result repeated**: about 1.5 s on main, 0.7 s with the change.
- **One changed run was slow** (pair 2, 1.09 GB). Its first 27 steps took about 0.63 s; the last three took 1.1 to 1.3 s and the burst 5.2 s, with the page's own long tasks up (p95 245 ms against about 160), which this change does not touch. Three further runs on that session gave 687, 693 and 698 ms, bursts 2.9 to 3.0 s and burst input p95 120 to 168 ms.

## Checked

- `check:affected` ran the full browser suite (Edge): 1,035 parallel and 83 serial tests passed. Three did not: `investigation-finishing.spec.ts:98` fails the same way without the change (a CSS value Edge reports differently), `reading-column-edges.spec.ts:227` passed when run again, and `site-finished-product.spec.ts:28` needs a site build the worktree did not have.
- Daemon unit tests (596 passed, 1 skipped) and two new ones for the deferred save; typecheck.
- Real sessions, at 600 and 1440 px: Codex `01a1484d` and Claude Code `dd136b25`. On both, the 12 newest artifacts opened before the save had run, the waiting save was written on close, and the reopened session showed the last appended step. Screenshots stayed local.
