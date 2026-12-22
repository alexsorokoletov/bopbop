# Plan: Reject screenshots in minimized browser windows

Issue: none

## Problem

In Chrome extension mode on KWin Wayland, open an agent tab on a page with a button. Get a snapshot to find the ref for the button. Minimize the browser window. Request a screenshot of the viewport and one of the button by ref. Chrome does not answer these requests. Each call ends at the 120-second tool deadline with a generic error.

## Change

In `prototype/extension/src/sw.ts`, read the window state for the tab before forwarding `Page.captureScreenshot`. If the state is `minimized`, send an error. Tell the agent to ask the user to restore the window. Do not send the capture command, restore or focus the window, or activate the tab.

## Not in scope

Changes to the `connect` or `launch` modes, Firefox, tool deadlines, or other browser commands.

## Security and privacy

None. Read the state of the tab's window with the Chrome API. No new permissions, CDP methods, network access, storage, or guard changes.

## Tool surface

No change to tool names, parameters, or descriptions. Tool-definition delta: 0 tokens of the 3,500-token budget.

## Tests

- CI: run the built extension with a mock window state. Check that the `minimized` state gives an error immediately, with instructions. Check that it sends no capture command. Check that a background tab gives an image in the `normal`, `maximized`, and `fullscreen` states.
- Browser on KWin Wayland: measure viewport and element screenshots before and after the change. Check the image content for a background tab in a visible window and for a window on a different virtual desktop. Check that the window stays minimized and that the tab stays in the background.

## Risks

The window can change state between the check and capture. The check does not prevent that race. A background tab or a window on a different virtual desktop must not count as minimized. Test each case.

On KDE Plasma with Wayland, the compositor can minimize the window, for example from the taskbar or with a keyboard shortcut. It does not tell Chromium. `chrome.windows.get()` then gives `normal`, so the check does not refuse the screenshot. The capture waits until the deadline as before.
