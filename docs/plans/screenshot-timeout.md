# Plan: Explain screenshot timeouts

Issue: none

## Problem

On some desktops, the compositor stops drawing a hidden or minimized window, or a window on a locked screen. Request a screenshot in one of these states. The call can wait until its deadline. The error says to reload the page or open a new tab, but these steps do not show the window.

## Change

Change the Chromium screenshot deadline message in `prototype/src/server.ts`. Tell the caller to show the browser window or use `snapshot`, `extract`, or `read` to get text. If those calls also time out, tell the caller to reload the page or open a new tab. Do not change the deadline or the messages for Firefox and other tools.

## Not in scope

No compositor detection, changes to capture, or changes to the deadline.

## Security and privacy

None. No new access or permissions. No changes to guards.

## Tool surface

None. The tool names, parameters, descriptions, and definition token count stay the same.

## Tests

Make a screenshot call that receives no reply. Check its error at the deadline. Keep the test for the generic error on a navigation timeout.

## Risks

A screenshot can time out because of other causes. The message says that the compositor possibly does not draw the window. If the page is stuck because of a different cause, the text tools also time out. The last sentence of the message gives the next step for this case.
