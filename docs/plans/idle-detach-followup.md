# Plan: idle detach follow-up (slow OOPIF re-attach, kept bodies cap)

Issue: none (review findings on the idle detach change, `docs/plans/idle-detach.md`)

## Problem
1. After a re-attach, `#afterAttach` waits at most 1 s for cross-origin (OOPIF) frames to take back their saved ref prefixes. A frame gets its prefix only when its session setup registers it. When the setup takes longer (for example a slow `Runtime.enable`), the resume returns first, and the next `act` with a ref in that frame fails with "frame of ref f1e1 is gone".
2. `KEEP_BODIES` (30) limits the bodies read in one release. Bodies from earlier releases stay until their network entries leave the 300-entry ring. After many idle cycles a tab can keep about 300 bodies (up to about 75 MiB).

## Change
- `src/cdp/tab.ts`, `Target.attachedToTarget`: an OOPIF frame with a saved prefix (its target id is its frame id) is registered with that prefix when its session attaches, before its setup. Its refs resolve at once; a call then waits for the frame's script world (`#ctx`, existing 10 s wait). No new fixed wait on resume.
- `src/cdp/tab.ts`, `#keepBodies`: after each body is kept, `#trimBodies` removes the oldest kept bodies so that at most `KEEP_BODIES` stay across all releases.

## Not in scope
Other idle detach behaviour. The size limit per body.

## Security and privacy
None. Less memory holds response bodies.

## Tool surface
None.

## Tests
`test/e2e/idle-detach.test.mjs`:
- "a ref in an out-of-process frame works at once after a re-attach whose frame setup takes over a second": the frame's `Runtime.enable` answers after 1.8 s, the act runs at once. Failed before ("frame of ref f1e1 is gone").
- "kept response bodies stay at most 30 across many release cycles": 50 bodies from earlier releases plus a new one. Failed before (53 kept).

## Risks
A frame registered on attach whose setup then fails stays known without a script world: a ref in it waits up to 10 s, then fails. Before, it failed at once as "gone". Checked: full suite and extension suite pass.
