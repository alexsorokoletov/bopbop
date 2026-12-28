// L012: a click that changes nothing must not report plain success.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../../fixtures/server.mjs';
import { launchChromium } from '../../src/cdp/browser.ts';
import { Controller } from '../../src/controller.ts';

let srv, browser, c;
before(async () => {
  srv = await startServer({ port: 0 });
  browser = await launchChromium({});
  c = new Controller(browser);
  await c.init();
});
after(async () => {
  await browser?.close();
  await srv?.close();
});

test('a button that ignores the mouse is activated from the keyboard, and says so', async () => {
  await c.navigate(`${srv.base}/no-effect/`);
  const r = await c.act([{ click: 'text=Delete' }]);
  assert.match(r.text, /activated with Enter/);
  assert.equal(await c.evaluate({ expression: '!!document.getElementById("hub")', diff: false }), 'false');
});

test('a dead button reports no effect instead of plain success', async () => {
  await c.navigate(`${srv.base}/no-effect/`);
  const r = await c.act([{ click: 'text=Does nothing' }], { snapshot: 'none' });
  assert.match(r.text, /⚠ no effect/);
  assert.doesNotMatch(r.text, /Does nothing ✓/);
});

test('a working button is a plain ✓', async () => {
  await c.navigate(`${srv.base}/no-effect/`);
  const r = await c.act([{ click: 'text=Save' }], { snapshot: 'none' });
  assert.match(r.text, /Save ✓/);
  assert.doesNotMatch(r.text, /no effect|keyboard/);
});

test('an unconfirmed click on a frame submit button is not repeated by mouse or keyboard', async () => {
  await c.navigate(`${srv.base}/no-effect/`);
  await c.evaluate({
    expression: `new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.srcdoc = \`<form><button>Send order</button></form>
        <script>
          window.counts = { clicks: 0, enters: 0 };
          for (const type of ['pointerdown', 'mousedown'])
            window.addEventListener(type, (event) => event.stopImmediatePropagation(), true);
          document.querySelector('button').onclick = (event) => {
            if (event.detail) counts.clicks++;
            event.preventDefault();
          };
          window.onkeydown = (event) => { if (event.key === 'Enter') counts.enters++; };
        </script>\`;
      frame.onload = () => resolve(true);
      document.body.prepend(frame);
    })`,
    diff: false,
  });
  const snap = await c.snapshot();
  const button = /button "Send order" \[(f\d+e\d+)\]/.exec(snap);
  assert.ok(button, snap);
  const r = await c.act([{ click: button[1] }], { snapshot: 'none' });
  assert.ok(r.ok, r.text);
  const counts = JSON.parse(await c.evaluate({ expression: 'document.querySelector("iframe").contentWindow.counts', diff: false }));
  assert.deepEqual(counts, { clicks: 1, enters: 0 }, r.text);
  assert.match(r.text, /click sent but not confirmed; take a new snapshot/);
  assert.doesNotMatch(r.text, /✓/);
});

test('a frame link that replaces its document does not warn about the click', async (t) => {
  await c.navigate(`${srv.base}/no-effect/`);
  await c.evaluate({
    expression: `new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<a href="/login-form/">Open login</a>';
      frame.onload = () => {
        window.frameLoaded = new Promise((loaded) => {
          frame.onload = () => loaded(frame.contentWindow.location.pathname);
        });
        resolve(true);
      };
      document.body.prepend(frame);
    })`,
    diff: false,
  });
  const snap = await c.snapshot();
  const link = /link "Open login" \[(f\d+e\d+)\]/.exec(snap);
  assert.ok(link, snap);
  const tab = await c.tab();
  const call = tab.call.bind(tab);
  let pathAtRead;
  t.mock.method(tab, 'call', async (fid, method, ...args) => {
    // Chrome can read the observer before the new document loads.
    if (method === 'hitResult') pathAtRead = await tab.evaluate('window.frameLoaded');
    return call(fid, method, ...args);
  });
  const r = await c.act([{ click: link[1] }], { snapshot: 'none' });
  assert.ok(r.ok, r.text);
  assert.equal(pathAtRead, '/login-form/');
  assert.doesNotMatch(r.text, /not confirmed/);
});
