# PERF-3 history append investigation

5 December 2026 · [Issue #582](https://github.com/drishya-dev/drishya/issues/582) · [Benchmark PR #583](https://github.com/drishya-dev/drishya/pull/583)

## What held up the reader

The history worker has its own read-only SQLite connection. When it folds newly committed observations, its recording-level blob reference cache has not seen the writer's new entries. Each new blob could make the worker search stored observation bodies again for proof of ownership. An instrumented append reduced 544 observations in 9.01 seconds. That included 8.61 seconds for 148 ownership checks, 198 ms for blob reads, and 80 ms for blob writes. Other history requests queued behind the synchronous reduction. These figures describe one traced run under uncontrolled machine load.

The resident append now uses blob references from the same sealed rows it reads in its transaction. The store exposes those references only to that recording during the synchronous append callback and restores its previous state on return or error. The existing scoped lookup still handles any reference outside the batch. The regression test uses a separate read-only store connection and checks the fast path, lookup after the callback, and cross-recording isolation while the callback is active. [Store](../../packages/store/src/index.ts) · [History worker](../../apps/daemon/src/history-worker.ts)

## Browser layout experiment

A CPU trace attributed substantial work to whole-line preview measurements. Batching the layout reads reduced layout recalculations from 530 to 110 in one instrumented comparison, but the visible update lengthened from 7.63 to 7.97 seconds. Three plain samples with the batching experiment took 9.83–10.22 seconds. The experiment was discarded because it failed the end-to-end measurement. The store fix keeps the existing reading and motion behavior.

## Final synthetic samples

On the same Windows and Edge configuration as #583, fresh processes appended the same 16 MiB tail to the same 177,512,945-byte invented journal. The three baseline visible updates were 6.99, 6.54 and 7.55 seconds. These runs used the benchmark isolation in #583. Load and power conditions were uncontrolled.

| Run | Visible update | Sampled process RSS | API heartbeat p95 | Longest animation frame gap |
| --- | ---: | ---: | ---: | ---: |
| 1 | 4.24 s | 449.7 MiB | 337 ms | 896 ms |
| 2 | 4.33 s | 493.1 MiB | 700 ms | 549 ms |
| 3 | 10.64 s | 481.2 MiB | 2,504 ms | 2,201 ms |

Median visible update improved from 6.99 to 4.33 seconds. The slow third run remains in the record. Every run matched the independent full import's 7,884 observations and ordering, with zero gaps and zero concurrent captures. Rescans added no duplicates.

The heartbeat sample changed its overlap with browser work. In the instrumented baseline, heartbeat requests ended before the first new history reached the page. In the early fix trace, new history reached the page at 987 ms. Its slowest heartbeat started at 1,054 ms, with 1,096 ms of its delay after network response and 0.24 ms in the server handler. Browser stalls remain visible. Use direct user interactions and a phase-aligned measurement window to compare responsiveness across revisions.

The 1.5-second target remains unmet. The private reference journals and direct interaction latency remain unmeasured. The next investigation should split page commit, material readiness and live-follow navigation timing on the same burst before changing rendering or motion.
