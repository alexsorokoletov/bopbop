// Firefox controller: a call past its deadline stops, multi-select keeps every value, element screenshots
// report viewport coordinates after the scroll, the launched add-on is found in the npm package. In-memory add-on
// link: no Firefox needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FirefoxController } from '../../src/firefox/controller.ts';
import { runCall } from '../../src/call.ts';
import { firefoxAddonDir } from '../../src/firefox/launch.ts';

// a 1x1 JPEG
const JPEG_1x1 = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f002a9fffd9',
  'hex',
).toString('base64');

function fakeLink({ info = { tag: 'input', type: 'text' } } = {}) {
  const calls = [];
  let scrollY = 0;
  const link = {
    calls,
    on: () => () => {},
    onClose: () => () => {},
    async send(method, p = {}) {
      calls.push({ method, ...p });
      if (method === 'tabs.create') return { tabId: 7, url: 'about:blank', title: '' };
      if (method === 'viewport') return { w: 1000, h: 800, sx: 0, sy: scrollY, dpr: 1 };
      if (method === 'screenshot') return { data: JPEG_1x1 };
      if (method !== 'call') return null;
      if (p.fn === 'info') return info;
      if (p.fn === 'setValue') return { value: p.args[1] };
      if (p.fn === 'point') {
        scrollY = 1000; // the element was below the fold: point scrolls it into view
        return { x: 50, y: 250, covered: null };
      }
      if (p.fn === 'rect') return { x: 40, y: 200, w: 100, h: 30 };
      if (p.fn === 'snapshot') return { lines: [{ d: 0, t: 'frame' }], frames: [] };
      return null;
    },
  };
  return link;
}

async function controller(opts) {
  const link = fakeLink(opts);
  const c = new FirefoxController(link);
  await c.newTab();
  return { c, link };
}

test('a call that passes its deadline during a wait step does not run the next click', async () => {
  const { c, link } = await controller();
  const state = { expired: false };
  setTimeout(() => (state.expired = true), 50);
  const r = await runCall(state, () => c.act([{ wait: 200 }, { click: 'e1' }], { snapshot: 'none' }));
  assert.equal(r.ok, false);
  assert.match(r.text, /2\. click e1 ✗ stopped before step 2 \(click e1\): this call passed its deadline/);
  assert.equal(link.calls.filter((x) => x.fn === 'click' || x.fn === 'clickXY').length, 0, 'no click reached the page');
});

test('a call past its deadline does not navigate', async () => {
  const { c, link } = await controller();
  const before = link.calls.length;
  await assert.rejects(
    runCall({ expired: true }, () => c.navigate('http://127.0.0.1:1/next')),
    /stopped before navigating to http:\/\/127\.0\.0\.1:1\/next: this call passed its deadline/,
  );
  assert.equal(link.calls.slice(before).filter((x) => x.method === 'navigate').length, 0);
});

test('select with several values passes all of them to a native multi-select', async () => {
  const { c, link } = await controller({
    info: { tag: 'select', multiple: true },
  });
  const r = await c.act([{ select: 'e1', values: ['a', 'b'] }], {
    snapshot: 'none',
  });
  assert.equal(r.ok, true, r.text);
  const set = link.calls.find((x) => x.fn === 'setValue');
  assert.deepEqual(set.args, ['e1', ['a', 'b']]);
});

test('select with one value still passes a single string', async () => {
  const { c, link } = await controller({ info: { tag: 'select' } });
  await c.act([{ select: 'e1', value: 'a' }], { snapshot: 'none' });
  assert.deepEqual(link.calls.find((x) => x.fn === 'setValue').args, ['e1', 'a']);
});

test('screenshot of an element that had to scroll into view reports viewport coordinates after the scroll', async () => {
  const { c } = await controller();
  const s = await c.screenshot({ ref: 'e1' });
  assert.deepEqual(s.area, {
    x: 40,
    y: 200,
    width: 100,
    height: 30,
    page: false,
  });
});

test('launch mode finds the add-on in the npm package first, then in the source checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'bbm-ff-addon-'));
  const packaged = join(root, 'npm', 'firefox-extension');
  const checkout = join(root, 'checkout', 'dist');
  const addon = (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), '{}');
  };
  assert.equal(firefoxAddonDir([packaged, checkout]), undefined, 'neither has a manifest');
  addon(checkout);
  assert.equal(firefoxAddonDir([packaged, checkout]), checkout);
  addon(packaged);
  assert.equal(firefoxAddonDir([packaged, checkout]), packaged);
});

test('the default add-on location resolves from the source checkout when the add-on is built', () => {
  const dir = firefoxAddonDir();
  if (dir) assert.match(dir, /firefox-extension/);
});

test('prompt text set for one site is never written into a page of another site', async () => {
  const link = fakeLink();
  let origin = 'http://127.0.0.1:1111';
  const send = link.send.bind(link);
  link.send = (method, p) => (method === 'call' && p.fn === 'origin' ? (link.calls.push({ method, ...p }), origin) : send(method, p));
  const c = new FirefoxController(link);
  await c.newTab();
  const policies = () => link.calls.filter((x) => x.fn === 'setDialogPolicy').map((x) => x.args[0]);
  await c.act([{ dialog: 'accept', text: 'site-a answer' }, { click: 'e1' }], {
    snapshot: 'none',
  });
  assert.equal(policies().at(-1).text, 'site-a answer', 'the site the answer was set on gets it');
  origin = 'http://127.0.0.1:2222';
  await c.act([{ click: 'e1' }], { snapshot: 'none' });
  assert.equal(policies().at(-1).text, undefined, 'another site never gets it');
  assert.equal(policies().at(-1).accept, true, 'the accept policy still applies');
  origin = 'http://127.0.0.1:1111';
  await c.act([{ click: 'e1' }], { snapshot: 'none' });
  assert.equal(policies().at(-1).text, undefined, 'after leaving the site the answer is gone');
  assert.ok(
    policies().every((p) => !('origin' in p)),
    'the origin stays in the server',
  );
});

// wraps the fake link: handle(method, params) returns undefined to fall through to the default answers
function wrap(link, handle) {
  const send = link.send.bind(link);
  link.send = async (method, p = {}) => {
    const r = await handle(method, p);
    if (r !== undefined) {
      link.calls.push({ method, ...p });
      return r;
    }
    return send(method, p);
  };
  return link;
}
const lastPolicy = (link, frameId) => link.calls.filter((x) => x.fn === 'setDialogPolicy' && (frameId === undefined || x.frameId === frameId)).at(-1)?.args[0];

test('dialog text goes only to a frame of the site it was set on, not to a cross-site iframe', async () => {
  const origins = { 0: 'http://127.0.0.1:1111', 5: 'http://127.0.0.1:2222' };
  const link = wrap(fakeLink(), (m, p) => (m === 'call' && p.fn === 'origin' ? origins[p.frameId] : undefined));
  const c = new FirefoxController(link);
  await c.newTab();
  const tab = await c.tab();
  await c.act([{ dialog: 'accept', text: 'site-a answer' }], { snapshot: 'none' });
  await tab.withDialogs(5, async () => {});
  assert.equal(lastPolicy(link, 5).text, undefined, 'the cross-site iframe never gets the text');
  await tab.withDialogs(0, async () => {});
  assert.equal(lastPolicy(link, 0).text, 'site-a answer', 'the main page of that site still does');
});

test('dialog text fails closed: no text when the origin cannot be read or is opaque', async () => {
  const run = async (originAtSet, originAtUse) => {
    let origin = originAtSet;
    const link = wrap(fakeLink(), (m, p) => {
      if (m !== 'call' || p.fn !== 'origin') return undefined;
      if (origin instanceof Error) throw origin;
      return origin;
    });
    const c = new FirefoxController(link);
    await c.newTab();
    const tab = await c.tab();
    await c.act([{ dialog: 'accept', text: 'secret' }], { snapshot: 'none' });
    origin = originAtUse;
    await tab.withDialogs(0, async () => {});
    return lastPolicy(link, 0);
  };
  const ok = 'http://127.0.0.1:1111';
  assert.equal((await run(ok, ok)).text, 'secret', 'control: a readable, equal origin gets the text');
  assert.equal((await run(new Error('no frame'), ok)).text, undefined, 'lookup fails when the text is set');
  assert.equal((await run(ok, new Error('no frame'))).text, undefined, 'lookup fails when the text is used');
  assert.equal((await run('null', 'null')).text, undefined, 'opaque origin');
  assert.equal((await run(ok, ok)).accept, true);
  assert.equal((await run(new Error('x'), ok)).accept, true, 'accept still applies');
});

test('a locator in an iframe makes that frame the keyboard frame for the next press', async () => {
  const link = wrap(fakeLink(), (m, p) => (m === 'call' && p.fn === 'locate' ? (p.frameId === 5 ? { ref: 'f1e2' } : { ref: null }) : undefined));
  const c = new FirefoxController(link);
  await c.newTab();
  const tab = await c.tab();
  tab.prefixFor(5);
  const r = await c.act([{ type: 'css=input', text: 'x' }, { press: 'Enter' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  const press = link.calls.filter((x) => x.fn === 'press').at(-1);
  assert.equal(press.frameId, 5, 'Enter goes to the iframe the text went to');
});

test('typing an empty text clears the old value', async () => {
  const link = fakeLink();
  const c = new FirefoxController(link);
  await c.newTab();
  const r = await c.act([{ type: 'e1', text: '' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.ok(
    link.calls.some((x) => x.fn === 'setValue' && x.args[0] === 'e1' && x.args[1] === ''),
    'the field is emptied',
  );
});

test('a new tab whose call passed its deadline does not become the current tab', async () => {
  const link = wrap(fakeLink(), async (m) => {
    if (m !== 'tabs.create') return undefined;
    await new Promise((r) => setTimeout(r, 80));
    return { tabId: 9, url: 'about:blank', title: '' };
  });
  const c = new FirefoxController(link);
  const before = c.current;
  const state = { expired: false };
  setTimeout(() => (state.expired = true), 20);
  await assert.rejects(
    runCall(state, () => c.newTab('http://127.0.0.1:1111/')),
    /passed its deadline/,
  );
  assert.equal(c.current, before, 'the current tab did not move');
});

test('click modifiers reach the synthetic click', async () => {
  const link = fakeLink();
  const c = new FirefoxController(link);
  await c.newTab();
  const r = await c.act([{ click: 'e1', modifiers: ['Shift', 'Meta'] }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  const click = link.calls.filter((x) => x.fn === 'click').at(-1);
  assert.deepEqual(click.args[1], { shiftKey: true, ctrlKey: false, altKey: false, metaKey: true });
});

test('the Firefox executable is found per platform, and FIREFOX wins', async () => {
  const { firefoxExecutable } = await import('../../src/firefox/launch.ts');
  const none = () => false;
  assert.equal(firefoxExecutable({ env: { FIREFOX: '/opt/ff/firefox' }, platform: 'linux', exists: none, onPath: () => null }), '/opt/ff/firefox');
  assert.equal(
    firefoxExecutable({ env: {}, platform: 'darwin', exists: (p) => p === '/Applications/Firefox.app/Contents/MacOS/firefox', onPath: () => null }),
    '/Applications/Firefox.app/Contents/MacOS/firefox',
  );
  assert.equal(
    firefoxExecutable({ env: {}, platform: 'linux', exists: none, onPath: (n) => (n === 'firefox' ? '/usr/bin/firefox' : null) }),
    '/usr/bin/firefox',
  );
  const win = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
  assert.equal(firefoxExecutable({ env: { ProgramFiles: 'C:\\Program Files' }, platform: 'win32', exists: (p) => p === win, onPath: () => null }), win);
  assert.equal(
    firefoxExecutable({ env: {}, platform: 'win32', exists: none, onPath: (n) => (n === 'firefox.exe' ? 'D:\\ff\\firefox.exe' : null) }),
    'D:\\ff\\firefox.exe',
  );
  assert.throws(() => firefoxExecutable({ env: {}, platform: 'linux', exists: none, onPath: () => null }), /Firefox not found.*FIREFOX/);
});

// A page call answers when its own wait ends: the link deadline must outlast the wait the agent asked for.
function timedLink() {
  const link = fakeLink();
  const send = link.send.bind(link);
  link.deadlines = [];
  link.send = (method, p, timeoutMs) => {
    if (method === 'call' && p.fn === 'waitFor') {
      link.deadlines.push(timeoutMs);
      link.calls.push({ method, ...p });
      return Promise.resolve({ ok: true, ms: 5 });
    }
    if (method === 'tabs.list') return Promise.resolve([{ tabId: 7, url: 'http://127.0.0.1:1/done' }]);
    return send(method, p);
  };
  return link;
}

test('a wait longer than 30 s gives the page call a deadline past the wait (wait tool and wait_for step)', async () => {
  const link = timedLink();
  const c = new FirefoxController(link);
  await c.newTab();
  await c.wait({ text: 'Done', timeout: 60000 });
  assert.ok(link.deadlines.at(-1) > 60000, `deadline ${link.deadlines.at(-1)}`);
  const r = await c.act([{ wait_for: 'Done', timeout: 45000 }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.ok(link.deadlines.at(-1) > 45000, `deadline ${link.deadlines.at(-1)}`);
});

test('a wait for a URL and a text checks the text after the URL matches, then gives the snapshot', async () => {
  const link = timedLink();
  const c = new FirefoxController(link);
  await c.newTab();
  const out = await c.wait({ url: 'http://127.0.0.1:1/*', text: 'Welcome', timeout: 5000, snapshot: true });
  const waited = link.calls.filter((x) => x.fn === 'waitFor');
  assert.equal(waited.length, 1, 'the text is checked too');
  assert.equal(waited[0].args[0].text, 'Welcome');
  assert.ok(waited[0].args[0].timeout <= 5000, 'with the time that is left');
  assert.match(out, /url http:\/\/127\.0\.0\.1:1\/done/);
  assert.ok(
    link.calls.some((x) => x.fn === 'snapshot'),
    'the snapshot was asked for',
  );
});

test('a synthetic double click sends the second click as a double click', async () => {
  const { c, link } = await controller();
  await c.act([{ click: 'e1', count: 2 }], { snapshot: 'none' });
  const clicks = link.calls.filter((x) => x.fn === 'click' && x.ns === '__bbmSynth').map((x) => x.args);
  assert.equal(clicks.length, 2);
  assert.deepEqual(clicks[0], ['e1']);
  assert.deepEqual(clicks[1], ['e1', {}, 2]);
});

test('a call past its deadline sends no page-changing command over the add-on link; reads and cleanup still go out', async () => {
  const { EventEmitter } = await import('node:events');
  const { FirefoxLink } = await import('../../src/firefox/relay.ts');
  const ws = Object.assign(new EventEmitter(), {
    sent: [],
    send(d) {
      this.sent.push(JSON.parse(d));
    },
    close() {},
  });
  const link = new FirefoxLink(ws, 'firefox test');
  await runCall({ expired: true }, async () => {
    await assert.rejects(
      link.send('call', { tabId: 7, frameId: 0, ns: '__bbmSynth', fn: 'click', args: ['e1'] }),
      /stopped before .*click.*passed its deadline/,
    );
    await assert.rejects(link.send('navigate', { tabId: 7, url: 'about:blank' }), /stopped before .*navigate.*passed its deadline/);
    await assert.rejects(link.send('tabs.create', { url: 'about:blank' }), /passed its deadline/);
    void link.send('call', { tabId: 7, frameId: 0, ns: '__bbmSynth', fn: 'takeDialogLog', args: [] }).catch(() => {});
    void link.send('unmark', { tabId: 7 }).catch(() => {});
    void link.send('ov', { tabId: 7, msg: { state: 'idle' } }).catch(() => {});
  });
  assert.deepEqual(
    ws.sent.map((m) => m.params.fn ?? m.method),
    ['takeDialogLog', 'unmark', 'ov'],
    'only the cleanup went out',
  );
});

test('a click whose element lookup ends after the deadline sends no click', async () => {
  const { EventEmitter } = await import('node:events');
  const { FirefoxLink } = await import('../../src/firefox/relay.ts');
  const state = { expired: false };
  const ws = Object.assign(new EventEmitter(), {
    sent: [],
    send(d) {
      const m = JSON.parse(d);
      this.sent.push(m);
      let result = null;
      if (m.method === 'tabs.create') result = { tabId: 7, url: 'about:blank', title: '' };
      if (m.method === 'call' && m.params.fn === 'locate') {
        state.expired = true; // the lookup answers after the deadline
        result = { ref: 'e1' };
      }
      setImmediate(() => this.emit('message', JSON.stringify({ id: m.id, result })));
    },
    close() {},
  });
  const c = new FirefoxController(new FirefoxLink(ws, 'firefox test'));
  await c.newTab();
  const r = await runCall(state, () => c.act([{ click: 'css=button' }], { snapshot: 'none' }));
  assert.equal(r.ok, false);
  assert.match(r.text, /passed its deadline/);
  assert.ok(ws.sent.some((m) => m.params?.fn === 'locate'));
  assert.equal(ws.sent.filter((m) => m.params?.fn === 'click' || m.params?.fn === 'clickXY').length, 0, 'no click reached the page');
});

test('after a navigation a press without ref goes to the main frame, not the old iframe', async () => {
  const { c, link } = await controller();
  const tab = await c.tab();
  const prefix = tab.prefixFor(5); // an iframe of the old document
  await c.act([{ click: `${prefix}e2` }], { snapshot: 'none' });
  await c.act([{ navigate: 'http://127.0.0.1:1/next' }], { snapshot: 'none' });
  link.calls.length = 0;
  await c.act([{ press: 'Enter' }], { snapshot: 'none' });
  const presses = link.calls.filter((x) => x.fn === 'press');
  assert.equal(presses.length, 1);
  assert.equal(presses[0].frameId, 0);
});

test('a URL wait with a query string matches the literal "?"', async () => {
  const link = fakeLink();
  const send = link.send.bind(link);
  link.send = (method, p, ms) => (method === 'tabs.list' ? Promise.resolve([{ tabId: 7, url: 'http://127.0.0.1:1/search?q=hello' }]) : send(method, p, ms));
  const c = new FirefoxController(link);
  await c.newTab();
  const out = await c.wait({ url: 'http://127.0.0.1:1/search?q=*', timeout: 500 });
  assert.match(out, /url http:\/\/127\.0\.0\.1:1\/search\?q=hello/);
});

test('a top-level navigation the page starts (form submit, iframe link) resets the keyboard frame', async () => {
  const listeners = [];
  const link = fakeLink();
  link.on = (fn) => (listeners.push(fn), () => {});
  const c = new FirefoxController(link);
  await c.newTab();
  const tab = await c.tab();
  tab.lastKeyFrame = 9;
  for (const fn of listeners) fn({ event: 'navigated', tabId: 7 });
  assert.equal(tab.lastKeyFrame, null);
  await c.act([{ press: 'Enter' }], { snapshot: 'none' });
  assert.equal(link.calls.filter((x) => x.fn === 'press').at(-1).frameId, 0, 'the key goes to the new document');
});
