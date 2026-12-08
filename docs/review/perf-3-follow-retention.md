# PERF-3 Follow passage retention

8 December 2026 · [PERF-3 #582](https://github.com/drishya-dev/drishya/issues/582) · [History worker and earlier profiling in #584](https://github.com/drishya-dev/drishya/pull/584)

## Why passages remounted

The virtual history window initially estimates unknown passage heights. A trace on the existing synthetic journal showed the window shrinking in the forward direction twice while the scroll position and history revision stayed fixed. At step 7,287, three slots dropped to two at scrollTop 59,604 and the third later remounted. At step 7,824, seven slots dropped to two at scrollTop 72,081 and two later remounted. The affected removals had no material-to-placeholder transition. These changes followed passage height measurement as the estimates became real sizes.

During full live history Follow, remember the most recent committed viewport range for the current projection. When heights change, keep the already-mounted forward end while the leading edge advances. The range stays bounded by the prior and current viewport spans. Separately pinned passages do not extend it. A different projection, replay, partial history, explicit navigation or holding the reading position uses the ordinary window. The camera, page requests and arrival motion use their existing paths.

The regression grows a mounted passage through the real resize observer while Follow is active. On stock UI, the original tail element detached before the camera reached the bottom again. With retention, the element survives and Follow still reaches the bottom.

## Matched synthetic benchmark

Three consecutive pairs alternated stock/candidate, candidate/stock, and stock/candidate. Each used the same history-worker code from `6676b416`, a fresh scratch store and Edge profile, default motion at 1440 × 900, and a 16,777,216-byte append to the 177,512,945-byte synthetic Codex journal. Windows build 26300, Node 24.11.1, Edge 158.0.4370.61, i7-13650HX with 20 logical CPUs and 23.7 GiB RAM. Input delay used trusted F13 events scheduled through DevTools. DOM and input probes used a 22 s sample without CPU profiling. An interrupted second pair was archived and repeated under the same pinned builds and probe. Power, thermals and OS cache were uncontrolled.

| Pair | Append to final material visible, stock → candidate | Final data in store to visible, stock → candidate | Keyboard p95 until visible, stock → candidate | Remounts, stock → candidate |
| --- | ---: | ---: | ---: | ---: |
| 1 | 12.068 → 9.793 s | 5.013 → 4.813 s | 1,309 → 1,428 ms | 3 → 0 |
| 2 | 9.774 → 10.161 s | 4.914 → 4.809 s | 1,403 → 1,305 ms | 3 → 0 |
| 3 | 11.061 → 9.722 s | 5.151 → 4.892 s | 1,743 → 1,207 ms | 3 → 0 |
| Median | 11.061 → 9.793 s | 5.013 → 4.813 s | 1,403 → 1,305 ms | 3 → 0 |

Every run matched the independent full import, preserving the identity and order of 7,884 observations, zero gaps and idempotent rescan. All stock runs recorded 11 passage mounts and all candidate runs recorded eight. Candidate sampled RSS was 393.9, 396.7 and 376.6 MiB, against 470.7, 379.4 and 380.6 MiB on stock. Fixed-window keyboard p95 median was 950 → 901 ms. The rendering phase improved by 105–259 ms across the pairs. Differences before the final data reached the page had a larger effect on end-to-end variation.

The 1.5 s visibility and 100 ms interaction targets still apply. The maintainer's reference journals are needed to measure the combined worker and browser changes at those sizes. Local metadata found no matches among the available uncompressed sources or first frames of compressed archives. The known 347 MB reference was unavailable on the maintainer's reference host as well. [Reference measurements](perf-3-baseline.md#real-journal-follow-up-6-december-2026)

## Local acceptance

Both typechecks and five focused units passed. Windows Edge ran one worker with zero retries. The `b2-live` and `conversation-switch` selection passed 29 checks and timed out on one Prompt Rail click at 600 px before the navigation assertions. The same case passed in standalone runs on stock and candidate. `b4-history` and `live-batch-motion` passed all three, and the five pacing checks passed. The final branch based on `9d3894eb` passed the new retention regression and ordinary Follow, hold and resume again.

The final branch also followed one genuine append, held the same passage and offset through a second append, and resumed at the latest captured material in four fresh scratch homes. The source journals were read into disposable copies and the browser used recorded-only access. The first wide Codex probe timed out sending its wheel gesture at the center of the history surface. The final matrix placed wheel input over the outer scroller.

| Harness | Width | Scratch recording prefix | Source bytes | Initial and appended observation counts | Held offset drift |
| --- | ---: | --- | ---: | --- | ---: |
| Claude Code | 600 px | `rec_b9fdd3c8` | 646,279 | 26 + 33 + 25 | 0 px |
| Claude Code | 1440 px | `rec_f0b2897b` | 646,279 | 26 + 33 + 25 | 0 px |
| Codex | 600 px | `rec_a0c64a11` | 662,359 | 30 + 7 + 34 | 0 px |
| Codex | 1440 px | `rec_f03f810d` | 662,359 | 30 + 7 + 34 | 0 px |
