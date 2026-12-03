#!/usr/bin/env node
// bopbop's own tool surface (the baseline for the comparison): builds the MCP server in memory from
// prototype/src/server.ts (no browser) and calls tools/list. Writes surface/bopbop.json, prints the diff.
// Needs prototype/node_modules (cd prototype && npm ci).
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, diffTools, normalizeTools, previousSnapshot, printToolDiff, writeSnapshot } from './lib.mjs';

const proto = join(ROOT, 'prototype');
const req = createRequire(join(proto, 'package.json'));
const sdk = (p) => import(pathToFileURL(req.resolve(`@modelcontextprotocol/sdk/${p}`)).href);

const [{ Client }, { InMemoryTransport }, { buildServer }] = await Promise.all([
  sdk('client/index.js'),
  sdk('inMemory.js'),
  import(pathToFileURL(join(proto, 'src', 'server.ts')).href),
]);
const server = buildServer(() => {
  throw new Error('no browser in surface-watch');
});
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'surface-watch', version: '1' });
await Promise.all([server.connect(a), client.connect(b)]);
const { tools } = await client.listTools();
await client.close();

const version = req('./package.json').version;
const snap = {
  source: 'prototype/src/server.ts buildServer(), MCP tools/list',
  version,
  tools: normalizeTools(tools),
};
const prev = previousSnapshot('bopbop.json');
const changed = writeSnapshot('bopbop.json', snap);
console.log(`bopbop: ${version}, ${Object.keys(snap.tools).length} tools; snapshot ${changed ? 'updated' : 'unchanged'}`);
printToolDiff('  tools', diffTools(prev?.tools, snap.tools));
