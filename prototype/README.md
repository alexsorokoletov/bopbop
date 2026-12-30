# bopbop

Give your AI agent (Claude Code, Codex, OpenCode, any MCP client) your real Chrome, with your sign-ins. The agent works in its own tab group; your tabs stay yours. It reads pages as small text snapshots, not screenshots: in our benchmark, 72% fewer tokens and 3.5× faster than Claude in Chrome. Everything runs on your computer, no cloud.

## Install

1. Install the Chrome extension: [bopbop relay](https://chromewebstore.google.com/detail/emlckjhnbjogdooccahhbkhciflhobpp).
2. Add the server to your agent:

   ```bash
   claude mcp add -s user bopbop -- npx -y bopbop@latest    # Claude Code
   codex mcp add bopbop -- npx -y bopbop@latest             # Codex
   ```

   Other MCP clients: add this to the client's MCP config:

   ```json
   { "mcpServers": { "bopbop": { "command": "npx", "args": ["-y", "bopbop@latest"] } } }
   ```

3. Optional: teach your agent how to use it well (batch steps, read data without screenshots):

   ```bash
   npx skills add alexsorokoletov/bopbop
   ```

4. Restart the agent and ask: *"Use bopbop. Open example.com and tell me the heading."* A tab opens in an **Agent** tab group in your Chrome. The extension pairs with the server by itself; there is nothing to paste.

Needs Node.js 24+ and Chrome (or Edge, Brave, Chromium) 125+.

### Firefox (preview)

1. Install the add-on: [bopbop on addons.mozilla.org](https://addons.mozilla.org/firefox/addon/bopbop/) (Firefox 140+).
2. Add the server with `--browser firefox`. A different name keeps the Chrome server too:

   ```bash
   claude mcp add -s user bopbop-firefox -- npx -y bopbop@latest --browser firefox
   ```

   JSON config: `"args": ["-y", "bopbop@latest", "--browser", "firefox"]`.

Firefox gives add-ons no trusted input, so some sites ignore the agent's clicks. Add `--launch` for a separate Firefox with trusted input and 4 more tools, or `--connect <port>` for your own Firefox started with `--remote-debugging-port`. [Firefox mode](https://github.com/alexsorokoletov/bopbop/blob/main/docs/firefox-mode.md) explains the modes.

### Android (preview)

1. Install `adb` (macOS: `brew install --cask android-platform-tools`), turn on USB debugging on the phone, connect it by USB and tap **Allow**.
2. Add the server with `--browser android`:

   ```bash
   claude mcp add -s user bopbop-android -- npx -y bopbop@latest --browser android
   ```

The agent uses Chrome on the phone, only in tabs that it opens. See [Android mode](../docs/android-mode.md).

## Tools

| Tool | Use |
|---|---|
| `navigate` | Open a URL (or back, forward, reload). Returns the snapshot; `snapshot: interactive\|none` for less. |
| `act` | Batched steps; returns step results, events (navigation, dialogs, new tabs, errors) and what changed. Refs or locators: `text=Save`, `css=.bar button`, `e12 >> text=Save`; alternatives `css=textarea, text=Ask` (first match wins); an ambiguous `text=` gives a warning. |
| `snapshot` | Page structure with refs. `search`, `ref`, `viewport`, `mode=interactive`, `scope=page` (default: the open dialog). |
| `read` | Page text. `format=markdown`: the main content as Markdown. |
| `extract` | Tables as rows keyed by column, label/value tables and `<dl>` as fields, as JSON. `selector` + `fields`: one row per card or result, e.g. `{title: ".title", url: "a@href", price: "re:\\$([\\d,.]+)"}`. |
| `fetch` | An HTTP request from the tab, with its cookies: JSON, HTML as text, or rows with `selector` + `fields`. Reads many pages of a site without opening them. Same origin as the page; other sites only if they allow CORS. |
| `wait` | Until text appears or goes, a ref is visible, or the URL matches. |
| `screenshot` | JPEG of the viewport, a ref/locator, a `clip` rect (+`padding`) or the full page; `marks` draws refs. 1280 px wide at most, `scale: full` for 1:1. Returns the captured area in CSS px. |
| `eval` | JavaScript for values that the other tools do not show. Awaits a returned Promise (`timeout`). One line if the page changed; `snapshot: diff\|full` shows the change. Output is cut at `maxChars` (default 20000). |
| `console` | Console messages and page errors; identical messages show once with `×N`. |
| `network` | Requests with time and size; `id`: phases, headers, bodies; `cookies`; `har` export. |
| `emulate` | Device presets, viewport, dark mode, reduced motion, network and CPU throttling, `reset`; `window=true` resizes the agent window. |
| `perf` | Web Vitals with ratings, long tasks, slowest and largest resources, heap and DOM size. |
| `tabs` | List, open, select (one line), close (`all=true`: every agent tab but the current one), duplicate (keeps sessionStorage). Extension mode: `label` names the tab group `Agent:<1-5 letters, digits or emoji>` (default: project initials + slot, e.g. `Agent:CT2`). `request match=<site> reason=<why>` asks the user to share one of their tabs (a badge and popup on the bopbop icon, and a notification); it needs a `label` first, so the user knows who asks. The user can also right-click a page → *Share this tab with Agent:…* or drag the tab into the group; the agent then gets "the user shared tab t5 …". |

`act` steps: `click`, `type` (+`submit`), `press`, `hover`, `select` (native or custom combobox, verified), `check`/`uncheck`, `upload`, `drag` (+`position`), `click_xy`, `scroll` (+`until`), `wait`, `wait_for`, `dialog`, `navigate`. Any ref field also accepts `text=Label`.

## Settings

Set them when you add the server, for example `claude mcp add -s user bopbop -e BBM_GUARD=shop-social -- npx -y bopbop@latest`, or under `"env"` in a JSON config. The browser and the mode also have flags: `npx bopbop --help`.

| Setting | Effect |
|---|---|
| `BBM_GUARD=shop-social` | Blocks Buy now, Place order, checkout pages and Post buttons (step checks, in-page guard, browser-level blocking). Under the guard, JavaScript clicks through `eval` and `fetch` requests other than GET are blocked too. |
| `BBM_ALLOW=http://127.0.0.1:*,*.example.com` | Origin allowlist. Fails closed. Enforced in the browser (documents, frames, redirects, popups). |
| `BBM_UPLOAD_ROOTS=/path/a,/path/b` | Upload files only from these folders (default `~/Downloads`, `$TMPDIR/bbm-uploads`). Hidden files are refused. |
| `BBM_OUTPUT_DIR=/path` | Where HAR files go (default `~/Downloads/bbm`). The agent gives only a file name. |
| `BBM_SHOW_COOKIES=1` | Show cookie and credential header values in full (default: shortened). |
| `BBM_WINDOW=agent` | Extension mode: agent tabs in their own unfocused window. |
| `BBM_KEEP_TABS=1` | Extension mode: keep the agent's tabs open when the session ends. |
| `BBM_FRONT=1` | Extension mode: bring agent tabs to the front (old behavior). |
| `BBM_OVERLAY=off` | No "agent working" overlay (the green bopbop pointer, status pill, edge glow and "Claude + bopbop is working" label). `cursor` = pointer and pill only. Default on. The agent can turn it off for a session with `emulate overlay=false` (for clean screen recordings); `reset=true` turns it on again. |
| `BBM_IDLE_DETACH_MS=10000` | Extension mode: after this many ms with no command, release the debugger, so Chrome's "started debugging this browser" bar goes away. The next command attaches again; refs stay valid. `0` = keep it attached (old behavior). |
| `BBM_TRACE=1` | Timing traces on stderr. |
| `BBM_BROWSER=firefox` (`--browser firefox`) | Use Firefox. Default `chrome`. |
| `BBM_BROWSER=android` (`--browser android`) | Use Chrome on an Android phone, over `adb`. `BBM_ANDROID_SERIAL` picks one of several phones, `BBM_ADB` sets the path of `adb`. |
| `BBM_MODE=connect` (`--connect <address>`) | Use a browser that you started with remote debugging, not the extension. Chrome: `BBM_CDP_URL=http://127.0.0.1:9222`. Firefox: `BBM_FIREFOX_BIDI=<port>`. |

## If it does not work

Run `npx bopbop doctor` first (Firefox: `npx bopbop doctor --browser firefox`): it checks that the extension is installed once and on, and that it pairs.

| Symptom | Fix |
|---|---|
| `extension did not connect/pair` | Check that the bopbop extension is installed and on, then restart the agent. If it still does not pair, paste the token from `~/.config/bopbop/relay-token` on the extension's options page. |
| `all 30 bopbop slots are taken` | 30 agent sessions already use this Chrome, or old ones did not exit. Close the sessions you do not use. |
| `blocked: ... is not in the allowlist (BBM_ALLOW)` | `BBM_ALLOW` is set and does not include that site. Add it. |
| The agent says the tools are missing | Run `claude mcp list` (or `codex mcp list`): `bopbop` must be connected. |

Something else: [open an issue](https://github.com/alexsorokoletov/bopbop/issues).

## Privacy

Everything stays on your computer: the extension talks only to the server on `127.0.0.1`, with no analytics. [Privacy policy](https://github.com/alexsorokoletov/bopbop/blob/main/PRIVACY.md).

Developing bopbop itself (run from a clone, tests, building the extension): [DEVELOPMENT.md](https://github.com/alexsorokoletov/bopbop/blob/main/DEVELOPMENT.md).
