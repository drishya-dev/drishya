# PERF-3 initial baseline

5 December 2026 · [Issue #582](https://github.com/drishya-dev/drishya/issues/582)

## Scope

Measure the existing large-session append workload after PERF-4's changes to opening and background folding. The original reference targets are interaction p95 below 100 ms, visible update below 1.5 s, and peak process RSS at or below 512 MiB. This first pass uses an invented journal on one Windows machine. The private reference matrix and a direct user-interaction latency measurement are pending. [PERF-3 history](../PRODUCT_WORK_HISTORY.md#perf-3) · [PERF-4 measurements](perf-4-cold-open.md)

## Make the benchmark count its own append

The browser benchmark imports a prefix into a fresh scratch store and times an append to a disposable copy. A large prefix can end before its first `turn.detail`. The server's legacy startup repair then treats the recording as a rescan candidate, even though the prefix was imported with the current adapter. That rescan and the benchmark can consume the same appended tail at different times. Browser routing alone leaves the server-side scan active.

The original probe first reported 657.5 MiB and later failed its observation count assertion. A diagnostic repeat found 7,884 stored observations while the timed importer had accounted for 7,151. The benchmark now runs the existing one-time Codex startup scan against its empty scratch store before importing the prefix. The product's startup scan remains in the normal server workflow. Every subsequent run accounted for exactly 7,884 observations with zero gaps and zero concurrent capture. The independent full import matched observation IDs and order, and rescan added no duplicates. [Benchmark](../../scripts/bench-real-journals.ts)

## Results

Product revision `e96f00e248c74a37366db8ee95288d9f09162e8e`, with the benchmark isolation above. Windows build 26300, Node 24.11.1, headless Edge 158.0.4370.61 at 1440 × 900 with default motion and resource settings. Intel i7-13650HX, 20 logical CPUs, 23.7 GiB RAM. Power, background load, thermals and OS cache were uncontrolled. The UI was rebuilt before the runs.

The [fixture generator](../../scripts/make-large-journal.ts) received 166 decimal MB and wrote 177,512,945 bytes. The append was 16,777,216 bytes, consumed in five turns. Each run used a fresh process and scratch store. Generate the input with `node scripts/make-large-journal.ts <new-local-file> 166`, then run `node scripts/bench-real-journals.ts --runs 3 --browser <local-file>` after `pnpm ui:build` with the intended browser and scratch harness homes. The final runs used the single-worker entry directly so a failing invented-input run could surface its error.

| Run | Import | First history page | Tail ingestion | Visible update | API heartbeat p95 | Sampled process RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 6.10 s | 3.35 s | 0.79 s | 6.99 s | 59.2 ms | 476.8 MiB |
| 2 | 5.89 s | 3.13 s | 0.78 s | 6.54 s | 63.8 ms | 445.2 MiB |
| 3 | 6.96 s | 3.22 s | 0.85 s | 7.55 s | 51.2 ms | 501.2 MiB |

Visible update runs from append start until the final reader revision and latest material are visible, followed by two animation frames. It misses the 1.5-second target in all three samples. The heartbeat probes `/v1/recordings` 20 times per sample and measures request round trips. RSS includes the in-process Playwright client and daemon workers up to probe drain. Chromium subprocess memory and daemon shutdown are outside that sample. The initial 657.5 MiB reading belongs to the original race-prone benchmark, so it stays outside this baseline.

One diagnostic run measured a 7.22-second visible update, with 0.75 seconds in tail ingestion and a 0.46 ms server-handler p95 after request dispatch. The browser recorded 15 long tasks, the longest at 834 ms. Its timing counters captured 1.22 seconds of script and 1.57 seconds of style recalculation in the observation window. These timings can overlap and server dispatch timing excludes pre-handler queueing. Use them to prioritize measuring history delivery, live-follow updates, and browser render work separately. [Diagnostic timing definitions](perf-2-diagnostics.md)

## Reference work still open

The original 166,431,453-, 347,867,796-, and 563,751,533-byte inputs had no size match in the local Codex session inventory. Run the reference matrix where the original journals are available, using isolated copies and publishing numeric evidence only. Capture direct browser interaction latency and divide visible-update timing into capture, history delivery and page work before selecting a product change. The supported range decision stays with the maintainers. [Performance decisions](../decisions/log.md)
