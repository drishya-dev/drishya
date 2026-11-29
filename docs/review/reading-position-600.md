# Work and Conversation reading position at 600 px

Issue [#570](https://github.com/drishya-dev/drishya/issues/570) tracks the tall-run reading journey. [#555](https://github.com/drishya-dev/drishya/pull/555) already owns two changes relevant to it. The reading comparison below uses those changes separately from its reasoning-motion sampler. This is an investigation record. The 50% and ready 80% cases passed with the open #555 reading changes. Acceptance remains open for Prompt Rail cancellation and the fresh-worker 80% setup.

## Reproduction and expected location

The original browser journey opens a scratch import of 170 synthetic Claude Code turns with 30 reads each. It detaches Follow with a wheel event, moves to 25%, 50% or 80% of the current scroll range, and moves within a tall run. It then uses the real Work and Conversation controls for two round trips at 600 and 1440 px. The original assertion requires the same captured turn at the top in either mode, with visibility of that turn sufficient when Conversation is clamped at its end. Returning to Work must preserve the original offset to within 8 px. Separate original cases check prompt, message and run alignment with their existing 3 px or 6 px bounds. [Original spec](https://github.com/drishya-dev/drishya/blob/002423b7/tests/browser/conversation-switch.spec.ts) · [UI-41e](../PRODUCT_WORK_HISTORY.md#ui-41e)

| Run | 600 px at 50% | 600 px at 80% |
| --- | --- | --- |
| Frozen Windows batch at `6a358c24` | Failed the reading-place journey. The focused rerun and the contemporary clean-main control passed. | Failed in the batch and on the contemporary clean-main control. Passed in the focused batch rerun. |
| Later Windows batch at `94f439da` | Second switch to Conversation expected synthetic turn `5103` and showed `5166`. | Setup reached 97.178% of the scroll range and failed the existing less-than-95% assertion before changing modes. |
| Fresh Windows Edge control at fetched main `002423b7` | Reproduced the second Conversation turn mismatch, `5103` to `5166`. | Reproduced the 97.178% setup failure before changing modes. |
| Same main revision with the two existing #555 production changes applied | Passed both round trips with the original turn and offset assertions. | Passed the original setup and both round trips. |

The frozen-batch record does not specify the failed comparison for its two reading cases. The later Windows evidence includes the exact assertion and a geometry attachment. At 50%, the same run was at the top after the first Conversation switch and first return to Work. The second Conversation switch showed unloaded slots during reflow, then settled on the following turn. The 80% trace ended in the final tall run while still in Work. That attempt measures initial placement, so it cannot establish what the switch would do from a valid 80% position. [Frozen batch record](https://github.com/drishya-dev/drishya/blob/4d87d40d/docs/review/store-1-local-storage.md#final-batch-and-review-resumed-20-november) · [Later Windows batch record](https://github.com/drishya-dev/drishya/pull/565#separate-windows-batch-at-94f439da)

## Reading and navigation paths

Before React renders a new mode, History captures the first readable prompt, prose or run, together with its passage, kind and viewport-relative offset. It remembers the place in the mode the reader left so the return can restore the deep Work position after a long run becomes one line. When the destination is unloaded, the virtual layout places the viewport near its estimated passage. History requests a bounded window and recomputes the measured layout as the response and material arrive. On main the precise material anchor expires after two animation frames, after which normal correction preserves only the passage and its offset. A controlled material allocation after those frames is sufficient to move the aligned Work row out of tolerance. [History on main](https://github.com/drishya-dev/drishya/blob/002423b7/apps/ui/src/components/History.tsx#L555) · [Replay reading decision](../PRODUCT_WORK_HISTORY_REVIEW_NOTES.md#31-independent-replay-reading)

The anchor change in `cf772d6b` keeps correcting against the captured reading location through those later commits. It retains the inspected passage and material kind once a late layout commits. It preserves the original offset when that material has the same height or expands, and clamps the offset when a tall run folds to a shorter line. It clears this anchor on several deliberate navigation paths. `235ab8e1` protects newer user navigation against an in-flight session restore. The unrelated reasoning test sampler in `59274826` makes no production reading change. [Anchor change](https://github.com/drishya-dev/drishya/commit/cf772d6b) · [Navigation change](https://github.com/drishya-dev/drishya/commit/235ab8e1) · [Sampler change](https://github.com/drishya-dev/drishya/commit/59274826)

## Focused Windows verification

Built the UI in an isolated checkout from `002423b7` with its own `corepack pnpm install --frozen-lockfile --offline`. Both controls used Node 24.11.1, Playwright 1.63.0, headless Edge, one worker, zero retries, and no hosted filters. The browser command was `corepack pnpm exec playwright test tests/browser/conversation-switch.spec.ts --project=serial --workers=1 --retries=0`, with `DRISHYA_BROWSER_CHANNEL=msedge` and `CI` unset.

- Clean main ran all 13 original cases. Eleven passed, two failed and zero were skipped. Every 1440 px case passed.
- The comparison overlaid the production changes from `cf772d6b` and `235ab8e1` on the same main revision and rebuilt the UI. All 13 original cases passed in the same file order with zero skips or retries. When the clean-main 50% case failed, Playwright restarted the worker before the 80% case. The comparison had no restart, so the whole-file 80% pass does not certify a fresh worker. A separate candidate run of the original 80% case failed at exactly 97.178% during setup, before the first mode switch. The matched 50% comparison used both #555 production changes. The separate late-allocation probe establishes the anchor-lifetime failure mechanism without attributing the original 50% difference to one commit.

- Both project typechecks passed. The mode-anchor and open-refresh unit files passed all four tests with one Vitest worker. The two existing #555 browser regressions and the existing replay-clock independence journey passed with one Edge worker, zero skips and zero retries.

The existing hosted policy omits the 50% and 80% journeys at 600 px. The local runs exercised them directly. [Hosted policy](https://github.com/drishya-dev/drishya/blob/002423b7/playwright.config.ts#L7)

## The 80% setup starts on provisional history

The fresh-worker synthetic trace began with the recent-first projection. The Prompt Rail exposed 21 prompts and the scroll range was 30,437 px. The 80% write went to 24,349 px. When the full 170-prompt history arrived, the same passage was held at 96,109 px in a 102,033 px range. Aligning inside the last tall run then moved the viewport to 99,154 px, which is 97.178% of that range. All of these steps occurred before the test activated Conversation.

The controlled synthetic comparison kept the original placement, offsets and assertions and awaited the whole 170-prompt projection before the initial wheel and fractional write. Both clean-main production and the candidate reached 82,035 px in a 102,034 px range, approximately 80.4%, inside synthetic turn `10458`. Clean main then reached the end-of-page branch on its first switch to Conversation without the intended turn visible. The candidate passed both round trips with the original assertions. The Prompt Rail count served as a fixture-specific readiness signal. A lasting test change should observe full projection readiness directly.

## Controlled delayed layout and navigation

The synthetic probe used the same tall recording, real mode controls, and an animation-frame gate around selected history-page requests. At both widths, the second Conversation switch requested two pages. The probe held them while six unloaded slots at 600 px and five at 1440 px were in view, then released them. With the candidate, both switches showed the intended turn, both returns restored the exact Work passage within 8 px, and a later allocation inside that passage retained the original offset. On main, the corresponding late allocation moved the Work material 28 px. A real wheel event in the candidate took the reader to a newer offset, which a second late allocation could not overwrite. Adjacent Work and Conversation clicks with loaded intermediate material also retained the Work passage at both widths.

The candidate exposed a separate navigation failure. With Follow off, switch from Work to Conversation and click a different prompt in the actual Prompt Rail. At 600 px the old turn `6867` stayed at the top and requested turn `6174` did not enter the view. At 1440 px the same path held old turn `6930` instead of the requested `5544`. Main accepted the equivalent Prompt Rail navigation at both widths.

The rail handler assigns `readingPassageId` and a new reading anchor directly when the reader is already detached. That state change does not pass through the candidate's cancellation checks, which watch the selected operation, prompt step, focused observation and Follow. The stale material anchor remains eligible when the new layout commits. In an isolated one-line experiment, calling the existing cancellation function at the start of the rail handler made the same selected prompts visible at both widths and preserved their visibility after an additional allocation change. This experiment identifies where the #555 owner can add the cancellation and regression. [Prompt Rail activation on #555](https://github.com/drishya-dev/drishya/blob/59274826/apps/ui/src/components/History.tsx#L1037)

## Genuine scratch sessions

The same genuine session for each harness was imported read-only into a scratch Drishya store on both builds. At each width, three positions starting from 25%, 50% and 80% of the current range were moved inside a loaded operation row. Each position exercised two round trips. A passing position kept the same turn in both Conversation views, permitting the existing end-of-page visibility case, and returned to the same Work passage within 8 px both times. The checks used the rendered DOM, and private screenshots stayed in the ignored local evidence directory.

| Harness | Recording prefix | Source bytes | Observations | Width | Main positions passed | Candidate positions passed |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Claude Code | `rec_50c3031b` | 7,879,647 | 1,394 | 600 px | 1/3 | 3/3 |
| Claude Code | `rec_50c3031b` | 7,879,647 | 1,394 | 1440 px | 1/3 | 3/3 |
| Codex | `rec_4ebf4d5e` | 9,688,457 | 3,341 | 600 px | 2/3 | 3/3 |
| Codex | `rec_4ebf4d5e` | 9,688,457 | 3,341 | 1440 px | 1/3 | 3/3 |

All 24 candidate round trips retained the Conversation turn and exact Work passage within the bound. All positions were found on both builds. The scratch probe disabled presentation motion through the existing test URL to isolate allocation geometry. The original tall-run journeys exercised default motion.

## Remaining checks on #555

The matched 50% and ready 80% controls support the existing reading changes as the dependency for the product defect. This investigation records the reproduced Prompt Rail defect for that same owner and leaves the code and hosted policy in their existing branches. The full gate remains on hold.

- Add a deterministic Prompt Rail regression with Follow off and a prior mode anchor. Require the selected prompt to win during a subsequent resize or page arrival at 600 and 1440 px. Compare before and after clearing the anchor at activation.
- Hold the second Conversation page response and reverse modes before the intended material mounts. Record whether the intermediate viewport has usable material and require the original Work passage and offset after release. Loaded rapid switches passed here. This delayed reverse remains a separate case.
- In explicit sequence replay, detach Follow and establish a mode anchor. Seek to a different step while the old page is held, then release it. Require the seek destination to remain authoritative and confirm that active playback progresses independently of subsequent reading.
- Make the synthetic 80% setup wait for the full projection before measuring its scroll range. Recheck the journey in both a fresh worker and the existing file order with the same less-than-95% setup assertion, turn check and 8 px bound.
