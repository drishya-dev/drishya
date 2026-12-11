# #591: live Antigravity rebuilds and task polling, measured

11 December 2026 · PR #593 · before = `main` 6895baf1, after = the PR on that same `main` (5c779126).

## Verdict

Resuming works and history pages answer faster during live work. **CPU does not go down**, and the polling backoff has
no effect on the large session measured. #591 stays open.

## Method

One run: a fresh scratch `DRISHYA_HOME`, a scratch copy of one real Antigravity conversation (`99ef88f8`: 47.9 MB
journal, 15,737 lines, about 45,000 observations, 499 background commands), `drishya serve` alone with no embed worker,
and a viewer that re-reads the history on each change event. Three runs before and three after, alternated. CPU is
process CPU time across all threads.

## CPU, seconds per minute (median of 3)

| Phase | Before | After |
|---|---|---|
| Import | 63.2 | 57.9 |
| First 3 minutes after import (task catch-up) | 42.0 | 46.0 |
| Journal growing (last 60 lines appended) | 59.8 | 53.3 |
| 90 s after the appends | 5.3 | 7.5 |
| Journal rewritten | 31.8 | 42.4 |
| Whole run, total CPU seconds | 274 | 281 |

The append figure after ranged from 31.7 to 59.8, so that difference is within noise.

A separate 20-minute idle run (one each): the three settled 5-minute windows were 2.4 / 4.1 / 4.1 before and
3.9 / 4.6 / 2.7 after.

## History folds and pages, per run

| | Before | After |
|---|---|---|
| Full folds | 16 / 50 / 13, nearly all blocking the history worker | 14 / 14 / 18, all in the background |
| Resumed folds | 0 / 0 / 0 | 14 / 11 / 21 |
| Page time in the worker, p95 ms | 3831 / 5493 / 5706 | 1545 / 1602 / 1515 |
| Page reads completed | 80 / 63 / 77 | 108 / 108 / 113 |

## Why polling did not drop

Task-log opens stayed at about 220 a minute, before and after. In one after run, 384 of the 496 tasks polled had no
recorded completion. Each refresh polls 8 of them, so a full round takes about two minutes. That is longer than the
30-second backoff cap, so the backoff never delays a poll. Finished tasks do settle, but the list stays far above 8.

## Why full folds remain

Rows are still replaced while the finished tasks are first read: in a diagnostic run, 158 `checkpoint` receipts (the
"no final result" notice replaced once a task completes) and one `session.meta`. A replaced row is a rewrite, and a
rewrite rebuilds. Once the first round is over, idle recordings add nothing, on `main` too: the 12 to 15 repeated
observations in #591 did not reproduce with `serve` alone.

## Faithfulness and other checks

- `fc41972f`: after a live run with 17 resumes and 23 background folds, the whole paged history equals one built from
  zero (2,769 operations, no differing value outside revision fields).
- `pnpm check:real -- antigravity` and `-- antigravity-live` pass on the real sessions.
- `99ef88f8`/`fc41972f` copies only; History opened on `fc41972f` at 600 and 1440 px with no page error and no overflow.
- Claude Code and Codex were not measured: their rewrite version never moves, so their path is unchanged apart from the
  one-off index rebuild for `HISTORY_VERSION` h4.

## Left

1. Tasks that never record a completion need a polling rule that holds at hundreds of tasks, such as a backoff cap
   longer than a round. It delays the late output of a quiet task while the agent is idle, so the delay needs a decision.
2. A fold that replaces an operation in place, so a rewritten row does not rebuild everything.
3. From #591: scoped `discover()` in `openEmbed`, and whether `open`/`embed` should stop polling with no viewer.
