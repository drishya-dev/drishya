# #591: live Antigravity rebuilds and task polling, measured

12 December 2026 · PR #593 · before = `main` f8a309c9, after = the PR with that `main` merged (a676381f).

## Verdict

Following a large live Antigravity session, Drishya now uses about a third of the CPU, reads a task log only when it
changes, folds the whole history once instead of after every change, answers history pages three times faster and
ends with less memory.

## Method

One run: a fresh scratch `DRISHYA_HOME`, a scratch copy of one real Antigravity conversation (`99ef88f8`: 47.9 MB
journal, 15,737 lines, about 46,000 observations, 499 background commands), `drishya serve` alone with no embed worker,
and a viewer that re-reads the history on each change event. Three runs before and three after, alternated, on mains
power, each started only when no other test or benchmark process was running. CPU is process CPU time across all
threads. The copy holds only `transcript_full.jsonl` (the adapter follows whichever of that and `transcript.jsonl`
reaches the later step), and a synthetic `conversation_summaries.db` whose `step_count` grows with the journal, as
Antigravity's does.

## CPU, seconds per minute (median of 3)

| Phase | Before | After |
|---|---|---|
| Import (25 s, CPU seconds) | 27.8 | 18.0 |
| First 3 minutes after import | 46.5 | 1.4 |
| Journal growing (last 60 lines appended over 60 s) | 41.3 | 12.0 |
| 90 s after the appends | 4.5 | 1.1 |
| Journal rewritten | 55.4 | 54.9 |
| Whole run, total CPU seconds | 278 | 90 |

The 3 minutes after import differ so much because `main` reads the task logs 8 at a time and rebuilds the whole history
after each batch, so it is still catching up then. Once both have settled the gap is small: separate 20-minute idle runs
(one each, three settled 5-minute windows) gave 2.4 / 4.1 / 4.1 on an earlier `main` (6895baf1) and 1.9 / 1.7 / 1.4 on
an earlier state of this PR (8918d834).

## Task logs, history folds and pages, per run (median of 3)

| | Before | After |
|---|---|---|
| Task-log reads, whole run | 1380 | 496 |
| Task-log reads per minute, nothing changing | about 215 | 0 |
| Full history folds | 62 | 1 (at import, in the background) |
| Resumed folds | 0 | 15 |
| Page time in the worker, p50 / p95 ms | 2163 / 3514 | 794 / 957 |
| History read as the viewer sees it, mean ms | 2044 | 741 |
| Process memory at the end, MB | 421 | 363 |

After, each run ends with 38 more task results than before: the same operations, with the results `main` had not reached
yet. No operation has more than one step result and one task result.

## What made a live session rebuild

Three things, each now handled:

1. **Antigravity folds were never resumed.** The store keeps a per-recording rewrite version; a fold resumes until a row
   it has read is rewritten or removed.
2. **The "no final result" row.** A call without a result gets a notice, replaced in place when a background result
   arrives (167 times on this session). The notice now takes no timeline step (no surface drew it there) and is placed
   by its call, so a running fold adds it late or withdraws it, and equals a full rebuild. It still counts as a capture
   gap until the result arrives. Replay has that many fewer empty steps.
3. **The session header row.** It carried `nativeStepCount` from Antigravity's summaries database, which moves with every
   step, so a real live session rewrote the row as it grew. Nothing read the field; it is gone.

A journal step that Antigravity itself rewrites still rebuilds. That is rare: 5 of 73 real sessions have any, a handful
each.

## How task logs are polled now

Each due task gets one `lstat`. The log is read only when its size or modification time changed. A log written in the
last minute is looked at on every refresh and a quieter one every 5 s; any change returns it to every refresh. So an
unchanged log still costs one `lstat` every 5 s (about 4,600 a minute for the 384 tasks here with no recorded
completion), which the CPU figures include.

With a viewer open a refresh runs about every 2 s, so late output of a quiet task shows within about 7 s. On this
session `main` needed up to about 2 minutes, one round of 8 tasks at a time. On a session with only a few tasks `main`
was quicker (about 2 s).

Antigravity records no other completion marker we could rely on: none of the 511 logs has a `Status:` line, and only a
few end with words such as "exit" or "completed", which a command's own output can contain.

## With no viewer

The same session, imported and followed with nothing connected for 3 minutes, two runs each side:

| | Before | After |
|---|---|---|
| CPU over the 3 minutes, s/min | 0.32 / 0.37 | 0.62 / 0.60 |
| CPU in the last minute, s | 0.38 / 0.33 | 0.38 / 0.35 |
| Task logs read at least once, of 496 | 48 / 48 | 496 / 496 |

The higher total after is the one-off first read of all the logs; `main` had read a tenth of them. Once settled both
use about 0.35 s of CPU a minute. #591 asked whether `open` and `embed` should stop following with nobody watching:
they keep following. The poll already slows to 2 s without a viewer, the cost is under 1% of one core, and stopping
would lose output the harness later removes.

## Claude Code and Codex

Their rows are never rewritten in place this way, so this PR should not move them. Measured the same way (copies, import,
40 s idle, 60 lines appended over 60 s), two runs each side, on the largest usable local journals:

| | Claude Code `52fc7d15` (157 MB, 27,118 lines) | | Codex `01a13f4c` (166 MB, 8,692 lines) | |
|---|---|---|---|---|
| | Before | After | Before | After |
| Whole run, CPU seconds | 7.2 / 6.7 | 7.4 / 6.8 | 6.9 / 6.9 | 6.7 / 7.2 |
| History read as the viewer sees it, mean ms | 84 / 78 | 117 / 80 | 115 / 114 | 114 / 119 |
| Resumed / full folds while growing | 12 / 0 | 12 / 0 | 12 / 0 | 12 / 0 |
| Memory at the end, MB | 177 / 179 | 179 / 179 | 190 / 180 | 181 / 180 |

No difference beyond run-to-run noise.

## Faithfulness and other checks

- Two real sessions (copies, 200 lines appended live): the whole paged history equals one built from zero, with no
  differing value outside revision fields. `fc41972f`: 27 resumed folds, 1 background fold, 2,769 operations.
  `99ef88f8`: 25 resumed, 1 background, 8,802 operations.
- With `main` 0d91218e merged: typecheck, all package and daemon tests (180 files, 1,472 passed, 1 skipped), 16 browser
  spec files (57 passed, Edge, 3 workers), `pnpm check:real -- antigravity` and `-- antigravity-live`, and
  `pnpm package:verify` pass.
- `fc41972f` opened at 600 and 1440 px: history rendered, no page error, no horizontal overflow.

## Left

- A journal rewritten in place (shortened and changed) keeps the server at full CPU for up to the whole 60 s window, on
  `main` and on this PR alike. That is a reread of the journal, not a history fold. Not investigated.

#591's second item, scoping `discover()` in `openEmbed`, landed with #595.
