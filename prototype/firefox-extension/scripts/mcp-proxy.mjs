#!/usr/bin/env node
// stdio MCP server for the benchmarks (bench/servers.mjs "ours-firefox"): bopbop in Firefox mode. It starts a headless
// Firefox with a throwaway profile, installs the built add-on and pairs it (harness.mjs), then forwards every MCP
// request to the real bopbop server (BBM_BROWSER=firefox). stdout is MCP only; logs go to stderr.
// It uses dist/ as it is (benchmarks start several at once): run `node firefox-extension/scripts/build.mjs` first.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { launch } from './harness.mjs';

const log = (s) => process.stderr.write(`[ff-mcp] ${s}\n`);
let h = null;
const stop = async () => {
  await h?.close().catch(() => {});
  process.exit(0);
};
for (const [emitter, ev] of [
  [process.stdin, 'end'],
  [process, 'SIGTERM'],
  [process, 'SIGINT'],
])
  emitter.on(ev, () => void stop());

// Connect only when Firefox is paired: a client lists the tools once right after initialize (Claude Code shows none
// if that list fails), and it waits for a slow server to start (MCP_TIMEOUT). One retry if pairing fails.
for (let attempt = 1; !h; attempt++) {
  const x = await launch({ dir: mkdtempSync(join(tmpdir(), 'bbm-ff-bench-')), log, clientName: 'bopbop-ff-bench', build: false });
  if (x.paired) h = x;
  else {
    await x.close();
    log(`the Firefox extension did not pair (attempt ${attempt})`);
    if (attempt >= 2) process.exit(1);
  }
}
log(`ready (${h.build})`);

const server = new Server({ name: 'bopbop', version: '0.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, (req) => h.client.listTools(req.params));
server.setRequestHandler(CallToolRequestSchema, (req) => h.client.callTool(req.params, undefined, { timeout: 120000 }));
await server.connect(new StdioServerTransport());
