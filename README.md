<p align="center"><img src="brand/icon-128.png" width="96" alt=""></p>

<h1 align="center">bopbop</h1>

<p align="center"><b>Give any AI agent your Chrome. Better than Claude in Chrome, at a third of the tokens.</b></p>

<p align="center">
  <a href="https://bopbop.dev">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="bench/README.md">Benchmark</a> ·
  <a href="lessons/lessons.md">Lessons</a> ·
  <a href="prototype/README.md">Docs</a>
</p>

<p align="center"><a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a> <a href="https://glama.ai/mcp/servers/alexsorokoletov/bopbop"><img src="https://glama.ai/mcp/servers/alexsorokoletov/bopbop/badges/score.svg" alt="bopbop MCP server on Glama"></a></p>

---

I read through my own agent sessions. Browser agents took 1,849 screenshots and read the page as text 7 times. Most of the tokens went into looking at pages, not into doing the work.

bopbop is an MCP server that gives any agent (Codex, Claude Code, or any other MCP client) your real Chrome, with your sign-ins: the kind of access Claude in Chrome gives Claude. In our benchmark it does that job better than Claude in Chrome: 72% fewer tokens, 3.5× faster, and it passed all 32 runs where Claude in Chrome passed 28.

The browser answers in text, in few calls. Open a page and you get the page. Do several things and you get back what happened.

```
> navigate /login-form/
  # Sign in
  textbox "Username" [e1]
  textbox "Password" [e2]
  checkbox "Keep me signed in" [e3]
  button "Sign in" [e4] disabled

> act  type e1 "bench_user" · type e2 "S3cure!pass#42" · click e4
  1. type e1 "bench_user" ✓
  2. type e2 "S3cure!pass#42" ✓
  3. click e4 ✓
  # Welcome back
  You are signed in as bench_user.
```

That is a login in two calls. The output above is real, from a test page in [`fixtures/`](fixtures/).

## The numbers

16 hard pages (iframes, shadow DOM, native dialogs, popups, uploads, and a prompt-injection trap). Claude Sonnet 5.5, 2 runs each. The server checks success, not the agent.

| | success | tokens / task | calls | time | cost |
|---|---|---|---|---|---|
| **bopbop** | **32/32** | **30.5k** | **3.2** | **11 s** | **$0.025** |
| Playwright MCP | 32/32 | 84.8k | 7.8 | 27 s | $0.039 |
| chrome-devtools-mcp | 32/32 | 100.7k | 6.7 | 21 s | $0.041 |
| claude-in-chrome | 28/32 | 109.9k | 8.9 | 39 s | $0.055 |

<details>
<summary><b>Real sites, real Chrome profile</b> (vs claude-in-chrome)</summary>

<br>

Medians of 3 runs. Each run is checked against ground truth (the HN API, the live product page, the cart), not against what the agent says it did.

| Task | bopbop | claude-in-chrome |
|---|---|---|
| Hacker News: top story + 3 top comments | 4 calls · 35k | 5 calls · 75k |
| Amazon: find a USB-C hub by price, rating, ports | 2 calls · 45k | 8 calls · 163k |
| Amazon: add it to the cart (checkout blocked) | 4 calls · 76k | 12 calls · 217k |

All runs passed (3/3) on both sides. The samples are small: treat differences under ~15% as noise. Method, raw runs and failures are in [`bench/`](bench/README.md).

</details>

## Quick start

```bash
cd prototype && bun install        # or npm install
claude mcp add -s user bopbop -- bun "$PWD/src/server.ts"
# Codex: codex mcp add bopbop -- bun "$PWD/src/server.ts"
```

Then load the Chrome extension ([2-minute guide](prototype/INSTALL.md)) and ask:

> *Use bopbop. Open example.com and tell me the heading.*

**Firefox (preview):** install the [bopbop add-on](https://addons.mozilla.org/firefox/addon/bopbop/) and start the server with `--browser firefox`. Add `--launch` for a separate Firefox with trusted input and `eval`, `console`, `network`, `emulate`, or `--connect <port>` for your own Firefox. Chrome and Firefox take the same flags and variables. See [Firefox mode](docs/firefox-mode.md).

**Android (preview):** connect your phone by USB, allow USB debugging, and start the server with `--browser android`. The agent uses Chrome on the phone, in its own tabs, with your sign-ins. No app and no extension. See [Android mode](docs/android-mode.md).

## Demos

The extension pairs with the server by itself: no token to paste. Most videos are 30–40 s.

| Video | What it shows |
|---|---|
| [Claude Code on macOS](docs/demos/bopbop-mac-claude.mp4) | Claude Code opens a blog post and summarizes it in the agent's own tab group. |
| [Codex on macOS](docs/demos/bopbop-mac-codex.mp4) | The same task in Codex. |
| [Terminal on macOS](docs/demos/bopbop-mac-terminal.mp4) | The raw MCP calls: label the tab group, navigate, snapshot, click, read. |
| [Share a tab](docs/demos/bopbop-share-tab.mp4) | The agent asks for your PBS tab and you click Share; right-click a page to share it or to stop sharing. |
| [Android phone](docs/demos/bopbop-android.mp4) ([vertical](docs/demos/bopbop-android-vertical.mp4)) | The agent taps, types and reads pages in Chrome on a real Android phone. The [raw screen recording](docs/demos/bopbop-android-raw.mp4) has no edits except its start and end. |
| [Windows 11 + Edge](docs/demos/bopbop-windows-edge.mp4) | Native pairing on Windows through the registry, then navigate and click. |

## Why it feels different

**It stays out of your way.** The agent works in its own tab group. It never takes your active tab and never steals focus. Up to 30 sessions share one Chrome, and each session sees only its own tabs. To give the agent one of your tabs (a site you are signed in to), right-click the page and choose **Share this tab with Agent:…**, or drag the tab into the agent's group. The agent can also ask for a tab: the bopbop icon shows a number, and a click on it shows who asks, for which site and why, with **Share** and **Not now** (pin the icon to see it). Right-click again (**Stop sharing**) or drag it out to take it back. The agent never sees your other tabs and never closes a tab you shared. If you reload the extension or restart Chrome, the next call reconnects.

**It does not lie about clicks.** If a click changes nothing, bopbop tries once more with the keyboard. If that also fails, it reports `⚠ no effect`, not ✓.

**It keeps your wallet closed.** `BBM_GUARD=shop-social` blocks Buy now, Place order, checkout and Post, at three levels. Hidden text never gets to the model, and lines that look like prompt injection are flagged.

<details>
<summary><b>All the details</b></summary>

<br>

**Fewer calls, fewer tokens**
- `navigate` returns the page. `act` runs a batch of steps and returns a diff.
- A compact snapshot (`role "name" [e5] states`) that sees into iframes and shadow DOM.
- In an open dialog or composer, snapshots cover only that dialog.
- `extract` gives tables and records as JSON. `read` gives the main content as Markdown.
- 14 tools, ~3.5k tokens of definitions (others use 5–7k).

**Your Chrome, shared politely**
- Extension mode drives your real profile. Agent tabs close when the session ends, except the tabs that you used.
- Fields in agent tabs opt out of password managers, so their pop-ups do not break the session.

**Safety**
- Cookie and credential header values are shortened. Downloads go into one folder, by name only.
- Local only: stdio and a paired local WebSocket. No cloud relay.

**Developer tools**
- `network`: timings, sizes, headers and cookies per request, filters, HAR export.
- `emulate`: device presets, dark mode, network and CPU throttling.
- `perf`: Web Vitals, long tasks, the heaviest resources, heap and DOM size.

</details>

<details>
<summary><b>What is in this repo</b></summary>

<br>

| Path | |
|---|---|
| [`prototype/`](prototype/) | The MCP server (Node or Bun), page agent, Chrome extension |
| [`bench/`](bench/) | Fixture benchmark and real-site benchmark |
| [`fixtures/`](fixtures/) | The 16 hard pages, with a server that checks success |
| [`lessons/`](lessons/lessons.md) | Each failure we found, why it happened, the fix, and its regression test |
| [`brand/`](brand/) | Icon and social cards |

</details>

## Contributing

Every pull request starts with a short plan file: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
