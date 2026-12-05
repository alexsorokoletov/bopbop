# Plan: idle detach on a Chrome that does not keep script worlds

Issue: none (main CI is red since PR #36)

## Problem
Idle detach (PR #36) releases the debugger of an idle tab and attaches again on the next command. It keeps refs because Chrome 156+ keeps each frame's named script world (`__bbm`, with the agent and its refs) for the next debugger session of the same extension.

Chromium 141 (Playwright 1.56.1, the CI browser) does not keep the world. After the re-attach, `Page.createIsolatedWorld` gives a new, empty world. The agent starts again from ref 1, and an old ref fails with "unknown ref e1", or it can point to a different element. 9 tests in `test/e2e/idle-detach.test.mjs` fail on CI.

Measured (same document, `loaderId` not changed, release for 4 s):

| Chromium | Context id after re-attach | Value set in the world before release |
| --- | --- | --- |
| 141 | new (4 -> 5) | lost |
| 156 | same (4) | kept |
| 159 | same (4) | kept |

Boundary: 142 to 156. Only 141, 156 and 159 can load extensions from the local cache, so the exact version is not known.

## Change
- `src/page/agent.js`: `seq()` gives the last ref number. `reset(n)` starts the ref numbers after `n`, and a ref at or below `n` that the world does not know fails with "ref e1: refs were reset when bopbop let go of the tab; take a new snapshot". A new ref never takes the number of an old one.
- `src/cdp/tab.ts`:
  - `suspend()` records, for each frame, the last ref number and the document's `performance.timeOrigin` (one call per frame, in the same 1 s budget as the kept bodies).
  - On resume, before the agent goes into a frame's world, one call reads `[!!globalThis.__bbm, performance.timeOrigin]`. When the agent is missing and the document is the same, the world came back empty: the agent goes in, `reset(n)` runs, and the tab reports it once (an event: "refs were reset ..."), and calls `onWorldsLost`.
  - A frame with a new document (navigated while released) is not a lost world: old refs fail as before.
- `src/controller.ts`: when a tab reports a lost world, idle detach turns off for the rest of the session (`idleDetachMs = 0`). The agent sees the event as a "while idle" notice on its next result.
- `.github/workflows/ci.yml`: the main test jobs use a Playwright version whose Chromium is 156+. One job runs `idle-detach.test.mjs` on Chromium 141 to guard the fallback.

## Not in scope
Saving and restoring refs across a fresh world. CDP (connect) mode. Finding the exact Chrome version boundary.

## Security and privacy
None. Two more `Runtime.evaluate` calls per frame in bopbop's own isolated world (read numbers only). No new CDP domains, permissions or hosts.

## Tool surface
None. One new error text and one notice text.

## Tests
- New (any Chrome): the agent world is removed just before the release, so the re-attach finds an empty world. An old ref fails with the clear text, the notice says so, idle detach is off (no release after the idle time), and a new snapshot gives refs above the old numbers that work.
- `idle-detach.test.mjs`: a probe at the start finds out if this Chrome keeps worlds. Tests that check that refs survive a release check the clear error instead when it does not. Each test turns idle detach on again.
- Run: whole suite on Chromium 159; `idle-detach.test.mjs` on 141 and 159; extension suite.

## Risks
- A false "lost world" turns idle detach off: only when the agent is missing in a document with the same `timeOrigin` and a recorded ref number above 0.
- The extra calls at release take time on a stuck page: they share the 1 s budget of the kept bodies.
