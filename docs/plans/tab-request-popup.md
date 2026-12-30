# Plan: tab requests the user can find

Issue: none

## Problem
An agent asks for a tab with `tabs action=request`. The user often cannot find the request:
- The notification uses `requireInteraction`. Chrome on macOS sends such notifications through a separate helper app ("Google Chrome Helper (Alerts)") with its own permission. If that permission is off, macOS shows nothing and Chrome reports no error.
- The agent gets no steps for the user and no name for itself, so it invents them ("click Accept").
- The right-click menu lists every connected agent by a short code. Default codes (`WOR5`) say nothing about the agent.
- The request is lost when the notification closes or the service worker restarts.

## Change
Extension (`prototype/extension`):
- A badge with the number of waiting requests on the toolbar icon. While a request waits, a click on the icon opens a popup (`popup.html`): agent, folder, site, reason, **Share** / **Not now**. With no request, the icon works as before.
- If no open tab matches, the popup says so. Share appears when a matching tab is open.
- A request stays for 10 minutes, or until the user answers, the agent asks again, or the agent disconnects. It is kept in `storage.session`, so a service worker restart does not lose it.
- The notification has no `requireInteraction`. A click on it opens the popup.
- Menu lines show the folder and the idle time, most recently used agent first.
- The "AI" badge of a shared tab gets a tooltip that names the agent, and a color different from the request badge.

Server (`prototype/src/controller.ts`):
- The result of a request gives the agent one sentence for the user: right-click first, then the icon.
- A request needs a label set by the agent (or `BBM_LABEL`). A default name is refused with the command to set one.
- `Bbm.setLabel` also sends the project folder name.

## Not in scope
An overlay in the page, a separate window, MCP elicitation, Firefox (it has no tab requests).

## Security and privacy
- No new permission, CDP method or network host.
- The folder name (last path part only) goes from the local server to the local extension over the paired link.
- The popup is an extension page: a web page cannot open, read or click it. The service worker takes answers only from `popup.html`.
- The relay refuses extension pages: an agent cannot open, attach to or command a `chrome-extension:` page. Without this, an agent could open `popup.html` in its own tab and click Share itself, or run script in `options.html` (this second hole was there before this change).
- The same guard reads URLs as Chrome does (relative ones too), and refuses a tab with an extension page in its history.
- A request belongs to one server process (a random id in the relay's `ready` message), so another server on the same slot does not get the tab.
- A tab shared while the server has no controller (a reconnect) goes through `BBM_ALLOW` like any other shared tab.
- A tab taken back while the debugger attaches is released.
- `popup.html` opened in a tab gets no requests: only the real popup does.
- Share checks again that the tab is on the origin the popup showed and still matches the request.
- The agent still gets the same reply whether or not a tab matches.

## Tool surface
No change to names, parameters or descriptions. Token change: none.

## Tests
`prototype/test/e2e/tab-request.test.mjs`: badge and popup, two agents at once, restart, expiry, moved tab, no matching tab, disconnect, menu text and order, old server. `tabs-ux.test.mjs`: reply text and the label rule.

## Risks
- `action.openPopup` needs Chrome 127 (our minimum is 125): on failure the click shows the matching tab, as before.
- An unpinned icon hides the badge: the agent's sentence names right-click first.
- macOS delivery of the notification cannot be tested headless: checked by hand.
