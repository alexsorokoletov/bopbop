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
