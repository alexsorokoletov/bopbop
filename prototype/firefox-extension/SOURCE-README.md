# bopbop for Firefox: source for reviewers

The add-on is plain JavaScript, HTML, CSS and PNG files. Nothing is minified, bundled or transpiled. The "build" only
copies files into one folder.

## Layout

```
prototype/
  firefox-extension/
    manifest.json        the add-on manifest
    src/                 background.js, options.*, synth.js, dialogs-main.js, popup-main.js, popup-iso.js
    icons/               icon-16/32/48/128.png
    scripts/build.mjs    the copy script
  src/page/
    agent.js             the page agent (shared with the Chrome extension, copied unchanged)
    overlay.js           the "agent working" overlay (shared with the Chrome extension, copied unchanged)
```

## Build (exact steps)

Requirements: Node.js 20 or later (tested with 26.13.0), the `zip` command. No npm install is needed.

```sh
cd prototype
node firefox-extension/scripts/build.mjs --zip
```

Output:

- `prototype/firefox-extension/dist/` — the unpacked add-on
- `prototype/firefox-extension/artifacts/bopbop-firefox-<version>.zip` — the package (same files as the submitted one)

Check: `diff -r <unzipped submitted package> prototype/firefox-extension/dist` shows no differences.
