# Plan: Chrome on an Android phone, over adb

Issue: none

## Problem
bopbop works only with desktop browsers. An agent cannot test a site in a real phone browser. `--connect` with an `adb forward` port reaches Chrome on the phone, but it is not safe or reliable there:
- It adopts every tab the user has open and starts in the first one, so `navigate` replaces a page of the user.
- Mouse events lose clicks. After typing, the press closes the on-screen keyboard, the page moves, and the release lands elsewhere.
- `upload` gives Chrome a file path that does not exist on the phone.

## Change
- `--browser android` (`BBM_BROWSER=android`): `src/android/browser.ts` starts Chrome on the phone, forwards a free local port to its DevTools socket, and connects by plain CDP.
- Own tabs only (`own` in `src/cdp/browser.ts`): the session sees the tabs it opened and the tabs those opened, also after a dropped connection. Its tabs close with the session.
- Taps: a click is a touch gesture. bopbop waits until the page reports the click, because a phone delivers it late. It taps a second time only when no touch reached the page, and never for a target in an iframe.
- Keyboard: when it covers the target, bopbop takes the focus off the field, measures the target again and then taps. For `click_xy` it asks for a new screenshot.
- `upload` sends the file contents, as in extension mode.
- `npx bopbop doctor --browser android` checks `adb`, the phone and Chrome.
- Settings of the desktop browsers (`BBM_MODE`, `BBM_CDP_URL`, ...) stop the server with Android, as they do between Chrome and Firefox.

## Not in scope
iPhone, wireless adb setup, sharing an open tab of the user, tab group labels.

## Security and privacy
- The DevTools socket exposes all tabs of the phone's Chrome to this computer. The own-tabs filter is the guard; `attach`, `close` and `activate` refuse any other tab.
- USB debugging gives this computer full access to the phone. The user must allow it on the phone. The docs say so.
- The forwarded port is open on this computer's loopback address during the session, without a password, as with any `--remote-debugging-port`. It is removed at the end, also when bopbop or the doctor is stopped while it connects, or while Chrome does not answer.
- `BBM_ALLOW`, `BBM_GUARD` and the upload roots work as in connect mode.
- New program that bopbop starts: `adb` (`BBM_ADB` sets its path). No new dependency and no new network host.

## Tool surface
None. No tool, parameter or description changes.

## Tests
- `test/e2e/own-tabs.test.mjs`: on desktop Chromium, the session never lists, attaches to or closes a tab of the user, and never reports the user's downloads.
- `test/unit/android.test.mjs`: the port forward is always removed. `test/unit/frame-click.test.mjs`: a tap is not repeated when another document may have it.
- `test/unit/deadline.test.mjs`: a tap that passes the deadline still lifts the finger.
- `BBM_TEST_MODE=android` runs `test/e2e/fixtures.test.mjs` on a connected phone: 19 of 19 on a Galaxy S20 FE (Android 13, Chrome 159). CI has no phone, so this run is manual.

## Risks
- Desktop clicks share code with taps. The desktop fixture suite and the unit tests pass.
- Tested on one phone, over USB, from macOS.
