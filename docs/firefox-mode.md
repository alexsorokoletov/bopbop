# Firefox mode

Start the server with `--browser firefox` (or set `BBM_BROWSER=firefox`) to use Firefox instead of Chrome. The bopbop add-on for Firefox (`bopbop@bopbop.dev`, Firefox 140 or later, [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/bopbop/)) connects to the server.

Add the server to your agent as in the [install steps](../prototype/README.md#install), with the command `npx -y bopbop@latest --browser firefox`. A different server name (for example `bopbop-firefox`) lets you keep the Chrome server too. The agent then sees two sets of tools, one for each browser.

Chrome and Firefox use the same settings. Each flag sets the variable next to it. There are three modes. They are different in what Firefox lets bopbop do.

| Mode                | Flags                                | Variables                                  | Input                         | Tools                                                             |
| ------------------- | ------------------------------------ | ------------------------------------------ | ----------------------------- | ----------------------------------------------------------------- |
| Extension (default) | `--browser firefox`                  | `BBM_BROWSER=firefox`                      | Synthetic (`isTrusted=false`) | 8: tabs, navigate, snapshot, act, wait, read, extract, screenshot |
| Launch              | `--browser firefox --launch`         | `BBM_MODE=launch`                          | Trusted (WebDriver BiDi)      | 12: the 8 tools, plus eval, console, network, emulate             |
| Connect             | `--browser firefox --connect <port>` | `BBM_MODE=connect BBM_FIREFOX_BIDI=<port>` | Trusted (WebDriver BiDi)      | 12, as launch mode                                                |

With Chrome, connect mode takes the DevTools URL (`--connect http://127.0.0.1:9222`, `BBM_CDP_URL`). A wrong value, or a setting for the other browser (for example `BBM_CDP_URL` with Firefox), stops the server with a message that tells you what to change. `npx bopbop --help` shows all flags.

Check the add-on and the pairing with `npx bopbop doctor --browser firefox`.

`fetch` and `perf` are not available in Firefox.

## Extension mode

The add-on does all the work. Firefox does not let an add-on send trusted input or run agent code in a page. Some sites ignore synthetic clicks and keys.

## Launch mode

bopbop starts its own Firefox with a new, temporary profile and installs the add-on in it. The agent uses this separate Firefox. Your own Firefox and your profile do not change.

- The BiDi port is a random port on 127.0.0.1.
- When bopbop stops, it stops this Firefox and deletes the profile.
- Firefox has a window. Add `--headless` (`BBM_HEADLESS=1`) for a Firefox without a window.

## Connect mode

bopbop connects to your own Firefox. The agent works in your profile, with your logins.

1. Install the bopbop add-on and pair it with the server (native messaging, or paste the token on the options page).
2. Start Firefox with the BiDi port:

   ```sh
   /Applications/Firefox.app/Contents/MacOS/firefox --remote-debugging-port 9222
   ```

   Use the `firefox` command on Linux and `firefox.exe` on Windows.

3. Start the server with `--browser firefox --connect 9222` (or `BBM_BROWSER=firefox BBM_MODE=connect BBM_FIREFOX_BIDI=9222`).

When the connection is ready, the server log shows `Firefox BiDi attached on port 9222`.

If bopbop cannot use the port, it stays in extension mode (8 tools). The first tool result tells you why:

- **No Firefox on the port.** Firefox is not running, or Firefox started without `--remote-debugging-port`.
- **The port already has a WebDriver session.** Firefox allows only one WebDriver session. Another tool (geckodriver, Playwright, Puppeteer or a second bopbop) can hold it. Stop that tool, or restart Firefox.

### Older settings

The first Firefox settings still work: `BBM_FIREFOX_LAUNCH=1` is launch mode, `BBM_FIREFOX_BIDI=<port>` without `BBM_MODE` is connect mode, and `BBM_FF_XPI` is `BBM_FIREFOX_XPI`. If you set both `BBM_FIREFOX_LAUNCH=1` and `BBM_FIREFOX_BIDI`, launch mode ignores the port. If an older setting and `BBM_MODE` do not agree, the server stops.

### Remote-control bar

While Firefox has the BiDi port open, Firefox shows that it is under remote control: the address bar has stripes and a robot icon. This is normal for the flag. It stays until you restart Firefox without the flag.

### Security: the open port

**WARNING:** The BiDi port has no authentication. While Firefox runs with `--remote-debugging-port`, any program on your computer can connect to the port and control your Firefox, with your logins. Only use the flag when you use bopbop. Restart Firefox without the flag when you are done. Firefox listens only on 127.0.0.1, so other computers cannot connect.

bopbop only sends commands to the tabs that its agent opened, but Firefox sends network and console events for all tabs on the BiDi connection. bopbop keeps only the events of the agent's tabs, on your computer.

### Differences from launched mode

Launched mode sets some Firefox preferences in its own profile. bopbop does not change the preferences of your profile, so connect mode works differently in four areas:

- **File upload.** Without `dom.file.createInChild`, Firefox refuses `input.setFiles`. bopbop then uses the synthetic upload of extension mode. The file arrives, but the page gets a synthetic `change` event. The `act` result says `used synthetic upload`.
- **Dialogs.** With the default `dom.successive_dialog_time_limit`, Firefox sends no BiDi event for a dialog that comes quickly after another dialog. That dialog would stay open and block the tab. Thus, in connect mode, the add-on's dialog shim answers `alert`, `confirm` and `prompt` by the agent's dialog policy, as in extension mode. In the page, these functions are not native.
- **Geolocation.** `emulate` sets the position, but it does not change the site permissions stored in your profile. When the page asks for the location, Firefox shows its normal prompt. Allow it, or deny it. Launched mode grants the permission in its temporary profile.
- **Page timers.** Agent tabs are background tabs. Firefox runs the timers of a background tab at most one time each second. Thus a page script (or an agent `eval`) that waits for `setTimeout` is slow. Launched mode sets `dom.min_background_timeout_value` = `4`, `dom.min_background_timeout_value_without_budget_throttling` = `4` and `dom.timeout.enable_budget_timer_throttling` = `false`. These preferences also apply to your own background tabs.

To get the launched-mode behavior in your profile, set both preferences in `about:config`: `dom.file.createInChild` = `true`, `dom.successive_dialog_time_limit` = `0`. bopbop continues to use the dialog shim in connect mode.

### When bopbop stops

bopbop ends its WebDriver session and closes the connection. Your Firefox continues to run. If bopbop is killed and cannot end the session, Firefox keeps the session open: other WebDriver tools, and the next bopbop, cannot connect until you restart Firefox.

If Firefox restarts while bopbop runs, the add-on pairs again and bopbop connects to the port again. If the port is not available, bopbop continues in extension mode and tells you.
