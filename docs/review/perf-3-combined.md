# PERF-3 combined benchmark: main + #584 + #586

9–10 December 2026 · [Issue #582](https://github.com/drishya-dev/drishya/issues/582) · [#584](https://github.com/drishya-dev/drishya/pull/584) (scoped blob references) · [#586](https://github.com/drishya-dev/drishya/pull/586) (Follow passage retention) · earlier numbers: [baseline](perf-3-baseline.md)

**Measured against the new targets on 13 December:** [ordinary live steps](perf-3-live-steps.md). **The targets changed on 10 December** ([decision](../decisions/log.md)). The verdict and recommendation below judge the old targets and are kept as history, as are all the numbers.

## Where the new targets stand

| Target from 10 December | What this report shows |
| --- | --- |
| Ordinary live step (about 14 KB to 1 MB, one turn) visible in about 1 s or less, p95, on 166 MB, 564 MB and 1.09 GB | **Not measured.** Every run here appended 16 MiB at once, and 1.09 GB was not run |
| Interaction p95 ≤ 200 ms while updates arrive, bursts included | **Not met during the burst:** 0.98–1.28 s at 166 MB and 0.29–0.59 s at 564 MB in the key-press probe, which understates. Not measured during ordinary steps |
| A rare multi-MB burst may take a few seconds | 3.6–9.0 s at 166 MB, 13.1–28.2 s at 564 MB. No number was set |
| Memory flat across repeated appends | **Not measured.** The RSS figures here are single-burst peaks |

## Verdict against the old targets (superseded)

| Target | 166 MB, combined | 564 MB, combined |
| --- | --- | --- |
| Interaction p95 < 100 ms | **Fail.** Key-press p95 0.98–1.28 s during the append | **Fail.** 0.29–0.59 s |
| Visible update < 1.5 s | **Fail.** 3.6–9.0 s, median 6.3 s (6 runs) | **Fail.** 13.1–28.2 s, median 18.5 s (6 runs) |
| Process RSS ≤ 512 MiB | **Pass.** 435–461 MiB | **Fail.** 597–623 MiB, 85–111 MiB over |

**Recommendation made on 10 December, before the new targets.** Merge #584. Record that journals of 160 MB and above are outside the supported range for these burst targets, and stop the open-ended optimisation there. Take one narrow fix separately: the full refold on a new working directory (below), which can also hit a single live step.

Why:

- At 166 MB the server side is no longer the main cost. With #584 the history is ready 1.0–1.2 s after the append starts, and the page then needs about 4–5 s more to bring the burst into view. Reaching 1.5 s means reworking how Follow mounts and traverses a large burst, with no visible change allowed. Two layout experiments recorded in #584 made it worse, and the combined tree shows no clear end-to-end change against main on these journals.
- At 564 MB memory also fails, and the first history page alone takes about 5–6 s.
- The benchmark appends 16 MiB at once. Ordinary live steps are a different case: [LIVE-7b](live-7-latency.md) measured p95 595 ms from append to paint on a 157 MB Claude Code journal. That was older code and another journal, and was not remeasured here.

## What was built and run

- Clean main `6895baf1`. Combined tree: that commit plus #584 head `6676b416` plus #586 head `522d9df2`. The only merge conflict was two independent bullets in `docs/PRODUCT_WORK_HISTORY.md`; both were kept.
- Each tree had its own `pnpm install --frozen-lockfile` and a rebuilt UI.
- `node scripts/bench-real-journals.ts --browser`, one fresh process and scratch store per run, scratch harness homes. The real Drishya home was not used.
- Windows build 26300, Node 24.14.0, Playwright Chromium (headless shell 1243) at 1440 × 900 with default motion, i9-14900HX (32 logical CPUs), 31.6 GiB RAM. Power, background load, thermals and OS cache were uncontrolled; CPU load sampled before each run was 0–40% in set B and up to 90% in the probe set; it was not sampled for set A.
- The same two real Codex journals as the 6 December runs, as disposable copies: 166,431,453 bytes (session `01a13f4c`, 8,638 observations) and 563,751,533 bytes (session `01a10c2c`, from its compressed archive, 30,634 observations). Both counts match the baseline.
- Every run: verified against a full import, rescan idempotent, 0 gaps, 0 concurrent captures.

## Runs by the baseline method

**Set A**, combined tree only, three consecutive runs per journal:

| Journal | Run | Visible update | API heartbeat p95 | Frame p95 | Sampled RSS | Tail ingestion |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 166 MB | 1 | 6.42 s | 1,323 ms | 317 ms | 446.8 MiB | 0.55 s |
| 166 MB | 2 | 6.15 s | 1,239 ms | 250 ms | 460.5 MiB | 0.60 s |
| 166 MB | 3 | 7.31 s | 1,808 ms | 133 ms | 446.6 MiB | 0.65 s |
| 564 MB | 1 | 27.79 s | 1,405 ms | 16.8 ms | 608.2 MiB | 0.68 s |
| 564 MB | 2 | 16.75 s | 2,759 ms | 16.8 ms | 622.6 MiB | 0.57 s |
| 564 MB | 3 | 20.20 s | 979 ms | 16.8 ms | 598.1 MiB | 0.53 s |

**Set B**, combined and clean main alternating run by run, so drift in machine load affects both:

| Journal | Pair | Visible update, main → combined | Heartbeat p95, main → combined | RSS, main → combined |
| --- | ---: | ---: | ---: | ---: |
| 166 MB | 1 | 5.09 → 4.00 s | 1,166 → 258 ms | 435 → 435 MiB |
| 166 MB | 2 | 4.47 → 3.63 s | 805 → 166 ms | 440 → 445 MiB |
| 166 MB | 3 | 4.64 → 9.04 s | 730 → 185 ms | 454 → 441 MiB |
| 564 MB | 1 | 12.07 → 13.47 s | 1,249 → 1,342 ms | 589 → 597 MiB |
| 564 MB | 2 | 26.93 → 28.21 s | 5,027 → 6,264 ms | 602 → 615 MiB |
| 564 MB | 3 | 26.28 → 13.13 s | 5,786 → 595 ms | 496 → 599 MiB |

End to end, the run-to-run spread is wider than any difference between the trees. At 564 MB both trees fall in two groups, about 13 s and about 27 s; the cause of the split was not determined. The 6 December runs were 4.5–6.8 s and 12.6–29.3 s.

The heartbeat and frame figures come from a window that ends after 20 API requests, whatever the append is doing. It is not aligned to the append, so they should not be compared across trees as a measure of the page.

## Supplementary probe: interaction latency and phases

The benchmark does not measure interaction latency. A scratch copy of it (not committed) also sent a no-op F13 key press about every 100 ms during the append, recorded the browser's Event Timing duration (input to next paint), and noted when the history was ready on the server. Presses without an entry were under the 16 ms threshold and counted as 16 ms. The probe changes scheduling, so its visible-update times are not mixed with the sets above. Three alternating pairs:

| Journal | Tree | History ready on server | Visible update | Key p95 | Presses sampled |
| --- | --- | --- | --- | --- | --- |
| 166 MB | main | 2.65–4.38 s | 7.11–11.15 s | 848–1,304 ms | 31–44 |
| 166 MB | combined | 1.00–1.24 s | 5.27–5.99 s | 984–1,280 ms | 14–19 |
| 564 MB | main | 15.68–17.84 s | 22.93–24.01 s | 88–504 ms | 149–167 |
| 564 MB | combined | 9.39–16.85 s | 14.16–20.57 s | 288–592 ms | 87–116 |

The figures understate the delay: presses are sent from the benchmark's own process and fewer go out while it or the page is busy, and the 166 MB samples are small. Key presses are not clicks. Both limits still leave every combined run far above 100 ms.

The history worker's own timing shows what #584 fixes: folding an ordinary appended turn took 36–152 ms on the combined tree, against 0.75–2.6 s on main.

## At 564 MB the third turn refolds everything

In all six probe runs, on both trees, the history worker appended the first part of the tail and then rebuilt the whole 30,634-observation fold: 7.6–13.6 s, plus 0.9–2.4 s to persist it. One diagnostic run on clean main, with temporary reason codes in `ProjectionFold.plan`, showed why: an `item.completed` observation (281st of 588 in that turn) named a working directory the fold had not seen. The fold then declines ([`fold.ts`](../../packages/projection/src/fold.ts)), by design, because roots decide the path namespace of earlier operations ([LIVE-7b](live-7b-fold-checkpoint.md), rule 5).

A possible fix is to refold only when the new root actually changes that namespace. It has not been tried here, and it needs the fold's parity tests. It matters outside this benchmark: any live append that first names a new directory on a large recording pays the same full refold.

## #586 on its own at 166 MB

A further scratch copy of the benchmark recorded animation frames only between the append and the visible update. Four alternating pairs at 166 MB, main + #584 against main + #584 + #586:

| Measure, median of 4 (range) | #584 only | #584 + #586 |
| --- | --- | --- |
| Visible update | 7.23 s (4.66–7.65) | 7.11 s (4.92–7.43) |
| Frame p95 during the append | 467 ms (333–550) | 492 ms (383–550) |
| DOM nodes after the update | 1,747 | 1,747 |

No difference is measurable on this journal, in either direction. Remount counts were not measured here. This also clears #586 of the higher heartbeat-window frame p95 the combined tree showed against main at 166 MB (set B: 150–183 ms against 67–83 ms).

## Limits

- Two journals, both Codex, on one Windows machine. The 348 MB reference was not run.
- The 16 MiB burst is the only append shape measured.
- RSS includes the in-process Playwright client and daemon workers, not Chromium's processes, as in the baseline.
- #586's remount counts were not remeasured, and its effect alone was measured at 166 MB only.
