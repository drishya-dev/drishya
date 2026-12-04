# Remembered checkout access in Settings

1 December 2026 · issue [#577](https://github.com/drishya-dev/drishya/issues/577) · base `20f8324a`.

## Scope and behaviour

Settings → Privacy lists remembered current-file reading grants from the existing authenticated checkout-grants API. Complete canonical paths wrap instead of being truncated, so two checkouts named `project` remain distinguishable. Each revoke action uses the server-issued grant ID; repository names and displayed paths never substitute for that identity. The action's accessible name includes its root.

Loading, empty, pending, list-error and revoke-error states are explicit. Pending operations disable conflicting actions. A failed revoke retains its row and permits retry. A successful revoke removes the row, reloads the authoritative list and returns keyboard focus to Refresh after React commits its enabled state. Refresh can show a later legitimate re-approval of the same checkout ID. Replay bundles make no grant requests.

The existing DELETE client now sends `{}` with the JSON content type required by the daemon's current request policy. No endpoint, authentication policy, grant persistence, schema or native configuration changed.

## Access refresh and asynchronous ownership

Successful revocation notifies the active source even if Settings was closed or its category changed while DELETE was pending. Component state and focus still require the same mounted generation/source. A browser regression holds an old approved status response, unmounts Settings, completes revocation and verifies access is invalidated before that old poll is released.

Workspace and alternate-checkout status, approval and graph work are invalidated using the provider's access epoch. Older callbacks cannot restore a pre-revocation graph or approval. The active status is fetched again from the server. Current text readers hide retained bytes and version notices while access is unknown or revoked; captured evidence remains available. Existing draft storage is untouched.

Revocation prevents subsequent current-file reads; it is not secure erasure or a claim to recall bytes already delivered to a client. Already-open image surfaces were not separately exercised. This is the Settings management portion of CONNECT-4b, not the full first-open setup flow.

## Verification

- Both project typechecks and a fresh production UI build pass.
- Existing grant, checkout-selection, API and source-version units: **40 passed**, four files, two workers.
- New Settings browser suite: **nine passed**, one Edge worker, no skips or retries. Covers 600/1440 keyboard revoke and actual restart; same-basename roots; retained other grant; denied revoked current-file reads; unchanged native fixture bytes and both observation counts; pending/failure/retry/empty/re-approval; offline mode; active access refresh; and delayed revoke after unmount with a held old status.
- Existing remembered-consent, Modern Settings navigation and Settings typography/browser checks: **nine passed**, one Edge worker, no skips or retries. The Settings categories are unchanged.
- The missing Settings heading was reproduced on the baseline before implementation. The first fixture run compared Windows short paths with canonical grant roots; the fixture now uses the canonical scratch parent. The first implementation run passed six cases and failed the two keyboard-focus checks. Commit-synchronized focus corrected that race. The delayed-unmount regression failed against the preceding build before the success notification was moved outside component-lifetime checks. Original results remain local; none was replaced by a retry.
- Independent source review found no remaining blocker after the unmount and focus corrections. This is not a full-gate result; the user's broad-gate hold remains active. No package run was needed for this UI/client-only change.

## Genuine scratch acceptance

Original journals were imported read-only into a disposable Drishya home, with two distinct real workspace roots. Only that scratch home received grants. At each width, keyboard revocation denied the selected current-file read, preserved the other's read and both observation counts, survived an actual app restart, and left original journal hashes unchanged.

| Harness | Recording prefix | Source bytes | Observations | Widths |
| --- | --- | ---: | ---: | --- |
| Claude Code | `rec_b4eb42b6` | 108,711 | 11 | 600, 1440 |
| Codex | `rec_f5453360` | 1,255,610 | 378 | 600, 1440 |

All four combinations passed. Private screenshots, hashes, source paths and the local verifier remain ignored under `.local/checkout-access/`; no genuine journal content is committed or printed. This acceptance uses existing genuine recordings and actual grant APIs, not new native model turns.
