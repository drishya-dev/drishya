# #611: Antigravity read in the ingest workers, measured

13 December 2026 · PR #615

## Verdict

Following a 47.9 MB Antigravity session now keeps the daemon thread free: event-loop p99 stays at 18 ms or less
(target under 50), heartbeat p95 at 3 ms or less (under 5), appended lines show within 0.1 s and late task output
within 5 s (about 7 s). What is stored is unchanged.

## What moved

The ingest workers from #604 now read Antigravity as well as Claude Code and Codex. The Antigravity reader keeps state
about its journals (the chosen transcript, the conversation summary, task logs, the cursor checkpoint), so all of its
file work moved with it: finding the transcript, listing companions, reading, refreshing task logs, sealing and
committing. The worker builds the reader from the same roots, so redaction and output are the thread's own code. After
a worker ends, the next one restores the checkpoint saved with the cursor and primes its parser from the store.
Discovery (the Home list) is unchanged.

## A second stall, found while measuring

Moving the reader was not enough: with lines being appended, the daemon thread's p99 was still 175 ms. After every
update the thread asks for the session's title and workspace. Two of those three queries walked the recording in order,
so with no captured workspace they read all 45,000 rows, about 115 ms each time. They now use the
`(recording_id, kind)` index; the same test run gave 13 ms. This query is shared by every harness.

## Method

`node scripts/bench-antigravity.ts --session <prefix>` copies one real conversation (`99ef88f8`: 47.9 MB journal,
about 45,000 observations, 496 background tasks) into a scratch folder and runs the daemon in-process. It imports the
journal with its last 120 lines held back, follows it for 60 s, appends those lines in 12 steps over 60 s, waits, then
writes late output to five commands with no recorded result. An emulated viewer holds the change stream and re-reads
the history tail on each change; a heartbeat calls `/v1/health` every 50 ms. Three runs of `main` (81370bc2, which reads
Antigravity on the thread) and three of the PR, alternated, on mains power, with no other test process running.

Medians of three runs. On Windows the loop histogram cannot read much below 16 ms.

| Daemon thread | `main` | PR |
|---|---|---|
| Import: event-loop p99 / longest stall, ms | 229 / 283 | 17 / 23 |
| Import: heartbeat p95, ms | 12.9 | 1.8 |
| Following, nothing changing: p99 / longest, ms | 24 / 294 | 19 / 25 |
| Lines appended: p99 / longest, ms | 24 / 175 | 18 / 23 |
| Late task output: p99 / longest, ms | 21 / 156 | 18 / 22 |
| Heartbeat p95 while following, ms | 2.1–3.0 | 2.2–2.8 |

| Seen by the viewer | `main` | PR |
|---|---|---|
| Appended lines visible, median / slowest, ms | 50 / 203 | 61 / 64 |
| Late task output visible, median, s | 4.6 | 4.5 |
| Import, s | 20.9 | 22.8 |
| History tail read, p50, s | 2.3 | 2.3 |
| Process memory at the end, MB | 654 | 753 |

The cost is about 100 MB of memory (a worker's own heap) and, within run-to-run variation, a slightly longer import.
`main`'s per-update stalls are the metadata query above; its p99 while following was already under 50 ms, but its
longest stall was not.

## Checks

- **Same output, real journals.** Stored by the workers and by the daemon thread into separate homes, then compared row by row once task logs were drained: Claude Code `afb7e9bb` (1,034 rows), Codex `01a0ae7c` (580), Antigravity `99ef88f8` (45,841) and `fc41972f` (15,600): no difference.
- **From-zero rebuild = live result**, followed with 200 lines appended: `fc41972f` (2,769 operations) and `99ef88f8` (8,802): no differing value outside revision fields.
- **600 and 1440 px**, followed while growing: Claude Code `afb7e9bb`, Codex `01a0ae7c`, Antigravity `fc41972f`: rendered, no page error, alert or horizontal overflow.
- **Restart and fault cases for Antigravity:** worker ended between reads and killed mid-read (no lost or repeated step), failing read with Retry, followed session after a killed worker, locked database, rescan, removed journal.
- typecheck; 322 test files (2,166 passed, 2 skipped); security (816 passed); `package:verify`; both builds; demo bundle unchanged; `check:real -- antigravity` and `-- antigravity-live`.
- Browser specs (10 files, Edge): 25 of 26 passed; `b2-live` reader anchor was off by 1 px once and passed 3 of 3 alone. The full suite is left to CI.

## Noticed, not changed
- Only the first 256 KiB of a background task log is captured, so output added after that never appears, on `main` and here. Seen with a 7 MB log in the real session `fc41972f`.
