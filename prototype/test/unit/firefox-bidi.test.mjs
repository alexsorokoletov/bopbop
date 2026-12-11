import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { FirefoxBidi } from '../../src/firefox/bidi.ts';
import { FirefoxBidiMap, BIDI_MARK_ATTRIBUTE } from '../../src/firefox/bidi-map.ts';
import { firefoxBidiPort, launchFirefox, startFirefox } from '../../src/firefox/launch.ts';

async function fakeServer(t, handle) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    return new Promise((resolve) => wss.close(resolve));
  });
  const requests = [];
  let socket;
  wss.on('connection', (ws, req) => {
    assert.equal(req.url, '/session');
    socket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse((Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).toString());
      requests.push(msg);
      const reply = (result) => ws.send(JSON.stringify({ type: 'success', id: msg.id, result }));
      if (msg.method === 'session.new') reply({ sessionId: 'fake-session', capabilities: {} });
      else if (msg.method === 'session.subscribe') reply({ subscription: 'subscription-1' });
      else handle({ msg, reply, ws });
    });
  });
  await once(wss, 'listening');
  const bidi = await FirefoxBidi.connect(wss.address().port);
  t.after(() => bidi.close());
  return { bidi, requests, socket };
}

test('BiDi: session.new, subscriptions, out-of-order responses, errors and event listeners', async (t) => {
  const held = [];
  const { bidi, requests, socket } = await fakeServer(t, ({ msg, reply, ws }) => {
    if (msg.method === 'script.evaluate') {
      ws.send(JSON.stringify({ type: 'error', id: msg.id, error: 'no such frame', message: 'gone' }));
    } else {
      held.push(reply);
      if (held.length === 2) {
        held[1]({ contexts: [{ context: 'second' }] });
        held[0]({ contexts: [{ context: 'first' }] });
      }
    }
  });
  assert.equal(requests[0].method, 'session.new');
  assert.deepEqual(requests[0].params, { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } } });
  await bidi.subscribe(['browsingContext.contextDestroyed']);
  assert.deepEqual(requests[1].params.events, ['browsingContext.contextDestroyed']);
  const [first, second] = await Promise.all([bidi.send('browsingContext.getTree', {}), bidi.send('browsingContext.getTree', {})]);
  assert.equal(first.contexts[0].context, 'first');
  assert.equal(second.contexts[0].context, 'second');
  assert.equal(new Set(requests.map((r) => r.id)).size, requests.length);
  await assert.rejects(bidi.send('script.evaluate', { target: { context: 'gone' }, expression: '1', awaitPromise: false }), /no such frame: gone/);
  const events = [];
  const off = bidi.on('browsingContext.contextDestroyed', (p) => events.push(p.context));
  const event = (context) => socket.send(JSON.stringify({ type: 'event', method: 'browsingContext.contextDestroyed', params: { context } }));
  const observed = new Promise((resolve) => {
    const stop = bidi.on('browsingContext.contextDestroyed', () => {
      stop();
      resolve();
    });
  });
  event('one');
  await observed;
  off();
  const observedAgain = new Promise((resolve) => {
    const stop = bidi.on('browsingContext.contextDestroyed', () => {
      stop();
      resolve();
    });
  });
  event('two');
  await observedAgain;
  assert.deepEqual(events, ['one']);
});

test('BiDi: a timed-out request does not consume the next response', async (t) => {
  let count = 0;
  let late;
  const { bidi } = await fakeServer(t, ({ reply }) => {
    if (++count === 1) late = reply;
    else {
      late({ contexts: [{ context: 'late' }] });
      reply({ contexts: [] });
    }
  });
  await assert.rejects(bidi.send('browsingContext.getTree', {}, 20), /did not answer browsingContext.getTree/);
  assert.deepEqual(await bidi.send('browsingContext.getTree', {}), { contexts: [] });
});

for (const local of [false, true]) {
  test(`BiDi: ${local ? 'local' : 'remote'} close rejects every pending request and future sends`, async (t) => {
    let received;
    const request = new Promise((resolve) => {
      received = resolve;
    });
    const { bidi, socket } = await fakeServer(t, received);
    let closed = 0;
    bidi.onClose(() => closed++);
    const pending = [bidi.send('browsingContext.getTree', {}), bidi.send('browsingContext.getTree', {})];
    const failures = pending.map((p) => assert.rejects(p, /connection closed/));
    await request;
    if (local) bidi.close();
    else socket.close();
    await Promise.all(failures);
    assert.equal(bidi.closed, true);
    assert.equal(closed, 1);
    await assert.rejects(bidi.send('browsingContext.getTree', {}), /connection closed/);
    bidi.close();
    assert.equal(closed, 1);
  });
}

// Also exercise mapping without a listening socket, so its identity and invalidation checks run in sandboxes.
function mappingFixture(t) {
  // timeOrigin: each document's own start time, read through the sandbox's wrapper (page code cannot change it)
  const contexts = [
    { context: 'a', url: 'https://example.test/other', timeOrigin: 1000.5 },
    { context: 'b', url: 'https://example.test/same', timeOrigin: 2000.25 },
    { context: 'c', url: 'https://example.test/same', timeOrigin: 3000.125 },
  ];
  const tabContexts = new Map([
    [11, 'a'],
    [22, 'b'],
    [33, 'c'],
  ]);
  const markers = new Map();
  const sent = [];
  const listeners = new Map();
  const emit = (method, context) => {
    for (const fn of listeners.get(method) || []) fn({ context });
  };
  const bidi = {
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(fn);
      return () => listeners.get(method).delete(fn);
    },
    onClose(fn) {
      return this.on('close', fn);
    },
    async subscribe(events) {
      sent.push({ method: 'session.subscribe', events });
    },
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'browsingContext.getTree') {
        assert.equal(params.maxDepth, 0);
        return { contexts };
      }
      assert.equal(method, 'script.evaluate');
      assert.equal(params.target.sandbox, 'bopbop-map');
      assert.ok(params.expression.includes(BIDI_MARK_ATTRIBUTE));
      const marker = markers.get(params.target.context);
      const timeOrigin = contexts.find((c) => c.context === params.target.context).timeOrigin;
      const value = [
        { type: 'boolean', value: !!marker && params.expression.includes(JSON.stringify(marker)) },
        { type: 'number', value: timeOrigin },
      ];
      return { type: 'success', result: { type: 'array', value } };
    },
  };
  const link = {
    async send(method, params) {
      sent.push({ method, params });
      const context = tabContexts.get(params.tabId);
      if (method === 'unmark') {
        if (markers.get(context) === params.nonce) markers.delete(context);
        return undefined;
      }
      assert.equal(method, 'mark', `unexpected link command ${method}`);
      markers.set(context, params.nonce);
      // Newer add-ons return the marked document's URL and start time; 0.1.4 and older return nothing.
      const marked = contexts.find((c) => c.context === context);
      return link.markUrl ? { url: marked.url, timeOrigin: marked.timeOrigin } : undefined;
    },
  };
  const map = new FirefoxBidiMap(bidi, link);
  t.after(() => map.close());
  return { map, sent, emit, contexts, tabContexts, markers, bidi, link };
}

test('BiDi map: finds all three tabs including duplicate URLs, removes markers, caches and coalesces', async (t) => {
  const { map, sent, markers } = mappingFixture(t);
  assert.deepEqual(await Promise.all([map.get(11), map.get(22), map.get(33), map.get(33)]), ['a', 'b', 'c', 'c']);
  assert.equal(markers.size, 0);
  assert.equal(sent.filter((r) => r.method === 'mark').length, 3);
  assert.equal(sent.filter((r) => r.method === 'session.subscribe').length, 1);
  const count = sent.length;
  assert.equal(await map.get(33), 'c');
  assert.equal(sent.length, count, 'cache hit needs no extension or BiDi commands');
});

// A page in the marked tab can read the nonce and copy it into another tab it controls.
function spoofFixture(t, spoofContext, markUrl = true) {
  const fixture = mappingFixture(t);
  const send = fixture.link.send.bind(fixture.link);
  fixture.link.send = async (method, params) => {
    const r = await send(method, params);
    if (method === 'mark') fixture.markers.set(spoofContext, params.nonce);
    if (method === 'unmark') fixture.markers.delete(spoofContext);
    return r;
  };
  fixture.link.markUrl = markUrl;
  return fixture;
}

test('BiDi map: a copied nonce in a tab of another origin is not matched (the add-on reports the marked URL)', async (t) => {
  const { map, contexts } = spoofFixture(t, 'a'); // 'a' is listed first
  contexts[0].url = 'https://attacker.test/';
  assert.equal(await map.get(33), 'c');
});

test('BiDi map: the add-on URL and the BiDi URL may differ in path (history.pushState between reads)', async (t) => {
  const { map, link, contexts } = mappingFixture(t);
  link.markUrl = true;
  const send = link.send.bind(link);
  link.send = async (method, params) => {
    const r = await send(method, params);
    if (method === 'mark') contexts[2].url = 'https://example.test/same/next';
    return r;
  };
  assert.equal(await map.get(33), 'c');
});

test('BiDi map: with an older add-on (no URL, no start time) two contexts with the nonce are refused, not guessed', async (t) => {
  await assert.rejects(spoofFixture(t, 'a', false).map.get(33), /more than one Firefox context/);
  await assert.rejects(spoofFixture(t, 'b', false).map.get(33), /more than one Firefox context/);
});

test('BiDi map: a nonce copied into another tab of the same site is not matched (the document start time differs)', async (t) => {
  assert.equal(await spoofFixture(t, 'b').map.get(33), 'c'); // same URL as 'c'
});

test('BiDi map: a nonce moved from the agent tab into a user tab of the same site never maps that tab', async (t) => {
  const fixture = spoofFixture(t, 'b');
  const send = fixture.link.send.bind(fixture.link);
  fixture.link.send = async (method, params) => {
    const r = await send(method, params);
    if (method === 'mark') fixture.markers.delete('c'); // the page in the agent tab removes its own marker
    return r;
  };
  await assert.rejects(fixture.map.get(33), /No Firefox BiDi context found/);
});

test('BiDi map: a context already mapped to another tab is never matched for this tab', async (t) => {
  const { map, link, markers } = mappingFixture(t);
  assert.equal(await map.get(22), 'b');
  const send = link.send.bind(link);
  link.send = async (method, params) => {
    const r = await send(method, params);
    if (method === 'mark') markers.set('b', params.nonce);
    return r;
  };
  assert.equal(await map.get(33), 'c');
});

test('BiDi map over WebSocket: nonce distinguishes duplicate URLs and contextDestroyed invalidates the cache', async (t) => {
  const fixture = mappingFixture(t);
  const { bidi, socket, requests } = await fakeServer(t, ({ msg, reply }) => {
    void fixture.bidi.send(msg.method, msg.params).then(reply);
  });
  const map = new FirefoxBidiMap(bidi, fixture.link);
  t.after(() => map.close());
  assert.equal(await map.get(33), 'c');
  assert.equal(fixture.markers.size, 0);
  const count = requests.length;
  assert.equal(await map.get(33), 'c');
  assert.equal(requests.length, count);
  const destroyed = new Promise((resolve) => {
    const off = bidi.on('browsingContext.contextDestroyed', () => {
      off();
      resolve();
    });
  });
  socket.send(JSON.stringify({ type: 'event', method: 'browsingContext.contextDestroyed', params: { context: 'c' } }));
  await destroyed;
  assert.equal(await map.get(33), 'c');
  assert.equal(fixture.sent.filter((r) => r.method === 'mark').length, 2);
});

for (const event of ['browsingContext.contextDestroyed', 'browsingContext.navigationStarted', 'browsingContext.domContentLoaded']) {
  for (const context of ['a', 'other-tab-iframe']) {
    test(`BiDi map: ${event} in unrelated context ${context} does not interrupt a lookup`, async (t) => {
      const { map, link, emit, sent, markers } = mappingFixture(t);
      const send = link.send.bind(link);
      link.send = async (method, params) => {
        await send(method, params);
        emit(event, context);
      };
      assert.equal(await map.get(33), 'c');
      assert.equal(markers.size, 0);
      const count = sent.length;
      assert.equal(await map.get(33), 'c');
      assert.equal(sent.length, count, 'unrelated events do not prevent caching');
    });
  }

  test(`BiDi map: ${event} during marking invalidates the target before its context is known`, async (t) => {
    const { map, link, emit, markers, sent } = mappingFixture(t);
    const send = link.send.bind(link);
    link.send = async (method, params) => {
      await send(method, params);
      if (method === 'mark') emit(event, 'c');
    };
    await assert.rejects(map.get(33), /context changed/);
    assert.equal(markers.size, 0);
    link.send = send;
    assert.equal(await map.get(33), 'c');
    assert.equal(sent.filter((r) => r.method === 'mark').length, 2);
  });

  test(`BiDi map: ${event} clears the affected context`, async (t) => {
    const { map, emit, sent } = mappingFixture(t);
    await map.get(22);
    await map.get(33);
    emit(event, 'c');
    const count = sent.length;
    assert.equal(await map.get(22), 'b');
    assert.equal(sent.length, count, 'unaffected context stays cached');
    assert.equal(await map.get(33), 'c');
    assert.equal(sent.filter((r) => r.method === 'mark').length, 3);
  });
}

test('BiDi map: remaps to a new context and cleans up an unsuccessful search', async (t) => {
  const { map, emit, contexts, tabContexts, markers, sent } = mappingFixture(t);
  await map.get(33);
  emit('browsingContext.contextDestroyed', 'c');
  contexts[2] = { context: 'replacement', url: contexts[2].url };
  tabContexts.set(33, 'replacement');
  assert.equal(await map.get(33), 'replacement');
  await assert.rejects(map.get(99), /No Firefox BiDi context found/);
  assert.equal(markers.size, 0);
  assert.equal(sent.at(-1).method, 'unmark');
});

test('BiDi map: navigation during a lookup cannot populate the cache', async (t) => {
  const { map, bidi, emit, sent, markers } = mappingFixture(t);
  const send = bidi.send.bind(bidi);
  let interrupt = true;
  bidi.send = async (method, params) => {
    const result = await send(method, params);
    if (interrupt && method === 'script.evaluate' && result.result.value[0].value) {
      interrupt = false;
      emit('browsingContext.domContentLoaded', params.target.context);
    }
    return result;
  };
  await assert.rejects(map.get(33), /context changed/);
  assert.equal(markers.size, 0);
  assert.equal(await map.get(33), 'c');
  assert.equal(sent.filter((r) => r.method === 'mark').length, 2);
});

test('BiDi map: transport close clears the cache and disables lookups', async (t) => {
  const { map, emit } = mappingFixture(t);
  await map.get(33);
  emit('close');
  await assert.rejects(map.get(33), /tab map closed/);
});

for (const event of ['browsingContext.contextDestroyed', 'browsingContext.navigationStarted', 'browsingContext.domContentLoaded', 'close']) {
  test(`BiDi map: ${event} while awaiting cleanup rejects the lookup without caching`, async (t) => {
    const { map, link, emit, markers, sent } = mappingFixture(t);
    const cleaning = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    const send = link.send.bind(link);
    link.send = async (method, params) => {
      if (method === 'unmark') {
        cleaning.resolve();
        await release.promise;
      }
      return send(method, params);
    };
    const pending = map.get(33);
    const rejected = assert.rejects(pending, /context changed|tab map closed/);
    await cleaning.promise;
    const coalesced = map.get(33);
    emit(event, 'c');
    release.resolve();
    await rejected;
    assert.equal(coalesced, pending, 'a lookup during cleanup must wait for final validation');
    assert.equal(markers.size, 0);
    if (event === 'close') {
      await assert.rejects(map.get(33), /tab map closed/);
    } else {
      assert.equal(await map.get(33), 'c');
      assert.equal(sent.filter((r) => r.method === 'mark').length, 2);
    }
  });
}

test('Firefox launch: parses the announced random BiDi port', () => {
  assert.equal(firefoxBidiPort('WebDriver BiDi listening on ws://127.0.0.1:49123'), 49123);
  assert.equal(firefoxBidiPort('WebDriver BiDi listening on ws://localhost:56789/'), 56789);
  assert.equal(firefoxBidiPort('other Firefox output'), undefined);
  assert.throws(() => firefoxBidiPort('WebDriver BiDi listening on ws://127.0.0.1:0'), /Invalid Firefox BiDi port/);
});

test('Firefox launch: missing add-on fails with BBM_FIREFOX_XPI guidance before starting Firefox', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bbm-launch-missing-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spawnMock = t.mock.fn(() => {
    throw new Error('Firefox must not be spawned without an add-on');
  });
  const logs = [];
  await assert.rejects(startFirefox({ dir, dist: join(dir, 'missing-dist'), xpi: '', spawn: spawnMock, log: (line) => logs.push(line) }), (error) => {
    assert.match(error.message, /add-on.*BBM_FIREFOX_XPI/);
    assert.equal(error.message.split('\n').length, 1);
    return true;
  });
  assert.equal(spawnMock.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dir), [], 'no throwaway profile is created');
  assert.deepEqual(logs, []);
});

for (const archive of [false, true]) {
  test(`Firefox launch: shared setup installs ${archive ? 'an XPI' : 'dist'}, pairs via options and cleans up (fake process)`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bbm-launch-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (!archive) mkdirSync(join(dir, 'dist'));
    const oldSystemAccess = process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS;
    process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = '1';
    t.after(() => {
      if (oldSystemAccess === undefined) delete process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS;
      else process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = oldSystemAccess;
    });
    let spawned;
    const lifecycle = [];
    const ff = Object.assign(new EventEmitter(), {
      pid: 12345,
      exitCode: null,
      signalCode: null,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {
        lifecycle.push('kill');
        this.signalCode = 'SIGTERM';
        queueMicrotask(() => this.emit('exit', null, 'SIGTERM'));
        return true;
      },
    });
    const spawnMock = t.mock.fn((command, args, options) => {
      spawned = { command, args, options };
      queueMicrotask(() => {
        ff.stderr.write('WebDriver BiDi listening on ws://127.');
        ff.stderr.write('0.0.1:49123\n');
      });
      return ff;
    });
    const sent = [];
    const closeListeners = new Set();
    const bidi = {
      closed: false,
      onClose(fn) {
        closeListeners.add(fn);
        return () => closeListeners.delete(fn);
      },
      close() {
        this.closed = true;
        for (const fn of closeListeners) fn();
      },
      async send(method, params) {
        sent.push({ method, params });
        if (method === 'webExtension.install') return { extension: 'bopbop@bopbop.dev' };
        if (method === 'browsingContext.getTree') return { contexts: [{ context: 'options', url: 'about:blank', children: [] }] };
        if (method === 'browsingContext.navigate') return { navigation: 'nav', url: params.url };
        assert.equal(method, 'session.end');
        lifecycle.push('session.end');
        return {};
      },
    };
    t.mock.method(FirefoxBidi, 'connect', async (port) => {
      assert.equal(port, 49123);
      return bidi;
    });
    const logs = [];
    const token = 'server-relay-token-1234567890+#&';
    let paired = false;
    const browser = await launchFirefox(
      token,
      async () => {
        paired = true;
      },
      {
        dir,
        firefox: '/fake/firefox',
        spawn: spawnMock,
        headless: true,
        dist: join(dir, 'dist'),
        xpi: archive ? join(dir, 'signed.xpi') : '',
        log: (line) => logs.push(line),
      },
    );
    t.after(() => browser.close());
    assert.equal(spawned.command, '/fake/firefox');
    assert.ok(spawned.args.includes('--remote-debugging-port=0'));
    assert.ok(spawned.args.includes('--headless'));
    assert.ok(spawned.args.includes('--no-remote'));
    assert.equal(spawned.options.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS, undefined);
    // a Firefox that restarts itself (update, profile migration) drops --headless but keeps the environment
    assert.equal(spawned.options.env.MOZ_HEADLESS, '1');
    const prefs = readFileSync(join(browser.profile, 'user.js'), 'utf8');
    assert.ok(prefs.includes('user_pref("dom.file.createInChild", true);'));
    assert.ok(prefs.includes('user_pref("dom.successive_dialog_time_limit", 0);'));
    assert.ok(prefs.includes('user_pref("app.update.disabledForTesting", true);'));
    // agent tabs are background tabs: launched mode turns off background timer throttling
    assert.ok(prefs.includes('user_pref("dom.min_background_timeout_value", 4);'));
    assert.ok(prefs.includes('user_pref("dom.min_background_timeout_value_without_budget_throttling", 4);'));
    assert.ok(prefs.includes('user_pref("dom.timeout.enable_budget_timer_throttling", false);'));
    assert.ok(prefs.includes(browser.uuid));
    assert.deepEqual(sent[0].params.extensionData, { type: archive ? 'archivePath' : 'path', path: join(dir, archive ? 'signed.xpi' : 'dist') });
    // pairing without system access: the token is in the add-on's storage file before launch, read via the JSON backend
    const stored = JSON.parse(readFileSync(join(browser.profile, 'browser-extension-data', 'bopbop@bopbop.dev', 'storage.js'), 'utf8'));
    assert.deepEqual(stored, { token, tokenSource: 'manual' });
    assert.ok(prefs.includes('user_pref("extensions.webextensions.ExtensionStorageIDB.enabled", false);'));
    assert.ok(!sent.some((r) => r.method === 'browsingContext.navigate' || r.method === 'script.evaluate' || r.params['moz:scope']));
    assert.equal(
      logs.some((line) => line.includes(token)),
      false,
    );
    assert.equal(paired, true);
    assert.ok(existsSync(browser.profile));
    if (archive) {
      bidi.close();
      assert.equal(ff.signalCode, 'SIGTERM', 'a lost BiDi connection immediately kills Firefox');
    }
    await browser.close();
    assert.ok(!lifecycle.includes('session.end'), 'no session.end after the process is gone');
    assert.equal(bidi.closed, true);
    assert.equal(ff.signalCode, 'SIGTERM');
    assert.equal(existsSync(browser.profile), false);
  });
}

for (const trigger of ['BiDi close', 'BiDi close with graceful exit', 'close()', 'process exit']) {
  test(`Firefox launch: ${trigger} enforces process termination`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bbm-launch-stubborn-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const signals = [],
      sent = [],
      listeners = new Set();
    const ff = Object.assign(new EventEmitter(), {
      pid: 12345,
      exitCode: null,
      signalCode: null,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill(signal = 'SIGTERM') {
        signals.push(signal);
        return true;
      },
    });
    const exit = () => {
      if (ff.signalCode !== null) return;
      ff.signalCode = signals.at(-1);
      ff.emit('exit', null, ff.signalCode);
    };
    const spawnMock = t.mock.fn(() => {
      queueMicrotask(() => ff.stderr.write('WebDriver BiDi listening on ws://127.0.0.1:49123\n'));
      return ff;
    });
    const bidi = {
      closed: false,
      onClose(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      close() {
        if (this.closed) return;
        this.closed = true;
        for (const fn of listeners) fn();
      },
      async send(method) {
        sent.push(method);
        return { extension: 'fake' };
      },
    };
    t.mock.method(FirefoxBidi, 'connect', async () => bidi);
    const beforeExit = new Set(process.listeners('exit'));
    const browser = await startFirefox({ dir, xpi: join(dir, 'fake.xpi'), firefox: '/fake/firefox', spawn: spawnMock, log() {} });
    t.after(async () => {
      exit();
      await browser.close();
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    if (trigger === 'process exit') {
      const hook = process.listeners('exit').find((fn) => !beforeExit.has(fn));
      assert.ok(hook);
      hook(); // Do not emit exit on the actual test runner.
      assert.deepEqual(signals, ['SIGKILL']);
      exit();
    } else {
      let closed = false;
      let closing;
      if (trigger.startsWith('BiDi close')) bidi.close();
      else
        closing = browser.close().then(() => {
          closed = true;
        });
      assert.deepEqual(signals, ['SIGTERM'], 'one graceful termination attempt');
      await Promise.resolve();
      assert.ok(!sent.includes('session.end'), 'session.end must not race process termination');
      t.mock.timers.tick(999);
      assert.deepEqual(signals, ['SIGTERM']);
      if (trigger === 'BiDi close with graceful exit') exit();
      t.mock.timers.tick(1);
      assert.deepEqual(signals, trigger === 'BiDi close with graceful exit' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
      closing ||= browser.close().then(() => {
        closed = true;
      });
      assert.equal(closed, false, 'close waits for the exit event even after SIGKILL');
      exit();
      await closing;
      const count = signals.length;
      t.mock.timers.tick(1000);
      assert.equal(signals.length, count, 'no further signals after process exit');
    }
    await browser.close();
    t.mock.timers.tick(1000);
    assert.ok(!sent.includes('session.end'));
    assert.equal(existsSync(browser.profile), false);
    assert.equal(process.listeners('exit').filter((fn) => !beforeExit.has(fn)).length, 0);
  });
}

test('BiDi: a call past its deadline sends no input or page code; releasing input and reading still go out', async (t) => {
  const { runCall } = await import('../../src/call.ts');
  const { bidi, requests } = await fakeServer(t, ({ reply }) => reply({}));
  await runCall({ expired: true }, async () => {
    await assert.rejects(bidi.send('input.performActions', { context: 'c', actions: [] }), /stopped before .*input\.performActions.*passed its deadline/);
    await assert.rejects(bidi.send('script.evaluate', { target: { context: 'c' }, expression: '1', awaitPromise: false }), /passed its deadline/);
    await assert.rejects(bidi.send('browsingContext.navigate', { context: 'c', url: 'about:blank' }), /passed its deadline/);
    await bidi.send('input.releaseActions', { context: 'c' });
    await bidi.send('browsingContext.getTree', {});
  });
  const after = requests.filter((r) => r.method !== 'session.new' && r.method !== 'session.subscribe').map((r) => r.method);
  assert.deepEqual(after, ['input.releaseActions', 'browsingContext.getTree']);
});
