import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { FirefoxController } from '../../src/firefox/controller.ts';
import { buildServer } from '../../src/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// Execute actual script.evaluate payloads in a fake page realm; no browser or sockets.
async function fixture(t) {
  const sent = [],
    calls = [],
    listeners = new Map(),
    markers = new Map(),
    closeListeners = [];
  const contexts = [
    { context: 'user', children: [] },
    { context: 'top-7', children: [{ context: 'child-9', children: [{ context: 'nested', children: [] }] }] },
    { context: 'top-8', children: [] },
  ];
  const elements = new Map();
  const page = vm.createContext({
    pageGlobal: 42,
    document: {
      querySelector: (selector) => elements.get(selector.slice(1, -1)),
      querySelectorAll: () => [],
    },
  });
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
    async send(method, params, timeout) {
      sent.push({ method, params, timeout });
      if (method === 'browsingContext.getTree') return { contexts };
      if (method === 'network.addDataCollector') return { collector: 'collector' };
      assert.equal(method, 'script.evaluate');
      if (params.target.sandbox === 'bopbop-map') {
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
      assert.equal(params.target.sandbox, undefined, 'eval runs in the page realm');
      assert.equal(params.awaitPromise, true);
      try {
        const value = await vm.runInContext(params.expression, page);
        return { type: 'success', result: { type: typeof value, value }, realm: 'page' };
      } catch (e) {
        return { type: 'exception', exceptionDetails: { text: `${e.name}: ${e.message}\nframe1\nframe2\nframe3` }, realm: 'page' };
      }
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
      calls.push({ method, ...p });
      if (method === 'tabs.create') return { tabId: nextTab++ };
      if (method === 'mark') markers.set(p.frameId === 9 ? 'child-9' : `top-${p.tabId}`, p.nonce);
      if (method === 'unmark') markers.delete(p.frameId === 9 ? 'child-9' : `top-${p.tabId}`);
      if (method === 'bidi.element') {
        if (p.remove) elements.delete(p.attribute);
        else elements.set(p.attribute, { value: 'element value' });
      }
      if (method === 'call' && p.fn === 'locate') return { ref: 'f1e2' };
      return null;
    },
  };
  const c = new FirefoxController(link, { bidi });
  t.after(() => closeListeners.forEach((fn) => fn()));
  await c.newTab();
  const tab = await c.tab();
  tab.prefixFor(9);
  const emit = (event, params) => {
    for (const fn of listeners.get(event) || []) fn(params);
  };
  const log = (context, text, level = 'info', method = 'log', extra = {}) =>
    emit('log.entryAdded', {
      type: 'console',
      source: { context, realm: 'page' },
      text,
      level,
      method,
      timestamp: 1,
      ...extra,
    });
  return { c, tab, bidi, link, calls, sent, page, elements, emit, log, closeListeners };
}

test('BiDi eval: values, functions, normalization and promises match Chrome text', async (t) => {
  const { c, sent } = await fixture(t);
  for (const [expression, expected] of [
    ['pageGlobal', '42'],
    ['"hello"', 'hello'],
    ['undefined', 'undefined'],
    ['null', 'null'],
    ['false', 'false'],
    ['({a: [1, true], b: "two"})', '{\n "a": [\n  1,\n  true\n ],\n "b": "two"\n}'],
    ['() => 7', '7'],
    ['Promise.resolve({answer: pageGlobal})', '{\n "answer": 42\n}'],
    ['async () => await Promise.resolve("awaited")', 'awaited'],
    ['new Map([["key", 3]])', '{\n "key": 3\n}'],
    ['new Set([1, 2])', '[\n 1,\n 2\n]'],
    ['123n', '123n'],
    ['Symbol("label")', 'Symbol(label)'],
    ['NaN', 'number'],
  ])
    assert.equal(await c.evaluate({ expression, diff: false }), expected, expression);
  await c.newTab();
  assert.equal(await c.evaluate({ tab: 't1', expression: 'pageGlobal', timeout: 1234, diff: false }), '42');
  assert.equal(sent.at(-1).params.target.context, 'top-7');
  assert.equal(sent.at(-1).timeout, 1234);
});

test('BiDi eval: exceptions and rejected promises use the Chrome three-line error limit', async (t) => {
  const { c } = await fixture(t);
  for (const expression of ['(() => { throw new Error("boom"); })()', 'Promise.reject(new Error("boom"))'])
    await assert.rejects(c.evaluate({ expression, diff: false }), { message: 'Error: boom\nframe1\nframe2' });
});

test('BiDi eval: frame/ref targeting, locators and marker cleanup on success and failure', async (t) => {
  const { c, sent, calls, elements } = await fixture(t);
  assert.equal(await c.evaluate({ expression: 'pageGlobal', frame: 'f1', diff: false }), '42');
  assert.equal(sent.at(-1).params.target.context, 'child-9');
  for (const [ref, expression] of [
    ['f1e2', '(el) => el.value'],
    ['css=input', 'el.value'],
  ]) {
    assert.equal(await c.evaluate({ expression, ref, diff: false }), 'element value');
    assert.equal(sent.at(-1).params.target.context, 'child-9');
    assert.equal(elements.size, 0);
  }
  await assert.rejects(c.evaluate({ expression: '(el) => { throw new Error(el.value); }', ref: 'f1e2', diff: false }), /element value/);
  assert.equal(elements.size, 0);
  assert.equal(calls.at(-1).remove, true);
  assert.equal(calls.at(-1).frameId, 9);
  await assert.rejects(c.evaluate({ expression: '1', frame: 'f99', diff: false }), /unknown frame f99/);
});

test('BiDi eval: timeout error and DOM excerpt limit match Chrome; failed calls remove ref markers', async (t) => {
  const { c, bidi, page, elements } = await fixture(t);
  vm.runInContext('globalThis.Node = class Node { constructor() { this.outerHTML = "x".repeat(2100); } }', page);
  assert.equal(await c.evaluate({ expression: 'new Node()', diff: false }), 'x'.repeat(2000));
  assert.equal(await c.evaluate({ expression: '-0', diff: false }), 'number');
  const send = bidi.send.bind(bidi);
  t.mock.method(bidi, 'send', async (method, params, timeout) => {
    if (method === 'script.evaluate' && !params.target.sandbox) {
      assert.equal(timeout, 25);
      throw new Error(`Firefox BiDi did not answer script.evaluate in ${timeout} ms`);
    }
    return send(method, params, timeout);
  });
  await assert.rejects(c.evaluate({ expression: '(el) => el.value', ref: 'f1e2', timeout: 25, diff: false }), {
    message: 'eval timed out after 25ms (the page may still run it)',
  });
  assert.equal(elements.size, 0);
});

test('BiDi eval: default page-change hint and optional snapshot diff', async (t) => {
  const { c, tab, link } = await fixture(t);
  let effect = 0;
  const send = link.send.bind(link);
  t.mock.method(link, 'send', async (method, p) => {
    if (method === 'call' && p.fn === 'effect') return String(++effect);
    if (method === 'call' && p.fn === 'snapshot') return { lines: [{ d: 0, t: 'new' }], frames: [] };
    return send(method, p);
  });
  assert.equal(await c.evaluate({ expression: '42' }), '42\n(page changed; snapshot shows it)');
  tab.lastLines = ['old'];
  assert.match(await c.evaluate({ expression: '42', snapshot: 'diff' }), /^42\n[\s\S]*diff \(\+1 -1\)/);
  assert.equal(await c.evaluate({ expression: '42', snapshot: 'diff' }), '42');
});

test('BiDi console: subscriptions, tab/frame isolation, filters and duplicate collapse', async (t) => {
  const { c, sent, log, emit } = await fixture(t);
  assert.ok(sent.some((s) => s.method === 'session.subscribe' && s.params.events.includes('log.entryAdded')));
  await c.newTab();
  log('top-7', 'debugging', 'debug', 'debug');
  log('top-7', 'hello');
  log('child-9', 'warning', 'warn', 'warn');
  log('nested', 'failure', 'error', undefined, { type: 'javascript', stackTrace: { callFrames: [{ url: 'https://test/app.js', lineNumber: 12 }] } });
  log('top-8', 'other agent tab');
  log('user', 'private user tab');
  emit('browsingContext.contextCreated', { context: 'new-child', parent: 'top-7' });
  log('new-child', 'hello');
  emit('browsingContext.contextCreated', { context: 'unmapped-popup', originalOpener: 'top-7' });
  log('unmapped-popup', 'not opener console');
  assert.equal(await c.console({ tab: 't1' }), '[debug] debugging\n[warn] warning\n[error] failure (app.js:12)\n[log] hello ×2');
  assert.equal(await c.console({ tab: 't1', level: 'warn' }), '[warn] warning\n[error] failure (app.js:12)');
  assert.equal(await c.console({ tab: 't1', level: 'error', pattern: 'FAIL' }), '[error] failure (app.js:12)');
  assert.equal(await c.console({ tab: 't1', limit: 1 }), '[log] hello ×2');
  assert.equal(await c.console({ tab: 't2' }), '[log] other agent tab');
  assert.equal(await c.console({ tab: 't1', pattern: 'no match', clear: true }), '(no console messages)');
  assert.equal(await c.console({ tab: 't1' }), '(no console messages)');
  assert.equal(await c.console({ tab: 't2' }), '[log] other agent tab');
});

test('BiDi console: Chrome buffer/message/result limits, navigation and closed tabs', async (t) => {
  const { c, tab, log, emit, closeListeners } = await fixture(t);
  for (let i = 0; i < 305; i++) log('top-7', `message ${i}`);
  const output = await c.console();
  assert.equal(tab.console.length, 300);
  assert.equal(tab.console[0].text, 'message 5');
  assert.equal(output.split('\n').length, 50);
  assert.equal(output.split('\n')[0], '[log] message 255');
  await c.console({ clear: true });
  emit('browsingContext.navigationStarted', { context: 'top-7' });
  log('top-7', 'x'.repeat(2100));
  assert.equal(await c.console(), '[log] ' + 'x'.repeat(2000));
  await c.closeTab('t1');
  log('top-7', 'closed');
  await c.newTab();
  assert.equal(await c.console(), '(no console messages)');
  closeListeners.forEach((fn) => fn());
  log('top-8', 'after disconnect');
  assert.equal(await c.console(), '(no console messages)');
});

test('BiDi console: listing existing tabs starts ownership mapping', async (t) => {
  const { c, link, log } = await fixture(t);
  const send = link.send.bind(link);
  t.mock.method(link, 'send', (method, params) => (method === 'tabs.list' ? [{ tabId: 8, title: 'Reconnected', url: 'about:blank' }] : send(method, params)));
  const get = c.bidiMap.get.bind(c.bidiMap);
  const mapped = Promise.withResolvers();
  const mapping = t.mock.method(c.bidiMap, 'get', async (tabId, frameId) => {
    const context = await get(tabId, frameId);
    mapped.resolve(context);
    return context;
  });
  assert.match(await c.listTabs(), /t2 "Reconnected"/);
  assert.deepEqual(
    mapping.mock.calls.map(({ arguments: args }) => args),
    [[8]],
  );
  assert.equal(await mapped.promise, 'top-8');
  log('top-8', 'after reconnect');
  log('user', 'private');
  assert.equal(await c.console({ tab: 't2' }), '[log] after reconnect');
});

test('BiDi console: unknown contexts retry registered top-level mappings best-effort', async (t) => {
  const { c, link, log, emit } = await fixture(t);
  const send = link.send.bind(link);
  t.mock.method(link, 'send', (method, params) => (method === 'tabs.list' ? [{ tabId: 8, title: 'Reconnected', url: 'about:blank' }] : send(method, params)));
  const get = c.bidiMap.get.bind(c.bidiMap);
  let unavailable = true;
  t.mock.method(c.bidiMap, 'get', (tabId, frameId) => {
    if (tabId === 7 || unavailable) return Promise.reject(new Error('temporarily unavailable'));
    return get(tabId, frameId);
  });
  await c.listTabs();
  assert.equal(c.bidiMap.tabForContext('top-8'), undefined);
  unavailable = false;
  emit('browsingContext.contextCreated', { context: 'reconnected-child', parent: 'top-8' });
  emit('browsingContext.contextCreated', { context: 'user-child', parent: 'user' });
  emit('browsingContext.contextCreated', { context: 'unmapped-popup', originalOpener: 'top-8' });
  log('reconnected-child', 'child after reconnect');
  log('top-8', 'top after reconnect');
  log('user-child', 'private child');
  log('user', 'private');
  log('unmapped-popup', 'not owned');
  assert.equal(await c.console({ tab: 't2' }), '[log] child after reconnect\n[log] top after reconnect');
  assert.equal(await c.console({ tab: 't1' }), '(no console messages)');
});

for (const ownership of ['mapped', 'parent'])
  test(`BiDi console: captures ${ownership} child ownership before waiting in the queue`, async (t) => {
    const { c, bidi, log, emit } = await fixture(t);
    const child = ownership === 'mapped' ? 'child-9' : 'short-lived-child';
    if (ownership === 'mapped') await c.bidiMap.get(7, 9);
    else emit('browsingContext.contextCreated', { context: child, parent: 'top-7' });
    const send = bidi.send.bind(bidi);
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(bidi, 'send', async (method, params, timeout) => {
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
      return send(method, params, timeout);
    });
    log('top-7', 'first');
    log('user', 'private entry that requires a lookup');
    await waiting.promise;
    log(child, 'before destruction');
    emit('browsingContext.contextDestroyed', { context: child });
    log(child, 'after destruction');
    log('top-7', 'last');
    release.resolve();
    assert.equal(await c.console(), '[log] first\n[log] before destruction\n[log] last');
  });

test('BiDi tools: shared MCP truncation and extension-only unsupported errors', async (t) => {
  const { c, link } = await fixture(t);
  const server = buildServer(() => c, { firefox: true, bidi: true });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(a);
  await client.connect(b);
  for (const maxChars of [undefined, 10]) {
    const result = await client.callTool({ name: 'eval', arguments: { expression: '"x".repeat(20005)', ...(maxChars ? { maxChars } : {}) } });
    const cap = maxChars || 20000;
    assert.equal(result.content[0].text, 'x'.repeat(cap) + `\n… (${20005 - cap} more chars; use maxChars)`);
  }
  const extension = new FirefoxController(link);
  for (const [method, name] of [
    ['evaluate', 'eval'],
    ['console', 'console'],
    ['network', 'network'],
    ['emulate', 'emulate'],
  ])
    await assert.rejects(extension[method](), new RegExp(`${name} is not supported in Firefox yet`));
});
