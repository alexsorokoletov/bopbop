# Plan: Mask short credential values

Issue: none

## Problem
Keep `BBM_SHOW_COOKIES` unset. Open a page that sends a six-character `X-API-Key` or sets a short session cookie. Examine the request with `network` or export a HAR file. Redaction is on, but the output shows the full values. The cookie list also shows short values in full.

## Change
In `prototype/src/network.ts`, show only the ellipsis and length for values from one to six characters. Keep the current prefix and length for longer values. Keep empty values empty. Keep `BBM_SHOW_COOKIES=1` as the setting that shows full values.

## Not in scope
Masking URLs or request bodies, or changing which headers the tool masks.

## Security and privacy
No new access or permissions. Like the current long-value mask, the short-value mask shows the length. It shows none of the value's characters.

## Tool surface
No tool definition changes. Token change: 0 against the 3,500-token budget.

## Tests
Use the network unit tests to check short cookie and header values in the request view and HAR. Check the default and `BBM_SHOW_COOKIES=1`. Check that a longer value keeps its current mask and that an empty value stays empty.

## Risks
Redaction also masks short values that are not secrets, such as `yes` in a consent cookie. The output shows only their length. To give an agent the full value, set `BBM_SHOW_COOKIES=1` on the server. This setting also shows other credential values in full.

The two browser backends use the same formatter. Check the output with redaction on and off against the same inputs.
