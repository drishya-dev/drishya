# Roadmap

What is planned for Drishya, in plain words. This is a direction, not a promise: dates are not committed, and the order can change as people use the release. Current work is tracked in [GitHub Issues](https://github.com/drishya-dev/drishya/issues); earlier work and the reasons behind it are in the [Product Work History](docs/PRODUCT_WORK_HISTORY.md).

## Published release

[Drishya 0.2.0](https://github.com/drishya-dev/drishya/releases/tag/v0.2.0) is the latest release. Run `npx drishya serve` with Node.js 24 or newer. It observes Claude Code, Codex and Antigravity sessions live and in replay, with an opt-in prompt controller for Claude Code and Codex, and `/drishya` opens the session you are in beside your agent. Read the [0.2.0 release notes](docs/release-notes-0.2.0.md) for what it does in each app and what was checked; the [first release notes](docs/release-notes-0.1.0.md) record the original platform checks.

- **Platform acceptance.** Releases are hand-tested on Windows 11 and, for 0.1.0, Ubuntu under WSL2. Physical Mac, lower-resource machines and broader hands-on coverage remain open. See [MAC-1](docs/review/mac-1-acceptance.md) and [REL-2](docs/review/rel-2-physical-acceptance.md).
- **Security follow-up.** The [SEC-4b report](docs/review/sec-4-pentest.md) records what the installed-build testing and scans covered and which second-device, second-account and cross-platform checks remain. The embed pane's second-account and port check is still manual.

## Planned for 0.2.x

- **Stop in Settings.** A Stop button beside the running Drishya, finishing #598 (the CLI shipped in 0.2.0).
- **Task-log cap.** A 256 KiB limit on Antigravity task-log reads.
- **Windows port message.** A clear message when Windows still reports the port in use after a forced stop.

## Under review and in progress

- **Antigravity metadata (AG-6).** The feasibility proposal is on main. Further enrichment depends on native validation on a pinned build. [Proposal](docs/review/ag-6-metadata-proposal.md)
- **Antigravity prompting.** Declined for now: Antigravity has no supported way for another program to send it a prompt. Revisited if it ships one. [Decision](docs/decisions/log.md)
- **Follow Code.** A proposal for a bounded reader is on main; nothing is built. [Proposal](docs/review/follow-code-proposal.md)
- **Files explorer follow-ups.** Reading ignored, binary and large files, and image previews from disk.
- **Additional acceptance.** Signed-in native controller journeys, desktop computer use, long-session motion and the physical platform checks remain separate acceptance work. Live-step timing was measured on one Windows machine up to a 1.09 GB journal. [Performance record](docs/review/perf-3-live-steps.md)

## Harnesses being explored

Claude Code, Codex and Antigravity are supported. These are being looked at, with no date and no promise:

- **T3 Code.** A potential desktop host for Drishya. Feasibility depends on exact native session mapping and a private guest handoff.
- **Hermes Agent.** A potential source of coding sessions. Feasibility starts with selected-session import and requires genuine export, visibility and size evidence before any live integration. [Reviewed proposal for both integrations](docs/review/hermes-t3-integration-proposal.md)
- **Cursor.** Considered earlier from sessions on one machine, not started.

If you build or maintain a harness and want Drishya to read it, [open a harness integration issue](.github/ISSUE_TEMPLATE/harness-integration.yml). How an adapter is built is described in [`docs/CODEBASE.md`](docs/CODEBASE.md#adapters--how-to-add-a-harness).

## Ideas, not planned

Parked ideas are listed in the Product Work History under the `IDEA` entries: comparing two sessions, a symbol timeline, mission control across several repositories, Mermaid diagrams in agent prose, and model-written explanations (only ever labelled as generated, never as the agent's own words).

Issues the maintainers have prepared for contributors are listed in [`docs/review/repo-1-seed-issues.md`](docs/review/repo-1-seed-issues.md) until they exist on GitHub.
