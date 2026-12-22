import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FirefoxController } from '../../src/firefox/controller.ts';
import { Controller } from '../../src/controller.ts';
import { buildServer } from '../../src/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const header = (name, value, type = 'string') => ({ name, value: { type, value } });
const stamp = 1700000000000;
async function fixture(t, { collectorError, dataError, dataGate, bytes = { type: 'string', value: '{"ok":true}' } } = {}) {
  const sent = [],
    listeners = new Map(),
    markers = new Map(),
    closeListeners = [];
  const contexts = [
    { context: 'user', children: [] },
    { context: 'top-7', children: [{ context: 'child', children: [{ context: 'nested', children: [] }] }] },
    { context: 'top-8', children: [] },
  ];
  let nextTab = 7;
  const bidi = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    onClose() {
      return () => {};
    },
    async subscribe(events) {
      sent.push({ method: 'session.subscribe', params: { events } });
    },
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'browsingContext.getTree') return { contexts };
      if (method === 'script.evaluate') {
        const nonce = markers.get(params.target.context);
        return {
          type: 'success',
          result: {
            type: 'array',
            value: [
              { type: 'boolean', value: !!nonce && params.expression.includes(JSON.stringify(nonce)) },
              { type: 'number', value: 0 },
            ],
          },
        };
      }
      if (method === 'network.addDataCollector') {
        if (collectorError) throw new Error(collectorError);
        return { collector: `collector-${params.contexts[0]}` };
      }
      if (method === 'network.getData') {
        if (dataError) throw new Error(dataError);
        if (dataGate) await dataGate;
        return { bytes };
      }
      if (method === 'network.disownData' || method === 'network.removeDataCollector') return {};
      return assert.fail(`unexpected command ${method}`);
    },
  };
  const link = {
    on() {
      return () => {};
    },
    onClose(fn) {
      closeListeners.push(fn);
    },
    async send(method, p) {
      if (method === 'tabs.create') return { tabId: nextTab++ };
      if (method === 'mark') markers.set(p.frameId === 9 ? 'child' : `top-${p.tabId}`, p.nonce);
      if (method === 'unmark') markers.delete(p.frameId === 9 ? 'child' : `top-${p.tabId}`);
      return null;
    },
  };
  const c = new FirefoxController(link, { bidi });
  t.after(() => closeListeners.forEach((fn) => fn()));
  await c.newTab();
  const tab = await c.tab();
  const emit = (method, event) => {
    for (const fn of listeners.get(method) || []) fn(event);
  };
  const request = (id, context = 'top-7', overrides = {}) => ({
    context,
    timestamp: stamp,
    redirectCount: 0,
    request: {
      request: id,
      url: `https://test/${id}`,
      method: 'GET',
      headers: [header('authorization', 'Bearer secret-token')],
      destination: '',
      initiatorType: 'fetch',
      ...overrides,
    },
  });
  const start = (event) => emit('network.beforeRequestSent', event);
  const complete = (event, response = {}) =>
    emit('network.responseCompleted', {
      ...event,
      timestamp: event.timestamp + 125,
      request: { ...event.request, timings: { dnsStart: 1, dnsEnd: 3, connectStart: 3, connectEnd: 10, tlsStart: 5, requestStart: 10, responseStart: 110 } },
      response: {
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
        protocol: 'h2',
        bytesReceived: 2048,
        headers: [header('set-cookie', 'session=secret-value; HttpOnly')],
        ...response,
      },
    });
  const fail = (event) => emit('network.fetchError', { ...event, timestamp: event.timestamp + 50, errorText: 'NS_ERROR_FAILURE' });
  return { c, tab, sent, bidi, request, start, complete, fail, emit, closeListeners, contexts };
}

test('BiDi network: subscribes, scopes collection, pairs responses and failures with Chrome formatting', async (t) => {
  const { c, tab, sent, request, start, complete, fail } = await fixture(t);
  const events = sent.filter((s) => s.method === 'session.subscribe').flatMap((s) => s.params.events);
  for (const event of ['network.beforeRequestSent', 'network.responseCompleted', 'network.fetchError']) assert.ok(events.includes(event));
  assert.deepEqual(sent.find((s) => s.method === 'network.addDataCollector').params, { dataTypes: ['response'], maxEncodedDataSize: 1e6, contexts: ['top-7'] });
  const a = request('a'),
    b = request('b', 'top-7', { method: 'POST', initiatorType: 'xmlhttprequest' });
  start(a);
  start(b);
  complete(b, { status: 503, statusText: 'Unavailable' });
  complete(a);
  const broken = request('broken');
  start(broken);
  fail(broken);
  complete(request('unseen'));
  assert.equal(
    await c.network(),
    'a GET 200 Fetch 125ms 2.0kB https://test/a\nb POST 503 XHR 125ms 2.0kB https://test/b\nbroken GET NS_ERROR_FAILURE Fetch 50ms https://test/broken',
  );
  assert.equal(tab.network.size, 3);
  assert.equal(await c.network({ id: 'missing' }), 'no request missing');
  const details = await c.network({ id: 'a' });
  assert.equal(
    details,
    'GET https://test/a\nstatus 200 OK application/json h2\ntime 125ms, size 2.0kB\ntiming: dns 2ms, connect 7ms, tls 5ms, send 0ms, wait 100ms\nrequest headers:\n  authorization: Bear…(19 chars)\nresponse headers:\n  set-cookie: session=secr…(12 chars); HttpOnly\nresponse body:\n{"ok":true}',
  );
  assert.deepEqual(sent.at(-1), { method: 'network.getData', params: { dataType: 'response', request: 'a', collector: 'collector-top-7' } });
  // Exercise the actual Chrome controller path against the same records.
  const chrome = Object.create(Controller.prototype);
  chrome.tab = async () => ({
    gaps: [],
    network: new Map([...tab.network].map(([id, entry]) => [id, { ...entry, session: { send: async () => ({ body: '{"ok":true}', base64Encoded: false }) } }])),
  });
  for (const opts of [{}, { id: 'a' }, { failed: true }, { method: 'post', status: '5xx', type: 'xhr', pattern: '/B' }, { limit: 1 }, { pattern: 'absent' }])
    assert.equal(await c.network(opts), await chrome.network(opts));
});

test('BiDi network: top tabs, preexisting and new child frames are isolated; unrelated tabs and popups excluded', async (t) => {
  const { c, sent, request, start, complete, emit } = await fixture(t);
  await c.newTab();
  emit('browsingContext.contextCreated', { context: 'new-child', parent: 'top-7' });
  emit('browsingContext.contextCreated', { context: 'popup', originalOpener: 'top-7' });
  for (const context of ['top-7', 'child', 'nested', 'new-child', 'top-8', 'user', 'popup', null]) {
    const event = request(String(context), context);
    start(event);
    complete(event);
  }
  assert.equal((await c.network({ tab: 't1' })).split('\n').length, 4);
  assert.equal((await c.network({ tab: 't2' })).split('\n').length, 1);
  assert.equal(await c.network({ tab: 't1', id: 'top-8' }), 'no request top-8');
  assert.deepEqual(
    sent.filter((s) => s.method === 'network.addDataCollector').map((s) => s.params.contexts),
    [['top-7'], ['top-8']],
  );
});

for (const ownership of ['mapped', 'parent'])
  test(`BiDi network: ${ownership} owner captured on receipt survives queued child destruction`, async (t) => {
    const { c, bidi, request, start, complete, emit } = await fixture(t);
    const child = ownership === 'mapped' ? 'child' : 'short-lived';
    if (ownership === 'mapped') await c.bidiMap.get(7, 9);
    else emit('browsingContext.contextCreated', { context: child, parent: 'top-7' });
    const waiting = Promise.withResolvers(),
      release = Promise.withResolvers();
    const send = bidi.send.bind(bidi);
    t.mock.method(bidi, 'send', async (method, params) => {
      if (method === 'browsingContext.getTree') {
        waiting.resolve();
        await release.promise;
        return {
          contexts: [
            { context: 'user', children: [] },
            { context: 'top-7', children: [] },
          ],
        };
      }
      return send(method, params);
    });
    start(request('private', 'user'));
    await waiting.promise;
    const a = request('before', child);
    start(a);
    complete(a);
    emit('browsingContext.contextDestroyed', { context: child });
    start(request('after', child));
    release.resolve();
    assert.equal(await c.network(), 'before GET 200 Fetch 125ms 2.0kB https://test/before');
  });

for (const command of ['collector', 'data'])
  for (const error of ['unknown command: unsupported', 'invalid argument: response data unsupported'])
    test(`BiDi network: ${command} ${error} returns the version fallback`, async (t) => {
      const { c, sent, request, start, complete } = await fixture(t, { [command === 'collector' ? 'collectorError' : 'dataError']: error });
      const a = request('a');
      start(a);
      complete(a);
      assert.match(await c.network({ id: 'a' }), /response body:\nbody not available in this Firefox$/);
      assert.match(await c.network({ id: 'a' }), /response body:\nbody not available in this Firefox$/);
      await c.newTab();
      assert.equal(sent.filter((s) => s.method === 'network.addDataCollector').length, 1);
      assert.equal(sent.filter((s) => s.method === 'network.getData').length, command === 'collector' ? 0 : 1);
    });

test('BiDi network: ordinary body errors remain request-specific, without disabling collection', async (t) => {
  const { c, sent, request, start, complete } = await fixture(t, { dataError: 'no such network data: evicted' });
  const a = request('a');
  start(a);
  complete(a);
  for (let i = 0; i < 2; i++) assert.match(await c.network({ id: 'a' }), /response body:\n\(body unavailable: no such network data: evicted\)$/);
  assert.equal(sent.filter((s) => s.method === 'network.getData').length, 2);
});

test('BiDi network: base64 text decoding, binary summary, body caps and credential headers', async (t) => {
  const value = 'é'.repeat(5000);
  const { c, request, start, complete } = await fixture(t, { bytes: { type: 'base64', value: Buffer.from(value).toString('base64') } });
  const a = request('a', 'top-7', { headers: [header('x-api-key', Buffer.from('secret-key-value').toString('base64'), 'base64')] });
  start(a);
  complete(a);
  assert.ok((await c.network({ id: 'a' })).endsWith('response body:\n' + value.slice(0, 4000)));
  assert.ok((await c.network({ id: 'a', maxChars: 7 })).endsWith('response body:\n' + value.slice(0, 7)));
  assert.match(await c.network({ id: 'a' }), /x-api-key: secr…\(16 chars\)/);
  const b = request('binary');
  start(b);
  complete(b, { mimeType: 'application/octet-stream' });
  assert.match(await c.network({ id: 'binary' }), /response body:\n\(binary 13336 b64 chars\)$/);
});

test('BiDi network: buffer, list, URL and resource filters match Chrome limits, including redirects', async (t) => {
  const { c, tab, request, start, complete } = await fixture(t);
  for (let i = 0; i < 305; i++) start(request(String(i)));
  assert.equal((await c.network()).split('\n').length, 40);
  assert.equal(tab.network.size, 300);
  assert.equal([...tab.network.keys()][0], '5');
  assert.equal(await c.network({ id: '4' }), 'no request 4');
  for (const destination of ['image', 'font', 'style', 'audio', 'video']) start(request(destination, 'top-7', { destination }));
  assert.doesNotMatch(await c.network(), /https:\/\/test\/(image|font|style|audio|video)/);
  assert.match(await c.network({ type: 'image' }), /Image/);
  assert.match(await c.network({ all: true }), /Stylesheet/);
  for (const overrides of [{ url: 'blob:ignored' }, { url: 'moz-extension:ignored' }, { initiatorType: 'eventsource' }, { initiatorType: 'websocket' }])
    start(request('ignored', 'top-7', overrides));
  const long = request('long', 'top-7', { url: 'https://test/' + 'x'.repeat(200) });
  start(long);
  assert.ok((await c.network({ limit: 1 })).endsWith(long.request.url.slice(0, 150)));
  const a = request('redirect');
  start(a);
  complete(a, { status: 302 });
  const b = { ...a, redirectCount: 1, request: { ...a.request, url: 'https://test/final' } };
  start(b);
  complete(a); // a late previous-hop event must not complete the new hop
  await c.network();
  assert.equal(tab.network.get('redirect').status, null);
  complete(b);
  assert.match(await c.network({ limit: 1 }), /^redirect GET 200 .*https:\/\/test\/final$/);
  assert.equal(tab.network.has('ignored'), false);
});

test('BiDi network: a body read that spans a redirect says the body is the final target', async (t) => {
  const gate = Promise.withResolvers();
  const { c, sent, request, start, complete } = await fixture(t, { dataGate: gate.promise });
  const a = request('redirect');
  start(a);
  complete(a, { status: 302 });
  await c.network();
  const pending = c.network({ id: 'redirect' });
  // the redirect arrives while the body read waits on network.getData
  while (!sent.some((s) => s.method === 'network.getData')) await new Promise((r) => setImmediate(r));
  const b = { ...a, redirectCount: 1, request: { ...a.request, url: 'https://test/final' } };
  start(b);
  complete(b);
  await c.network();
  gate.resolve();
  const details = await pending;
  assert.match(details, /^GET https:\/\/test\/redirect\nstatus 302/);
  assert.match(details, /response body:\n\{"ok":true\}\n\(this body is from the final redirect target https:\/\/test\/final\)$/);
});

test('BiDi network: evicted entries and closed tabs release their browser-side data', async (t) => {
  const { c, sent, request, start } = await fixture(t);
  for (let i = 0; i < 302; i++) start(request(String(i)));
  await c.network();
  const disowned = sent.filter((s) => s.method === 'network.disownData').map((s) => s.params);
  assert.deepEqual(disowned, [
    { dataType: 'response', collector: 'collector-top-7', request: '0' },
    { dataType: 'response', collector: 'collector-top-7', request: '1' },
  ]);
  await c.closeTab();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    sent.filter((s) => s.method === 'network.removeDataCollector').map((s) => s.params),
    [{ collector: 'collector-top-7' }],
  );
});

test('BiDi network: navigation retains history; close/disconnect discard queued events', async (t) => {
  const { c, tab, request, start, emit, closeListeners } = await fixture(t);
  start(request('before'));
  await c.network();
  emit('browsingContext.navigationStarted', { context: 'top-7' });
  start(request('after'));
  assert.equal((await c.network()).split('\n').length, 2);
  start(request('queued'));
  await c.closeTab('t1');
  await c.newTab();
  assert.equal(await c.network(), '(no requests)');
  assert.equal(tab.network.has('queued'), false);
  closeListeners.forEach((fn) => fn());
  start(request('disconnected', 'top-8'));
  assert.equal(await c.network(), '(no requests)');
});

test('BiDi network: HAR shape, failed/pending requests, redaction and safe output names match Chrome', async (t) => {
  const { c, tab, request, start, complete, fail } = await fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'bbm-bidi-har-'));
  const previous = process.env.BBM_OUTPUT_DIR;
  process.env.BBM_OUTPUT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BBM_OUTPUT_DIR;
    else process.env.BBM_OUTPUT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const a = request('a'),
    b = request('broken');
  start(a);
  complete(a);
  start(b);
  fail(b);
  start(request('pending'));
  await c.newTab();
  start(request('other', 'top-8'));
  complete(request('other', 'top-8'));
  assert.equal(await c.network({ tab: 't1', har: '../../escape', pattern: 'absent', limit: 1 }), `saved 2 requests to ${join(dir, 'escape.har')}`);
  const contents = readFileSync(join(dir, 'escape.har'), 'utf8'),
    har = JSON.parse(contents);
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.creator.name, 'bopbop');
  assert.ok(har.log.creator.version);
  assert.equal(har.log.entries.length, 2);
  const entry = har.log.entries[0];
  assert.equal(entry.startedDateTime, new Date(stamp).toISOString());
  assert.equal(entry.time, 125);
  assert.deepEqual(entry.timings, { blocked: -1, dns: 2, connect: 7, ssl: 5, send: 0, wait: 100, receive: 16 });
  assert.deepEqual(entry.response.content, { size: 2048, mimeType: 'application/json' });
  assert.deepEqual(entry.request.queryString, []);
  assert.deepEqual(entry.cache, {});
  assert.equal(har.log.entries[1].response.status, 0);
  assert.equal(har.log.entries[1].response.statusText, 'NS_ERROR_FAILURE');
  assert.doesNotMatch(contents, /secret-token|secret-value|https:\/\/test\/other/);
  const chrome = Object.create(Controller.prototype);
  chrome.tab = async () => ({ network: tab.network });
  await chrome.network({ har: 'chrome' });
  assert.equal(readFileSync(join(dir, 'chrome.har'), 'utf8'), contents);
});

for (const reveal of [false, true]) {
  test(`BiDi network: details and HAR ${reveal ? 'reveal' : 'mask'} short credential values`, async (t) => {
    const { c, request, start, complete } = await fixture(t);
    const dir = mkdtempSync(join(tmpdir(), 'bbm-bidi-redaction-'));
    const previous = { BBM_OUTPUT_DIR: process.env.BBM_OUTPUT_DIR, BBM_SHOW_COOKIES: process.env.BBM_SHOW_COOKIES };
    process.env.BBM_OUTPUT_DIR = dir;
    if (reveal) process.env.BBM_SHOW_COOKIES = '1';
    else delete process.env.BBM_SHOW_COOKIES;
    t.after(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const a = request('a', 'top-7', {
      headers: [header('x-api-key', 'A9Z3P2'), header('x-auth-token', 'long-value'), header('x-csrf-token', '')],
    });
    start(a);
    complete(a, { headers: [header('set-cookie', 'session=Q; HttpOnly')] });
    const expected = [
      { name: 'x-api-key', value: reveal ? 'A9Z3P2' : '…(6 chars)' },
      { name: 'x-auth-token', value: reveal ? 'long-value' : 'long…(10 chars)' },
      { name: 'x-csrf-token', value: '' },
      { name: 'set-cookie', value: reveal ? 'session=Q; HttpOnly' : 'session=…(1 chars); HttpOnly' },
    ];
    const details = (await c.network({ id: 'a' })).split('\n').filter((line) => line.startsWith('  '));

    await c.network({ har: 'redaction' });
    const [entry] = JSON.parse(readFileSync(join(dir, 'redaction.har'), 'utf8')).log.entries;
    assert.deepEqual(
      { details, har: [...entry.request.headers, ...entry.response.headers] },
      { details: expected.map(({ name, value }) => `  ${name}: ${value}`), har: expected },
    );
  });
}

test('BiDi network: MCP uses the implemented tool and Chrome body-only maxChars limit', async (t) => {
  const { c, request, start, complete } = await fixture(t);
  const a = request('a');
  start(a);
  complete(a);
  const server = buildServer(() => c, { firefox: true, bidi: true });
  const client = new Client({ name: 'test', version: '0' });
  const [aTransport, bTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(aTransport);
  await client.connect(bTransport);
  const result = await client.callTool({ name: 'network', arguments: {} });
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, await c.network());
  const capped = await client.callTool({ name: 'network', arguments: { id: 'a', maxChars: 3 } });
  assert.equal(capped.content[0].text, await c.network({ id: 'a', maxChars: 3 }));
  assert.ok(capped.content[0].text.endsWith('response body:\n{"o'));
});
