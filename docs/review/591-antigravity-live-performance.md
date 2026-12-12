# #591: live Antigravity rebuilds and task polling, measured

12 December 2026 · PR #593 · before = `main` 83efe220, after = the PR with that `main` merged (ee2f6e97).

The tables were measured with a slowest polling tier of 15 s. It is now 5 s (0784b5bf), so late output shows sooner;
the reads, folds and page figures do not depend on it, but CPU was not re-measured (see *How task logs are polled now*).

## Verdict

On a large live session, CPU and task-log reads drop clearly and history pages answer faster. Part of #591 stays open
(see *Left*).

## Method

One run: a fresh scratch `DRISHYA_HOME`, a scratch copy of one real Antigravity conversation (`99ef88f8`: 47.9 MB
journal, 15,737 lines, about 46,000 observations, 499 background commands), `drishya serve` alone with no embed worker,
and a viewer that re-reads the history on each change event. Three runs before and three after, alternated. CPU is
process CPU time across all threads. The copy holds only `transcript_full.jsonl`: the adapter follows whichever of that
and `transcript.jsonl` reaches the later step, so a complete second file would hide the appended lines.

## CPU, seconds per minute (median of 3)

| Phase | Before | After |
|---|---|---|
| Import (25 s, CPU seconds) | 27.0 | 22.7 |
| First 3 minutes after import | 46.5 | 1.1 |
| Journal growing (last 60 lines appended over 60 s) | 43.0 | 19.2 |
| 90 s after the appends | 3.4 | 1.3 |
| Journal rewritten | 55.9 | 56.0 |
| Whole run, total CPU seconds | 276 | 106 |

The 3 minutes after import are so different because `main` reads the task logs 8 at a time and rebuilds the whole
history after each batch, so it is still catching up then. Once both have settled the gap is small: separate 20-minute
idle runs (one each, three settled 5-minute windows) gave 2.4 / 4.1 / 4.1 on an earlier `main` (6895baf1), and
1.9 / 1.7 / 1.4 on this PR before the last `main` merge (8918d834).

## Task logs, history folds and pages, per run

| | Before | After |
|---|---|---|
| Task-log reads, whole run | 1416 / 1373 / 1373 | 496 / 496 / 496 |
| Task-log reads per minute, nothing changing | about 215 | 0 |
| Task logs read at least once | 458 / 459 / 454 | 496 / 496 / 496 |
| Full history folds | 64 / 77 / 75 | 6 / 6 / 6, all in the background |
| Resumed folds | 0 / 0 / 0 | 7 / 7 / 7 |
| Page time in the worker, p50 ms | 2437 / 2189 / 2188 | 381 / 353 / 358 |
| Page time in the worker, p95 ms | 3062 / 2610 / 2546 | 1355 / 1139 / 1558 |
| Process memory at the end, MB | 416 / 430 / 385 | 492 / 489 / 423 |

After, each run ends with 38 more task results than before: the same operations, with the results `main` had not reached
yet. No operation has more than one step result and one task result.

Memory at the end of a run is higher after (about 70 MB at the median). The cause was not investigated.

## How task logs are polled now

Each due task gets one `lstat`. The log is read only when its size or modification time changed. A log written in the
last minute is looked at on every refresh and a quieter one every 5 s; any change returns it to every refresh. So an
unchanged log still costs one `lstat` every 5 s: about 4,600 a minute for the 384 tasks here with no recorded
completion. A sweep of 511 logs took about 36 ms of CPU, so this is expected to add about 0.2 s/min to the figures
above, which were taken with a third tier of 15 s for logs quiet over 10 minutes.

With a viewer open a refresh runs about every 2 s, so late output of a quiet task shows within about 7 s. On this
session `main` needed up to about 2 minutes, one round of 8 tasks at a time. On a session with only a few tasks `main`
was quicker (about 2 s).

A repeat of the after runs was started on battery in a power-saving mode and stopped: every fold and write took about
twice as long, so its CPU figures cannot be compared with these. Its counts matched (496 log reads, 6 full folds).

Antigravity records no other completion marker we could rely on: none of the 511 logs has a `Status:` line, and only a
few end with words such as "exit" or "completed", which a command's own output can contain.

## Why full folds remain

A replaced row is a rewrite, and a rewrite rebuilds. The six full folds are one at import and, by their count and order
in the server log, one after each of the five row replacements made while the journal grew. Removing them needs the
reducer to replace an operation in place: it folds in order, so a page cannot be patched on its own. That is a separate
change. It can save at most part of the 19 s/min spent while the journal grows.

## Faithfulness and other checks

- `fc41972f` (a copy, 200 lines appended live): 10 resumes and 13 background folds, and the whole paged history equals
  one built from zero (2,000 pages, 2,769 operations, no differing value outside revision fields).
- `pnpm check:real -- antigravity` and `-- antigravity-live` pass on the real sessions.
- Typecheck and the units of `ingest`, `adapter-antigravity` and `history-worker` pass on the final code. 15 targeted
  browser spec files (46 passed, Edge, 3 workers), `pnpm package:verify` and the two checks above ran with `main`
  83efe220 merged, before the tier change.
- History at 600 and 1440 px was opened on `fc41972f` on 11 December (no page error, no overflow) and not again: the PR
  changes no UI file.

## Left

1. A fold that replaces an operation in place, so a rewritten row does not rebuild everything.
2. From #591: scoped `discover()` in `openEmbed`, and whether `open`/`embed` should stop polling with no viewer.
3. A journal rewritten in place keeps the server at full CPU for the whole 60 s window, with no change event, on `main`
   and on this PR alike. Not investigated.

Claude Code and Codex were not measured: their rewrite version never moves, so their path is unchanged apart from the
one-off index rebuild for `HISTORY_VERSION` h4.
