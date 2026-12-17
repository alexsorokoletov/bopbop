# Plan: Explain screenshot timeouts

Issue: none

## Problem

On some desktops, the compositor stops drawing a hidden or minimized window, or a window on a locked screen. A screenshot can then wait until the call deadline. The current error suggests reloading the page or opening another tab. Neither action makes the window visible.

## Change

Change the Chromium screenshot deadline message in `prototype/src/server.ts`. Tell the caller to show the browser window or use `snapshot`, `extract`, or `read` if it only needs text. Keep the existing deadline and the messages for Firefox and other tools.

## Not in scope

No compositor detection, changes to capture, or changes to the deadline.

## Security and privacy

None. The change needs no new access or permissions and changes no guards.

## Tool surface

None. The tool names, parameters, descriptions, and definition token count stay the same.

## Tests

Make a screenshot call that receives no reply. Check its error at the existing deadline. Keep the test for the generic error on a navigation timeout.

## Risks

A screenshot can time out for other reasons. The message presents a window that is not drawn as a possible cause, not a diagnosis.
