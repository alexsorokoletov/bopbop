#!/usr/bin/env node
// Chrome DevTools MCP surface: tool names + parameters from docs/tool-reference.md (auto-generated from source in
// that repo) and the latest npm version. Writes surface/cdt-mcp.json, prints the diff vs the committed snapshot,
// appends a tracker row for each tool that equivalents.json does not map to a bopbop tool.
// Usage: node tools/surface-watch/cdt-mcp.mjs [--no-tracker]
import { diffTools, equivalents, fetchText, previousSnapshot, printToolDiff, updateTracker, writeSnapshot } from './lib.mjs';

const REPO = 'ChromeDevTools/chrome-devtools-mcp';

/** tool-reference.md -> { tool: { category, params: { p: "type" + "!" if required } } } */
export function parseToolReference(md) {
  const tools = {};
  let category = '';
  let cur = null;
  for (const line of md.split('\n')) {
    let m;
    if ((m = /^## (.+)/.exec(line))) category = m[1].trim();
    else if ((m = /^### `([^`]+)`/.exec(line))) tools[m[1]] = cur = { category, params: {} };
    else if (cur && (m = /^- \*\*([^*]+)\*\* \(([^)]*)\) (\*\*\(required\)\*\*|_\(optional\)_)/.exec(line)))
      cur.params[m[1]] = m[2].replace(/"/g, '').replace(/, /g, '|') + (m[3].includes('required') ? '!' : '');
  }
  return tools;
}

async function main() {
  const sha = JSON.parse(await fetchText(`https://api.github.com/repos/${REPO}/commits/main`)).sha;
  const md = await fetchText(`https://raw.githubusercontent.com/${REPO}/${sha}/docs/tool-reference.md`);
  const version = JSON.parse(await fetchText('https://registry.npmjs.org/chrome-devtools-mcp/latest')).version;
  const tools = parseToolReference(md);
  if (Object.keys(tools).length < 5) throw new Error('tool-reference.md format changed: parsed < 5 tools');
  const prev = previousSnapshot('cdt-mcp.json');
  const snap = {
    source: `https://github.com/${REPO}/blob/${sha}/docs/tool-reference.md`,
    sha,
    npmVersion: version,
    tools,
  };
  const changed = writeSnapshot('cdt-mcp.json', snap);
  console.log(
    `cdt-mcp: npm ${version}${prev ? ` (was ${prev.npmVersion})` : ' (first snapshot)'}, ${Object.keys(tools).length} tools; snapshot ${changed ? 'updated' : 'unchanged'}`,
  );
  printToolDiff('  tools', diffTools(prev?.tools, tools));
  if (process.argv.includes('--no-tracker')) return;
  const eq = equivalents('cdt-mcp');
  const rows = Object.entries(tools)
    .filter(([n]) => !eq[n])
    .map(([n, t]) => ({
      id: `cdt-mcp:${n}`,
      source: 'cdt-mcp',
      feature: `${n} (${t.category}): ${Object.keys(t.params).join(', ') || 'no params'}`,
      evidence: `https://github.com/${REPO}/blob/${sha}/docs/tool-reference.md#${n}`,
    }));
  updateTracker(rows);
}

main().catch((e) => {
  console.error('cdt-mcp:', e.message);
  process.exit(1);
});
