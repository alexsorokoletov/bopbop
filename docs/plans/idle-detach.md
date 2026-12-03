# Plan: idle detach (release the debugger between commands)

Issue: none

## Problem
In extension mode, Chrome shows "bopbop relay started debugging this browser" while the extension has the debugger on any tab. bopbop keeps the debugger on for the whole session, so the banner stays up while the agent thinks and after the task ends. In a scripted 92 s task, the banner showed for 93.2 s.

## Change
- `BBM_IDLE_DETACH_MS` (default 10000, `0` = off, extension mode only). After this time with no CDP command and no tool call running, the controller releases the debugger of each tab (`Target.detachFromTarget` through the relay). The next command on the tab attaches again first (`Tab.resume`). Refs, console history and recent response bodies stay valid.
- Files: `src/cdp/tab.ts` (suspend / resume), `src/controller.ts` (idle timer), `src/cdp/connection.ts` (activity hook, abandoned commands), `src/call.ts` (calls running, background work), `extension/src/sw.ts` (detach in the relay), `src/overlay.ts` (heartbeat is background work; a release ends the overlay as idle).
- Tabs that keep the debugger: emulation, a dialog policy, `BBM_ALLOW` / `BBM_GUARD` (Fetch interception).
- While released, the page's requests are not recorded; the network result says so. A native dialog that opened while released is left to the user; the next command says so.

## Not in scope
CDP (connect) mode. The 5 s Chrome keeps the banner after the last detach.

## Security and privacy
No new access. The relay accepts `Target.detachFromTarget` for tabs it already attached. Guards (`BBM_ALLOW`, `BBM_GUARD`) turn idle detach off for the session, so interception is never interrupted.

## Tool surface
None.

## Tests
`test/e2e/idle-detach.test.mjs` (extension mode, 33 cases): release after the idle time, re-attach with refs (also OOPIF frames), console once, network gap note, dialogs, calls past their deadline, a failed or expired re-attach releases the debugger, overlay heartbeat does not keep the debugger.

## Risks
A command during a release waits for the resume. Checked: concurrent calls right after a release, slow frame setup, a relay without detach (idle detach turns off).
