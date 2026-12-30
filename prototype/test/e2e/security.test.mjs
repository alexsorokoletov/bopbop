// Allowlist is enforced in the browser (frames, page-initiated navigation), not only on tool args.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../../fixtures/server.mjs';
import { launchChromium } from '../../src/cdp/browser.ts';
import { Controller } from '../../src/controller.ts';

let srv, browser, c;
before(async () => {
  srv = await startServer({ port: 0 });
  browser = await launchChromium({});
  c = new Controller(browser, { allow: [srv.base] });
  await c.init();
});
after(async () => {
  await browser?.close();
  await srv?.close();
});

test('navigate tool refuses other origins', async () => {
  await assert.rejects(c.navigate(`${srv.altBase}/`), /allowlist/);
  await assert.rejects(c.navigate('data:text/html,hi'), /allowlist/);
});

test('cross-origin iframe document is blocked in the browser', async () => {
  const t0 = Date.now();
  const s = await c.navigate(`${srv.base}/iframe-cross-origin/`);
  assert.doesNotMatch(s, /Coupon code/);
  // a blocked frame (an error page) gets no script world: Chrome 158+ never answers for it, so no wait on it
  assert.ok(Date.now() - t0 < 1500, `navigate took ${Date.now() - t0} ms`);
});

test('page-initiated navigation to another origin is blocked', async () => {
  await c.navigate(`${srv.base}/login-form/`);
  await c.evaluate({ expression: `location.href = ${JSON.stringify(srv.altBase + '/login-form/')}` });
  await new Promise((r) => setTimeout(r, 500));
  const s = await c.snapshot({});
  assert.match(s, /ERR_BLOCKED_BY_CLIENT/);
  assert.doesNotMatch(s, /Sign in/);
  assert.match((await c.tab()).events.join(' '), /blocked navigation/);
});

test('popup to a disallowed origin is closed', async () => {
  await c.navigate(`${srv.base}/login-form/`);
  const before = (await c.listTabs()).split('\n').length;
  await c.evaluate({ expression: `window.open(${JSON.stringify(srv.altBase + '/login-form/')}, '_blank')` });
  await new Promise((r) => setTimeout(r, 1000));
  const tabs = await c.listTabs();
  assert.doesNotMatch(tabs, new RegExp(String(srv.altPort)));
  assert.ok(tabs.split('\n').length <= before + 1);
});

test('an attach that times out leaves no debugger session behind: child frames are not left waiting for it', async () => {
  const sid = await c.newTab(`${srv.base}/login-form/`);
  const ent = c.tabs.get(sid);
  ent.tab.dispose();
  ent.tab = null;
  const { conn } = browser;
  const send = conn.send;
  const detached = [];
  let session;
  conn.send = (method, params, sessionId) => {
    if (method === 'Page.getFrameTree') {
      session = sessionId;
      return new Promise(() => {}); // after Target.setAutoAttach
    }
    if (method === 'Target.detachFromTarget') detached.push(params.sessionId);
    return send.call(conn, method, params, sessionId);
  };
  c.openTimeoutMs = 700;
  try {
    await assert.rejects(c.tab(sid), /did not answer/);
  } finally {
    conn.send = send;
    c.openTimeoutMs = 20_000;
  }
  assert.ok(session);
  assert.deepEqual(detached, [session]);
  await assert.rejects(conn.send('Runtime.evaluate', { expression: '1' }, session), /session/i);
  assert.match(await c.tabLine(sid), /login-form/); // the next call attaches again
});
