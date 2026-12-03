---
name: surface-watch
description: Weekly check of what Chrome DevTools Protocol, Chrome DevTools MCP and Claude in Chrome offer that bopbop does not use. Refreshes surface/*.json snapshots, appends new gaps to surface/TRACKER.md, commits on a surface-watch/<date> branch only if something changed. Use for "surface watch", "/surface-watch", "what's new in CDP / chrome-devtools-mcp / claude in chrome", or when the weekly loop fires.
---

# Surface watch

1. Start from an up-to-date `main` in a clean tree. Run `date +%F` and keep the date as `<date>`.
2. If `prototype/node_modules` is missing, run `cd prototype && npm ci`.
3. Run each script from the repo root. Keep the output.
   - `node tools/surface-watch/bopbop.mjs` (bopbop's own 14 tools, the baseline)
   - `node tools/surface-watch/cdp.mjs`
   - `node tools/surface-watch/cdt-mcp.mjs`
   - `node tools/surface-watch/cic.mjs`
4. If `cic.mjs` fails (no `claude` binary, or the `--claude-in-chrome-mcp` flag is gone): write your own `mcp__claude-in-chrome__*` tool definitions to a scratch file as JSON `[{"name","input_schema"}]`, then run `node tools/surface-watch/cic.mjs --from <file>`. Say in the summary that the dump came from the agent.
5. For each new tracker row from a competitor tool: if bopbop already covers it, delete that row and add the tool to `tools/surface-watch/equivalents.json` instead (this is the only case where you remove a row: one you added in this run). Fill `effort` and `ext mode` when you can cite a source. Do not touch rows from earlier runs.
6. Run `node --test tools/surface-watch/`.
7. If `git status --porcelain surface tools/surface-watch` is empty, report "no change" and stop.
8. Otherwise: `git switch -c surface-watch/<date>`, `git add surface tools/surface-watch`, commit with message `surface-watch <date>: <one-line summary>`. Do not push. No co-author line.
9. Summarize in at most 10 lines: protocol version change, added/removed CDP methods worth a look, competitor tool and parameter changes, new tracker rows (ids), anything that broke.

Rules: cite the snapshot or URL for each claim. Never invent counts. Do not change `status` of rows: humans own it.
