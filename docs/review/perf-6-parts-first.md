# PERF-6: newest part first, for middle-sized sessions too

22 December 2026. Very large sessions already open at their newest work and load the rest a part at a time ([the paged reader](08-b4-history-reader.md), [PERF-4](perf-4-cold-open.md)). Everything under 10,000 observations and 32 MiB was still read whole: on opening, and again after every live step. This pass lowers that limit and removes what stood in the way of a quiet opening.

Measured on Windows 11 with Chromium at 1440 x 900, on a computer that was busy with other work, old and new builds back to back. Times move with that load; request counts and sizes do not. Sessions are named by size only.

## What changed

- **One limit, asked in one place.** `readInParts` in `packages/scene/src/history.ts`: over 2,000 observations or 8 MiB of source. The page and the daemon each had their own copy of the old numbers. Smaller sessions stay whole: they are quick either way, and replay then needs no requests.
- **The first drawing is the newest work.** A followed session drew its oldest passages, asked for their part, and threw both away when the view moved to the end. This helps sessions of every size.
- **The reader's place holds while long replies load.** A reply over 4,096 characters arrives short and grows when its whole text comes. If that landed in the frame of a scroll the page had not been told of yet, the shifted view was remembered as the reader's place: 4,183 px off in a real Codex session. The scroll and the growth are now told apart. Replies near the reader are also read ahead: six at most, one at a time, once scrolling pauses, never in a hidden tab or in low-resource mode.
- **Checklist revisions are counted by the daemon.** The page numbered them, and marked what changed, from the loaded part alone, so revision 14 read as revision 9. Very large sessions have always had this.
- **A failed part comes back by itself.** A busy daemon is asked again (reading history is a POST, so it was never retried), and a part that failed while the daemon was away is asked for when the change stream reconnects. There is no retry loop: a failure stops there until then.
- **A quick step back in replay keeps the page.** The page was hidden the moment an earlier part was needed, although its message waits 400 ms. Now both wait. Hiding also took the keyboard focus from the timeline.
- **Identical folder requests share one answer** while it is on its way: eight parts of the page each asked, on opening and after every live step.
- **A running Antigravity task log** over 16 KB is stored at about 16 KB a second. Each look stores the whole captured text again, so a chatty server filled the store. A short log still updates at once and the end of a task is read at once.
- **The Git graph keeps room for its branch facts** while they load, so the graph below no longer moves. The shift had failed the browser checks on main.

## Results

| | Before | After |
|---|---|---|
| 24 MB Claude Code session, first work on screen, cold / warm | 4.4 / 4.0 s | 2.2 / 1.3 s |
| The same, downloaded for one view | 4.8 MB | 0.5 MB |
| The same, page memory | 25 MB | 14.5 MB |
| The same, one live step read from the daemon | 670 to 800 ms | 26 to 58 ms |
| 16 MB Claude Code session, first work on screen | 3.9 s | 0.9 s |
| 21 MB Codex session, first work on screen, cold / warm | 1.5 / 1.3 s | 1.4 / 1.2 s |

Two sessions followed at once, with steps arriving in turn, stay at 22 to 177 ms a step: the reader's single place in memory does not make them rebuild each other.

Replay jumps in a 24 MB session now ask the daemon: 136 to 734 ms, against 55 to 1,285 ms whole. Small jumps are slower than before, the first is quicker.

## One visible difference

A shell command over 4,096 characters is shortened in its card, with "Expand to read all of it" below. Very large sessions already did this; sessions over the new limit now do too. Nothing is lost: Expand reads the whole command.

## Checked

- **Place and state:** `tests/browser/parts-first.spec.ts`. The oldest work is never drawn or asked for on opening; earlier parts and live steps leave the reader at the same pixel, with a draft kept; coming back opens the saved place; a refused part keeps the page and recovers.
- **Pixels:** the released page and this one, each with its own store, eight places each on two real sessions. Every card has the same size and the same neighbours. The whole column can sit up to 2 px higher or lower, because the height of passages nobody has reached is estimated and the oldest are no longer measured on opening.
- **Words:** the text of every passage on screen, released page against this one, through 24 and 30 screens of the same two sessions (483,000 characters). The Codex session is identical; the Claude Code session differs in one shortened command.

- **Units:** 2,192 pass. **Package:** `package:verify` passes.
- **Full browser suite** (three workers and the serial pass, Chromium): 1,141 pass, 1 failed. `manual-scroll:9` counted the needless opening request as paging; it now counts only the parts that arrive while scrolling, scrolls further so that two do, and passes three times out of three.
- **Real sessions:** `check:real` for `plan-material` (Claude Code; no Codex session here has a checklist), `wide-passages` (both) and `antigravity-live`.

## Measured and left alone

- **The map asks twice on opening** (`/graph`, about 1 KB each). Sharing that answer could return one from before a folder was approved.
- **A hidden tab still reads live steps**, now a tenth of the size. The tab title and notifications depend on them.
- **One layout pass order** (see [PERF-5](perf-5-use-and-rest.md)) is still the largest part of the first drawing.
