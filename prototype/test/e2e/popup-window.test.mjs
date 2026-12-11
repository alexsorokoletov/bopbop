// "Continue with Google"-style sign-in: the agent's click opens a small pop-up window (window.open with
// popup features) on another origin that sends Cross-Origin-Opener-Policy. The agent follows the pop-up, picks an
// account, and comes back to its tab when the pop-up closes itself. Extension mode, as a user runs it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startServer } from '../../../fixtures/server.mjs';
import { startRelay } from '../../src/relay.ts';
import { Controller } from '../../src/controller.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

let srv, chromium, browser, c, swEval;
const PORT = 9356;
before(async () => {
  srv = await startServer({ port: 0 });
  const token = randomBytes(16).toString('hex');
  const relay = startRelay({ port: PORT, token, timeoutMs: 30000, log: () => {} });
  chromium = await launchWithExtension({ token, port: PORT });
  browser = await relay;
  const { targetInfos } = await chromium.conn.send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${chromium.extensionId}/`));
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
  swEval = async (expr) =>
    (await chromium.conn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
  c = new Controller(browser, { front: false });
  await c.init();
});
after(async () => {
  await browser?.close().catch(() => {});
  await chromium?.close();
  await srv?.close();
});

const within = (ms, p, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took over ${ms} ms (froze)`)), ms))]);

test('sign-in pop-up window: the agent follows it, picks an account, and returns to its tab', async () => {
  const sid = await c.newTab(`${srv.base}/oauth-popup/`);
  const opened = await within(15000, c.act([{ click: 'text=Continue with Acme ID' }], { snapshot: 'full' }), 'click that opens the pop-up');
  assert.equal(opened.ok, true, opened.text);
  assert.match(opened.text, /switched to new tab/);
  assert.match(opened.text, /Choose an account/);
  assert.notEqual(c.current, sid, 'the pop-up is the current tab');
  const popupWindow = await swEval(`chrome.tabs.get(${+c.tabs.get(c.current).targetId}).then(t=>chrome.windows.get(t.windowId)).then(w=>w.type)`);
  assert.equal(popupWindow, 'popup', 'the fixture opens a real pop-up window');

  const chosen = await within(15000, c.act([{ click: 'text=Pat Example' }], { snapshot: 'full' }), 'account choice that closes the pop-up');
  assert.equal(chosen.ok, true, chosen.text);
  assert.equal(c.current, sid, 'back on the tab that opened the pop-up');
  assert.match(chosen.text, /Signed in as Pat Example/);
  assert.match(chosen.text, /tab \w+ closed; back on tab \w+/, 'the agent is told the pop-up closed');

  // the session keeps working after the pop-up is gone
  const again = await within(10000, c.snapshot(), 'snapshot after the pop-up closed');
  assert.match(again, /Signed in as Pat Example/);
});

test('a page that asks for a verification code tells the agent to let the user enter it', async () => {
  const out = await c.navigate(`${srv.base}/oauth-popup/verify.html`);
  assert.match(out, /⚠ 127\.0\.0\.1:\d+ asks for a verification code sent to the user \(SMS or email\)/);
  assert.match(out, /ask the user to enter it in this tab/);
  assert.doesNotMatch(await c.navigate(`${srv.base}/login-form/`), /verification code/);
});

test('a pop-up the agent targets by id closes: later steps run on its opener, never on the current tab', async () => {
  const opener = await c.newTab(`${srv.base}/oauth-popup/`);
  const opened = await c.act([{ click: 'text=Continue with Acme ID' }], { snapshot: 'none' });
  assert.equal(opened.ok, true, opened.text);
  const popup = c.current;
  const other = await c.newTab(`${srv.base}/login-form/`); // now the current tab
  c.current = other;
  const r = await within(
    15000,
    c.act([{ click: 'text=Pat Example' }, { wait: 'text=Signed in as Pat Example' }], { tab: popup, snapshot: 'full' }),
    'targeted pop-up close',
  );
  assert.match(r.text, new RegExp(`tab ${popup} closed; back on tab ${opener}`));
  assert.match(r.text, /Signed in as Pat Example/, 'the result shows the opener');
  assert.doesNotMatch(r.text, /login-form/, 'never the unrelated current tab');
  assert.equal(c.current, other, 'the current tab is unchanged');
});
