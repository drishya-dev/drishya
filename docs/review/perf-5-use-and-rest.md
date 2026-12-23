# PERF-5: what Drishya costs in use and at rest

22 December 2026. A review of the whole product for work it repeats without need: in the daemon, in the page while somebody reads, and in both while nobody does. The rule for every change was that nothing visible may change: not a pixel, not a motion, not what is recorded.

Measured with [`scripts/bench-usage.ts`](../../scripts/bench-usage.ts) on Windows 11 with Edge, on a computer that was busy with other work, so the old and new builds ran back to back. Times move with that load; the counts of layouts and style passes do not. Sessions are named by size only.

## Results

24 MB Claude Code session, 3,495 rows:

| | Before | After |
|---|---|---|
| Scrolling, frame time p50 / p95 | 8.3 / 70.9 ms | 4.2 / 37.5 ms |
| Scrolling, longest frame | 400 ms | 250 ms |
| Scrolling, tasks over 50 ms | 69 | 28 |
| Scrolling, layouts / style passes | 965 / 2,242 | 773 / 1,651 |
| Opening the session | 5.9 s | 4.7 s |
| Opening, layouts / style passes | 74 / 163 | 32 / 76 |
| Session open, nobody touching it: page | 239 ms of CPU a second | 96 ms |
| Session open, nobody touching it: daemon | 117 ms of CPU a second | 81 ms |
| Session open, nobody touching it: requests | 135 a minute | 60 a minute |
| One look for changed files | 112 ms of CPU | 33 ms |
| One look at 378 unchanged Claude Code journals | 1.4 to 1.6 s of CPU | 0.4 s |
| Reading a session's folders | 84 ms | 29 ms |

21 MB Codex session, 580 rows, two runs of each build:

| | Before | After |
|---|---|---|
| Opening the session | 1.9 and 2.2 s | 1.2 and 1.8 s |
| Opening, layouts / style passes | 57 / 84 | 28 / 51 |
| Scrolling, tasks over 50 ms | 6 | 3 |
| Session open, nobody touching it: page | 160 ms of CPU a second | 67 ms |
| Session open, nobody touching it: requests | 142 a minute | 60 a minute |

## What was repeated, and what changed

**Capture**

- `SourceWatch` listed every session folder on every poll. A folder's modification time says whether its list changed, so an unchanged folder keeps its last list. A folder changed in the last 3 seconds is always read again, because two changes can share one timestamp.
- Discovery read the start and end of every journal each time Home looked, every 10 seconds. A journal with the same size and time gives its earlier answer. Claude Code's sub-agent files are still listed each time.
- `recordedFileRoots` parsed each stored body four times, and an opening session asks for it four times at once. Now it parses once, and simultaneous requests share the reading.
- The event-loop monitor sampled every 10 ms. At 20 ms it still sees every stall the log records.

**Page**

- Each card and each clamped text measured itself and then wrote, so the browser laid the page out again for the next one. Now all the reading in a commit comes first and all the writing after it ([`measure-batch.ts`](../../apps/ui/src/lib/measure-batch.ts)).
- The map turns 15 times a second but asked for every frame, up to 120. It now sleeps between turns. Its speed is unchanged: 0.0349 against 0.0351 radians a second.
- The map's angle was saved to the daemon every 750 ms for as long as a session was open. It is now remembered with the next real change, or on leaving.
- Three `:has()` rules ended in a bare `div` or `button`. Chrome keeps one list of everything any `:has()` rule can change, so each passage that mounted restyled the whole window: 14 times in a 60-notch scroll, now 2. **Give the target of a `:has()` rule a class.** `div:where(.x)` does not help; the tag still counts.

## Checked

- **Pixels:** the old and new pages side by side on the same store, reduced motion, seven scroll positions each at 600 and 1440 px, on the Claude Code and the Codex session: 28 pairs, 0 pixels different, and every card and clamp in the same place. The open workspace menu, with usage and with history expanded: 0 pixels different at 1440 px, the same size and place at 600 px.
- **Units:** 1,231 related tests pass, with new ones for a folder that changes within its clock tick, a journal that grows after it was read, a sub-agent file that appears later, and simultaneous folder requests.
- **Full browser suite** (three workers and the serial pass, Edge): 1,131 pass, 3 fail: `investigation-finishing:98`, `line-colour-extent:48` at 600 px and `b2-live:197`. All three fail on unchanged main in the same Edge, and all pass three times out of three on this branch in Playwright's Chromium, which CI uses. The first two are differences in what Edge reports or fits; the third, a reader menu that sometimes closes by itself in Edge, needs its own look.
- **Real sessions:** `check:real` for `wide-passages` (both harnesses) and `long-diff-lines` (Claude Code; no Codex session here has the case).
- **Package:** `package:verify` passes.

## Measured and left alone

- **The first layout of a session, about 1 s.** The header, the toolbar and the map's controls each set a value on `.viewer` that the next one's place depends on, so the window is laid out several times. Only a different layout order fixes it, which can move things.
- **Antigravity discovery** costs about 3.5 s of CPU on the daemon's main thread the first time, then 0.4 s a look (83 sessions). It belongs in the discovery worker that Claude Code and Codex already use.
- **First opening writes captured files on the main thread**, about 0.3 s for the 24 MB session.
- **Two large sessions open at once** can cancel each other's background reading of the full history.
- **An idle session still asks for its workspace and controller** about every 2 seconds each.
- **Home loads 1.2 MB of script and uses a tenth of it**, but is ready in about 0.2 s from the same computer, so splitting it gains little.
- **`::selection` rules** match every element, about 15% of the selector matching.

## Unused code: candidates only

Nothing was deleted. In order of safety:

1. Fourteen exports nothing uses, such as `setExperience`, `useSkin`, `switchUIVersion` and `RequestContextLine`.
2. Twenty exports only tests use, such as `WaitNotice`, `resolveUIVersion`, `clearQuestionReceipts` and `linkKind`.
3. About 46 style classes that no component names. Classes that CodeMirror adds itself are among them and must stay.
4. The Studio and Legacy presentations. `ui-version.ts` always answers `modern`, so their branches and 95 `data-experience=studio` rules cannot be reached. This is the large part, and the risky one: Modern still builds on `data-experience=classic` rules and shares components with them. Remove one component at a time, with a pixel comparison each.
