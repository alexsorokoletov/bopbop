# Plan: Prevent a second frame click

Issue: none

## Problem
On desktop Chrome, a page can stop `pointerdown` and `mousedown` before the observer receives them. This does not stop the click. The mouse retry can then run the click again. The keyboard fallback can also send Enter to a button in a `<form>`.

Commit `9c5cd817` added the retry because Chrome can send the first `mousePressed` event to an outer frame. This can occur immediately after load, before Chrome has the hit-test data for a frame in a different process.

## Change
In `prototype/src/cdp/tab.ts`, send one desktop frame click. If the observer reports a miss (`false`), `prototype/src/controller.ts` reports `click sent but not confirmed`. It tells the agent to get a new snapshot to check the state. It does not send Enter.

If Chrome sends the event to the outer frame, bopbop gives the same warning. A miss does not show if the page did the operation. No answer (`null`) is not a miss: a link or button can replace the frame document and its observer. In that case bopbop gives no warning.

## Not in scope
Android taps, top-level desktop clicks, and the keyboard fallback when the observer receives `pointerdown` or `mousedown`.

## Security and privacy
None.

## Tool surface
No change to tool definitions. The `act` result includes a warning for an unconfirmed frame click.

## Tests
The desktop CDP test in `prototype/test/e2e/no-effect.test.mjs` uses a button in an iframe `<form>`. The page stops the `pointerdown` and `mousedown` events and counts clicks and Enter key events. Before the repair it counts two mouse clicks and one Enter. The test checks for one mouse click, no Enter, and a warning that tells the agent to get a new snapshot.

The same browser suite checks that a link which replaces its frame document gives no warning. The unit tests in `prototype/test/unit/frame-click.test.mjs` check the `false` and `null` results and keep the Android tap checks.

## Risks
Bopbop also stops automatic retries when Chrome sends the event to the incorrect frame. A snapshot shows the page state. It does not show if the page did an operation without changing its state.
