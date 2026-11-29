// A tool call that never finishes (the browser does not answer) ends with an error at a deadline, and reports
// progress while it runs, instead of hanging until the client gives up (30 minutes in Claude Code).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildServer } from '../../src/server.ts';

async function connect(controller) {
  const server = buildServer(() => controller);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return client;
}
const stuck = { takeNotice: () => '', navigate: () => new Promise(() => {}), evaluate: () => new Promise(() => {}) };

test('a call the browser never answers ends at the deadline with a clear error', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '400';
  const client = await connect(stuck);
  const t0 = Date.now();
  const r = await client.callTool({ name: 'navigate', arguments: { url: 'https://example.com/' } });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /no answer from the browser in 0\.4 s/);
});

test('a call that asks for a longer timeout gets it (eval timeout)', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '400';
  const client = await connect(stuck);
  const t0 = Date.now();
  const r = await client.callTool({ name: 'eval', arguments: { expression: '1', timeout: 600 } });
  assert.ok(Date.now() - t0 >= 600, `ended after ${Date.now() - t0} ms`);
  assert.equal(r.isError, true);
});

test('a long call reports progress', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '700';
  process.env.BBM_PROGRESS_MS = '100';
  const client = await connect(stuck);
  const seen = [];
  await client.callTool({ name: 'navigate', arguments: { url: 'https://example.com/' } }, CallToolResultSchema, {
    onprogress: (p) => seen.push(p),
  });
  assert.ok(seen.length >= 3, `progress notifications: ${seen.length}`);
  assert.match(seen[0].message, /navigate still running/);
});

test('a long act batch gets 5 s per step on top of the base deadline', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '400';
  const client = await connect({ ...stuck, act: () => new Promise((r) => setTimeout(() => r({ ok: true, text: 'done' }), 900)) });
  const r = await client.callTool({ name: 'act', arguments: { steps: [{ press: 'Tab' }] } });
  assert.notEqual(r.isError, true, r.content[0].text);
});
