# Drishya 0.2.1 release notes

**A patch for 0.2.0: lighter, steadier on large sessions, and Stop in Settings.** Update with `npm install -g drishya@latest`, or run `npx drishya@latest serve`. Your saved sessions stay as they are.

## What is new

- **Middle-sized sessions load a part at a time.** Sessions over 8 MB or 2,000 recorded events open at the newest work, or where you left, and load earlier parts when you reach them. On a 24 MB session the work appears in 1.3 s instead of 4 s.
- **Lighter in use and at rest.** An open session that nobody touches uses less than half the page CPU, scrolling has fewer slow frames, and Home no longer reads every unchanged journal again.
- **Stop Drishya in Settings → About.** It asks first, ends this Drishya the way `drishya stop` does, and says how to start it again. Panes opened by an agent do not get it.
- **A worker that runs out of memory** on a very large session no longer takes the whole of Drishya down with it.
- **Long Antigravity task logs keep showing new output.** A log over 256 KiB shows its newest part instead of stopping at the first 256 KiB.
- **A taken port is explained.** `drishya serve` and `drishya stop` name the port, what holds it and what to do next.

The [changelog](../CHANGELOG.md#021---2026-12-24) lists every fix. Measurements: [use and rest](review/perf-5-use-and-rest.md), [parts first](review/perf-6-parts-first.md).

## Known limits

- A wrapped row of cards can start slightly off the row above it ([#633](https://github.com/drishya-dev/drishya/issues/633)).
- The CLI package requires Node.js 24 or newer and supports window widths of 600 px and above. The host table and other limits in the [0.2.0 release notes](release-notes-0.2.0.md) still apply.
