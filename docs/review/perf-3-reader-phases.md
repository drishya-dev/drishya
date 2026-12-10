# PERF-3 live reader phases

8 December 2026 · [Issue #582](https://github.com/drishya-dev/drishya/issues/582) · [Draft #584](https://github.com/drishya-dev/drishya/pull/584)

The scoped blob-reference change in #584 reduced repeated ownership checks in the history worker. On the 177,512,945-byte invented journal, its three earlier plain visible-update samples took 4.24, 4.33 and 10.64 seconds. The reference target is 1.5 seconds. This follow-up timed browser stages with that worker change applied and investigated the remaining delay. [Baseline and real-journal results](perf-3-baseline.md)

## Where the reader waits

One instrumented baseline run used revision `02f7cc1f`, which merges main `9d3894eb` into the draft. It used the same 16,777,216-byte append and default reader options at 1440 × 900. Windows build 26300, Node 24.11.1, headless Edge 158.0.4370.61, i7-13650HX with 20 logical CPUs and 23.7 GiB RAM. Each run used a rebuilt production UI, a fresh scratch store and a fresh browser profile. Power, thermals, background load and OS cache were uncontrolled.

| Milestone | Time after append began |
| --- | ---: |
| Tail ingestion completed | 2.14 s |
| Final committed observation notice reached the browser | 2.24 s |
| Final history response reached the browser client | 7.42 s |
| Final history data entered the page store | 7.61 s |
| Final step count appeared in the DOM | 7.65 s |
| First DOM mount of the final material passage | 10.07 s |
| Final material passage intersected the History viewport | 13.56 s |
| Visible-update probe ended after two frames | 13.60 s |

The first refresh populated an intermediate revision at 2.40 s. The second refresh began at 2.50 s and could start its history request only after the recordings response had reached page code at 7.17 s. The append window contained 25 browser tasks longer than 50 ms, with the longest at 1.83 s. During the same window, 94 trusted F13 events sampled keyboard dispatch delay at p95 1.34 s. This measure runs from the supplied Chrome DevTools Protocol event timestamp to a capture listener and includes delivery through the browser. The older API heartbeat measured p95 827 ms in this run. [Reload sequence](../../apps/ui/src/state.ts) · [Benchmark timing definitions](perf-2-diagnostics.md)

Source-mapped browser samples attributed about 5.35 s to `Range.getClientRects()` during initial `LineClamp` layout effects, with another 0.95 s in `CardBody` measurements. Those samples include synchronous browser work triggered by the reads. Style recalculation took about 6.13 s by browser counters, which can overlap those samples. Follow advances the reader through a virtualized set of passages. The final passage mounted again at 12.75 s before it entered the viewport. [Whole-line measurement](../../apps/ui/src/lib/line-clamp.tsx) · [Card body](../../apps/ui/src/components/CardBody.tsx) · [History and Follow](../../apps/ui/src/components/History.tsx)

## Two experiments

Each variant ran once with the same append, source-map and CPU capture, browser timing counters, DOM observation and keyboard probes. All three runs ingested 7,884 observations with zero gaps. The independent complete import verified observation identity and order, and the repeat scan was idempotent.

| Variant | Visible update | Style calculation | Style recalculations | Layout count | Keyboard dispatch p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scoped-blob baseline | 13.60 s | 6.13 s | 683 | 549 | 1.34 s |
| Non-inheriting clamp properties | 14.71 s | 6.20 s | 681 | 549 | 1.49 s |
| Initial clamp reads grouped within the synchronous layout commit | 15.45 s | 6.23 s | 280 | 161 | 1.50 s |

Scoping clamp dimensions to their consumers produced little change in style work. Grouping the initial reads moved time into card-body measurements, resize callbacks and connector geometry. It reduced style and layout pass counts while leaving total style time roughly flat. Both experiments were withdrawn after visible-update and keyboard times worsened in the matched traces.

The profiles explain which stages consumed time on the invented burst. Tracing changes scheduling, and one instrumented run per variant provides no release measurement or replacement for the earlier plain timings. The exact 166, 347 and 564 MB reference inputs were unavailable locally. The maintainer baseline covers the 166 and 564 MB journals without the draft change. [Reference runs](perf-3-baseline.md#real-journal-follow-up-6-december-2026)

## CI control

The previous draft’s Ubuntu serial run failed the reading-position case three times at 10.46875 px of drift against its 8 px allowance. The Windows check was cancelled at 35 minutes. The same reading case passed in hosted main CI and in a focused Ubuntu 24.04 WSL Chromium run on each of main and the published draft backend with the same UI. Each local control used one worker with zero retries and the original allowance. The focused controls did not reproduce the drift under those conditions. [Previous draft job](https://github.com/drishya-dev/drishya/actions/runs/47520414284/job/145675370842) · [Main CI](https://github.com/drishya-dev/drishya/actions/runs/47873159421)

## Next measurement

Count mounted, reused and remounted material passages per committed revision during the Follow traversal. Compare browser tasks and input delay at that revision with the same append while deliberately holding the reading position. That isolates the work caused by traversing changing virtual windows from the expense of committing the revision itself. Keep final material visibility as the end-to-end gate in the Follow run.
