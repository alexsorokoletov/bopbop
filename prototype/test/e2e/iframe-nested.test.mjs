// Frames 4 levels deep (same origin, other origin twice, sandboxed srcdoc): refs reach the deepest frame and
// input works there, in plain CDP mode and over the extension relay.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startServer } from '../../../fixtures/server.mjs';
import { launchChromium } from '../../src/cdp/browser.ts';
import { startRelay } from '../../src/relay.ts';
import { Controller } from '../../src/controller.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

let srv;
const modes = {};
before(async () => {
  srv = await startServer({ port: 0 });
  const plain = await launchChromium({});
  modes.cdp = { browser: plain, c: new Controller(plain) };
  const token = randomBytes(16).toString('hex');
  const relay = startRelay({ port: 9388, token, timeoutMs: 30000, log: () => {} });
  const chromium = await launchWithExtension({ token, port: 9388 });
  const ext = await relay;
  modes.extension = { browser: ext, chromium, c: new Controller(ext, { front: false }) };
  for (const m of Object.values(modes)) await m.c.init();
});
after(async () => {
  for (const m of Object.values(modes)) {
    await m.browser?.close().catch(() => {});
    await m.chromium?.close();
  }
  await srv?.close();
});

for (const mode of ['cdp', 'extension']) {
  test(`${mode}: the button 4 frames deep has a ref and takes a click and typing`, async () => {
    const { c } = modes[mode];
    const s = await c.navigate(`${srv.base}/iframe-nested/`);
    for (const level of ['Level 1', 'Level 2', 'Level 3', 'Level 4 (sandboxed)']) assert.match(s, new RegExp(level.replace(/[()]/g, '\\$&')));
    const btn = /button "Deep button" \[(f\d+e\d+)\]/.exec(s);
    assert.ok(btn, s);
    const field = /textbox "Deep field" \[(f\d+e\d+)\]/.exec(s);
    assert.ok(field, s);
    const r = await c.act([{ click: btn[1] }, { type: field[1], text: 'deep text' }]);
    assert.ok(r.ok, r.text);
    assert.match(r.text, /Deep clicked/);
    assert.match(await c.snapshot({ search: 'Deep field' }), /deep text/);
  });

  test(`${mode}: after the page loads again, text= is quick (frames of the old page are gone)`, async () => {
    const { c } = modes[mode];
    await c.navigate(`${srv.base}/iframe-nested/`);
    await c.navigate(`${srv.base}/iframe-nested/`);
    const t0 = Date.now();
    const r = await c.act([{ click: 'text=Deep button' }]);
    assert.match(r.text, /Deep clicked/);
    assert.ok(Date.now() - t0 < 3000, `text= took ${Date.now() - t0} ms`);
  });
}
