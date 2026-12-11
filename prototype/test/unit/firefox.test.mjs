// Firefox preview (BBM_BROWSER=firefox): relay pairing, upload path rules, allow/deny refusal, unsupported tools.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { FirefoxController, FirefoxTab, firefoxPolicyError, NOT_IN_FIREFOX } from '../../src/firefox/controller.ts';
import { FirefoxRelay, proof } from '../../src/firefox/relay.ts';
import { firefoxHostManifest } from '../../src/firefox/native-host.ts';

const PROTO = new URL('../..', import.meta.url).pathname;
const TOKEN = 'x'.repeat(32);
const ORIGIN = 'moz-extension://12345678-1234-1234-1234-123456789abc';

function fakeLink() {
  const sent = [];
  return {
    sent,
    closed: false,
    on: () => () => {},
    close() {},
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'tabs.create') return { tabId: 7, url: 'about:blank', title: '' };
      return null;
    },
  };
}

test('upload: a dotfile or a file outside the upload roots is refused before any byte goes to the page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bbm-ff-up-'));
  mkdirSync(join(dir, '.ssh'));
  const secret = join(dir, '.ssh', 'id');
  writeFileSync(secret, 'secret');
  const outside = join(dir, 'plain.txt');
  writeFileSync(outside, 'x');
  const old = process.env.BBM_UPLOAD_ROOTS;
  process.env.BBM_UPLOAD_ROOTS = join(tmpdir(), 'bbm-no-such-root');
  try {
    for (const [file, why] of [
      [secret, /hidden files/],
      [outside, /outside the allowed upload roots/],
    ]) {
      const link = fakeLink();
      const c = new FirefoxController(link);
      const r = await c.act([{ upload: 'e1', files: [file] }], { snapshot: 'none' });
      assert.equal(r.ok, false);
      assert.match(r.text, why);
      assert.ok(!link.sent.some((s) => s.method === 'call' && s.params.fn === 'putFiles'), 'no putFiles call');
    }
    // inside an allowed root (not a dotfile): the bytes go to the page
    process.env.BBM_UPLOAD_ROOTS = dir;
    const link = fakeLink();
    const c = new FirefoxController(link);
    await c.act([{ upload: 'e1', files: [outside] }], { snapshot: 'none' });
    const put = link.sent.find((s) => s.method === 'call' && s.params.fn === 'putFiles');
    assert.ok(put, 'putFiles sent');
    assert.equal(Buffer.from(put.params.args[1][0].base64, 'base64').toString(), 'x');
  } finally {
    if (old === undefined) delete process.env.BBM_UPLOAD_ROOTS;
    else process.env.BBM_UPLOAD_ROOTS = old;
  }
});

test('BBM_ALLOW / BBM_GUARD: Firefox mode refuses to start rather than run without them', () => {
  assert.equal(firefoxPolicyError({}), null);
  assert.match(firefoxPolicyError({ BBM_ALLOW: 'example.com' }), /BBM_ALLOW is not supported with BBM_BROWSER=firefox/);
  assert.match(firefoxPolicyError({ BBM_GUARD: 'shop-social' }), /BBM_GUARD is not supported/);
  assert.match(firefoxPolicyError({ BBM_ALLOW: 'a', BBM_GUARD: 'shop-social' }), /BBM_ALLOW and BBM_GUARD are not supported/);
  const r = spawnSync(process.execPath, [join(PROTO, 'src/server.ts')], {
    cwd: PROTO,
    env: { ...process.env, BBM_BROWSER: 'firefox', BBM_ALLOW: 'example.com', BBM_RELAY_TOKEN: TOKEN, BBM_NATIVE_HOST: '0', BBM_RELAY_PORT: '0' },
    input: '',
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /BBM_ALLOW is not supported with BBM_BROWSER=firefox/);
  assert.doesNotMatch(r.stderr, /waiting for the Firefox extension/);
});

test('Firefox mode lists only the tools that work, so agents do not try the others (and pay for their schemas)', async () => {
  const { buildServer, FIREFOX_OMITTED_TOOLS } = await import('../../src/server.ts');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const list = async (opts) => {
    const server = buildServer(() => ({}), opts);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    return { names, instructions: client.getInstructions() || '' };
  };
  const chrome = await list({});
  const ff = await list({ firefox: true });
  assert.deepEqual(FIREFOX_OMITTED_TOOLS.slice().sort(), ['console', 'emulate', 'eval', 'fetch', 'network', 'perf']);
  assert.deepEqual(ff.names, ['act', 'extract', 'navigate', 'read', 'screenshot', 'snapshot', 'tabs', 'wait']);
  assert.deepEqual(
    chrome.names.filter((n) => !FIREFOX_OMITTED_TOOLS.includes(n)),
    ff.names,
  );
  assert.doesNotMatch(ff.instructions, /\bemulate\b/);
});

test('the server instructions name the browser, so the agent does not take Firefox for Chrome', async () => {
  const { buildServer } = await import('../../src/server.ts');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const instructions = async (opts) => {
    const server = buildServer(() => ({}), opts);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(b);
    const text = client.getInstructions() || '';
    await client.close();
    return text;
  };
  const chrome = await instructions({});
  assert.match(chrome, /^Browser: Chrome\./);
  assert.match(chrome, /the user's own Chrome/);
  const ff = await instructions({ firefox: true });
  assert.match(ff, /^Browser: Firefox \(preview\)\. Input is synthetic/);
  assert.doesNotMatch(ff, /Chrome/);
  assert.match(ff, /the user's own Firefox/);
  const bidi = await instructions({ firefox: true, bidi: true });
  assert.match(bidi, /^Browser: Firefox \(preview\)\./);
  assert.doesNotMatch(bidi, /synthetic|Chrome/);
});

test('Firefox BiDi mode lists 12 tools: the 8 core tools plus console, emulate, eval, network', async () => {
  const { buildServer } = await import('../../src/server.ts');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = buildServer(() => ({}), { firefox: true, bidi: true });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  try {
    await server.connect(a);
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['act', 'console', 'emulate', 'eval', 'extract', 'navigate', 'network', 'read', 'screenshot', 'snapshot', 'tabs', 'wait']);
  } finally {
    await client.close();
    await server.close();
  }
});

test('Firefox tools follow the backend: a fallback to extension-only hides the 4 BiDi tools, a BiDi reconnect shows them', async () => {
  const { buildServer } = await import('../../src/server.ts');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = buildServer(() => ({}), { firefox: true, bidi: true });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changed++);
  const names = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  const core = ['act', 'extract', 'navigate', 'read', 'screenshot', 'snapshot', 'tabs', 'wait'];
  try {
    await server.connect(a);
    await client.connect(b);
    server.setFirefoxBidi(false);
    assert.deepEqual(await names(), core);
    server.setFirefoxBidi(true);
    assert.deepEqual(await names(), [...core, 'console', 'emulate', 'eval', 'network'].sort());
    await new Promise((r) => setImmediate(r));
    assert.ok(changed >= 2, 'the client is told the list changed');
    server.setFirefoxBidi(true); // no change: no notice
  } finally {
    await client.close();
    await server.close();
  }
});

test('unsupported tools answer with one clear line', async () => {
  const c = new FirefoxController(fakeLink());
  await assert.rejects(c.network(), new RegExp(NOT_IN_FIREFOX('network').slice(0, 30)));
  await assert.rejects(c.evaluate(), /eval is not supported in Firefox yet/);
});

// The extension side of the pairing, as background.js does it.
function pair(port, { origin = ORIGIN, token = TOKEN } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/firefox`, { origin });
    const nonce = 'n'.repeat(32);
    let serverOk = false;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', nonce, build: 'firefox 0.1.0' })));
    ws.on('message', (/** @type {Buffer} */ d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'hello') {
        serverOk = m.proof === proof(token, 'server', nonce);
        ws.send(JSON.stringify({ type: 'auth', proof: proof(token, 'ext', m.nonce) }));
      } else if (m.type === 'ready') resolve({ ws, ready: true, serverOk });
    });
    ws.on('close', () => resolve({ ws, ready: false, serverOk }));
  });
}

test('relay: pairs with the HMAC handshake and reports the build; refuses other origins and a wrong token', async () => {
  const logs = [];
  const relay = await FirefoxRelay.listen({ port: 0, token: TOKEN, log: (m) => logs.push(m) });
  try {
    const bad = await pair(relay.port, { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' });
    assert.equal(bad.ready, false);
    const wrong = await pair(relay.port, { token: 'y'.repeat(32) });
    assert.equal(wrong.ready, false);
    assert.equal(wrong.serverOk, false);
    const linkP = relay.link({ timeoutMs: 5000 });
    const ok = await pair(relay.port);
    assert.equal(ok.ready, true);
    assert.equal(ok.serverOk, true);
    const link = await linkP;
    assert.equal(link.build, 'firefox 0.1.0');
    // RPC: request out, reply in
    ok.ws.on('message', (/** @type {Buffer} */ d) => {
      const m = JSON.parse(d.toString());
      if (m.method === 'info') ok.ws.send(JSON.stringify({ id: m.id, result: { version: '0.1.0' } }));
    });
    assert.deepEqual(await link.send('info'), { version: '0.1.0' });
    ok.ws.close();
  } finally {
    await relay.close();
  }
});

test('native host manifest for Firefox allows only the bopbop add-on id', () => {
  const m = JSON.parse(firefoxHostManifest('/x/native-host'));
  assert.deepEqual(m.allowed_extensions, ['bopbop@bopbop.dev']);
  assert.equal(m.name, 'dev.bopbop.host');
  assert.equal(m.type, 'stdio');
});

// Firefox runs page timers in a background tab at most once a second, and agent tabs open in the background.
// So the quiet wait must keep time on the server: the page only reports how long it has been quiet.
test('settle: the server clock waits for 150 ms of quiet, not a page timer', async () => {
  const calls = [];
  let quietMs = -1; // a new document: no quiet tracking yet
  const link = {
    on: () => () => {},
    close() {},
    async send(method, p) {
      if (method !== 'call') return null;
      calls.push(p.fn);
      if (p.fn === 'quietStart') return ((quietMs = 0), true);
      if (p.fn === 'quietState') {
        const r = { quietMs, busy: false };
        if (quietMs >= 0) quietMs += 60; // 60 ms of quiet between two polls
        return r;
      }
      return null;
    },
  };
  const t0 = Date.now();
  await new FirefoxTab(link, 7).settle(2000);
  const ms = Date.now() - t0;
  assert.ok(calls.includes('quietStart'), `starts quiet tracking on a new document: ${calls.join()}`);
  assert.ok(!calls.includes('settle'), 'no page-timer settle');
  assert.ok(calls.filter((f) => f === 'quietState').length >= 3, `polls until 150 ms of quiet: ${calls.join()}`);
  assert.ok(ms < 500, `returns soon after the page is quiet (${ms} ms)`);
});

test('settle: a busy page or no quiet ends at max', async () => {
  const link = {
    on: () => () => {},
    close() {},
    async send(method, p) {
      if (p?.fn === 'quietState') return { quietMs: 0, busy: true };
      return true;
    },
  };
  const t0 = Date.now();
  await new FirefoxTab(link, 7).settle(300);
  const ms = Date.now() - t0;
  assert.ok(ms >= 300 && ms < 600, `stops at max (${ms} ms)`);
});

test('settle: a page that never keeps quiet tracking (new documents all the time) still ends at max', async () => {
  const link = {
    on: () => () => {},
    close() {},
    async send(method, p) {
      if (p?.fn === 'quietState') return { quietMs: -1, busy: false };
      return true;
    },
  };
  const t0 = Date.now();
  const done = await Promise.race([new FirefoxTab(link, 7).settle(300).then(() => 'done'), new Promise((r) => setTimeout(() => r('hung'), 1500))]);
  assert.equal(done, 'done', `ends at max, not never (${Date.now() - t0} ms)`);
});
