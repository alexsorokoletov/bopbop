// Agent overlay through the real MCP server: no overlay is ever left behind (server killed, client gone,
// Esc during a call), on/off from the emulate tool, BBM_OVERLAY=off, and the agent name from clientInfo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { launchChromium } from '../../src/cdp/browser.ts';
import { Controller } from '../../src/controller.ts';
import { Overlay } from '../../src/overlay.ts';
import { buildServer } from '../../src/server.ts';
import { startPages, hostInfo, overlayInfo, sleep, until } from '../helpers/overlay.mjs';

const SERVER = fileURLToPath(new URL('../../src/server.ts', import.meta.url));
let pages, browser;
before(async () => {
  pages = await startPages();
  browser = await launchChromium({});
});
after(async () => {
  await browser?.close();
  await pages?.close();
});

let n = 0;
/** A bopbop server process on the test's browser (connect mode: the browser outlives the server). */
async function start(env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, BBM_MODE: 'connect', BBM_CDP_URL: browser.wsUrl, ...env },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'claude-code', version: '1' });
  await client.connect(transport);
  const url = `${pages.base}/plain?n=${++n}`;
  await client.callTool({ name: 'tabs', arguments: { action: 'new', url } });
  const target = await until(() => browser.listTabs().find((t) => t.url === url), 5000, 50);
  const session = await browser.attach(target.v.targetId);
  return { client, transport, session, url };
}
const text = (r) => r.content.map((c) => c.text).join('\n');
const flag = async (session, expr) => (await session.send('Runtime.evaluate', { expression: expr, returnByValue: true })).result.value;
const NOOP_FLAG = `document.getElementById('noop').onclick = () => (window.__noop = true); 1`;

test('server killed (SIGKILL) during a call: nothing more is clicked, the overlay removes itself', { timeout: 30000 }, async () => {
  const { client, transport, session } = await start();
  await flag(session, NOOP_FLAG);
  const call = client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }, { wait: 4000 }, { click: 'css=#noop' }] } }).catch(() => null);
  const shown = await until(() => hostInfo(session), 5000, 50);
  assert.ok(shown.v, 'overlay shows during the call');
  process.kill(transport.pid, 'SIGKILL');
  const t0 = Date.now();
  const gone = await until(async () => !(await hostInfo(session)), 10000);
  assert.ok(gone.v, 'no overlay left behind');
  assert.ok(Date.now() - t0 <= 8000, `gone ${Date.now() - t0} ms after the kill`);
  assert.equal(await flag(session, 'window.__noop === true'), false, 'the step after the kill never ran');
  await call;
  await client.close().catch(() => {});
});

test('client closes (stdin EOF): the overlay is cleared at once', { timeout: 20000 }, async () => {
  const { client, session } = await start();
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  assert.ok(await hostInfo(session));
  const t0 = Date.now();
  await client.close();
  const gone = await until(async () => !(await hostInfo(session)), 5000, 50);
  assert.ok(gone.v);
  assert.ok(Date.now() - t0 <= 2000, `gone ${Date.now() - t0} ms after close`);
});

test('Esc during a call (notifications/cancelled): Stopped, the rest of the batch never runs, overlay gone', { timeout: 20000 }, async () => {
  const { client, session } = await start();
  await flag(session, NOOP_FLAG);
  const ac = new AbortController();
  const call = client
    .callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }, { wait: 2500 }, { click: 'css=#noop' }] } }, undefined, { signal: ac.signal })
    .catch((e) => e);
  assert.ok((await until(() => hostInfo(session), 5000, 50)).v, 'overlay shows during the call');
  await sleep(300);
  ac.abort();
  await call;
  const t0 = Date.now();
  const gone = await until(async () => !(await hostInfo(session)), 5000, 50);
  assert.ok(gone.v, 'no overlay left behind');
  assert.ok(Date.now() - t0 <= 2500, `gone ${Date.now() - t0} ms after Esc`);
  await sleep(2800);
  assert.equal(await flag(session, 'window.__noop === true'), false, 'the steps after Esc never ran');
  assert.equal(await hostInfo(session), null, 'and it did not come back');
  await client.close();
});

test('emulate overlay=false hides it, reset=true brings it back', { timeout: 20000 }, async () => {
  const { client, session } = await start();
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  assert.ok(await hostInfo(session));
  const off = await client.callTool({ name: 'emulate', arguments: { overlay: false } });
  assert.match(text(off), /overlay off/);
  assert.equal(await hostInfo(session), null, 'removed at once');
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  assert.equal(await hostInfo(session), null, 'stays off');
  await client.callTool({ name: 'emulate', arguments: { reset: true } });
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  assert.ok(await hostInfo(session), 'reset turns it on again');
  await client.callTool({ name: 'emulate', arguments: { overlay: false } });
  await client.callTool({ name: 'emulate', arguments: { overlay: true } });
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  assert.ok(await hostInfo(session), 'overlay=true turns it on');
  await client.close();
});

test('BBM_OVERLAY=off: no overlay at all', { timeout: 20000 }, async () => {
  const { client, session } = await start({ BBM_OVERLAY: 'off' });
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  await sleep(300);
  assert.equal(await hostInfo(session), null);
  assert.equal(await flag(session, `document.getElementById('out').textContent`), 'saved');
  await client.close();
});

test('the agent name comes from MCP clientInfo: "Claude + bopbop is working"', { timeout: 20000 }, async () => {
  const overlay = new Overlay('full');
  const c = new Controller(browser, { overlay });
  await c.init();
  const server = buildServer(() => c, { overlay });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'claude-code', version: '1' });
  await client.connect(ct);
  await client.callTool({ name: 'tabs', arguments: { action: 'new', url: `${pages.base}/plain?n=${++n}` } });
  await client.callTool({ name: 'act', arguments: { steps: [{ click: 'css=#save' }] } });
  const i = await overlayInfo(await c.tab());
  assert.equal(i.tab.text, 'Claude + bopbop is working');
  assert.equal(i.state, 'thinking', 'between calls the agent is thinking');
  await client.close();
  overlay.stop();
});
