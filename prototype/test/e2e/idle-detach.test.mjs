// Idle detach (extension mode): Chrome shows "bopbop relay started debugging this browser" while the debugger is on
// any tab. The server lets go of its tabs after BBM_IDLE_DETACH_MS with no command and attaches again on the next
// one, so the agent sees no difference: refs, console messages and dialogs keep working.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { startServer, LOGIN } from '../../../fixtures/server.mjs';
import { startRelay } from '../../src/relay.ts';
import { Controller, idleDetachMs } from '../../src/controller.ts';
import { runCall } from '../../src/call.ts';
import { Overlay } from '../../src/overlay.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

const PORT = 9397;
const IDLE = 500;
let srv, chromium, browser, c, swEval;
// Chrome 156+ keeps bopbop's script world (agent and refs) across a release; Chromium 141 gives an empty one, and then
// old refs fail with RESET and idle detach turns off. Found out once, at the start: tests expect what this Chrome does.
let KEEPS = true;
const RESET = /refs were reset when bopbop let go of the tab; take a new snapshot/;
before(async () => {
  srv = await startServer({ port: 0 });
  const token = randomBytes(16).toString('hex');
  const relay = startRelay({ port: PORT, token, timeoutMs: 30000, log: () => {} });
  chromium = await launchWithExtension({ token, port: PORT });
  browser = await relay;
  swEval = chromium.swEval;
  c = new Controller(browser, { front: false, idleDetachMs: IDLE });
  await c.init();
  await c.navigate(`${srv.base}/login-form/?probe`);
  const ref = refOf(await c.snapshot({}), /textbox "Username"/);
  if (!(await released())) throw new Error('probe: the tab was not released');
  KEEPS = !RESET.test((await c.act([{ type: ref, text: 'probe' }])).text);
  c.takeNotice();
  console.log(`# this Chrome ${KEEPS ? 'keeps' : 'does not keep'} script worlds across a release`);
});
// a lost world turned idle detach off: each test starts with it on
beforeEach(() => (c.idleDetachMs = IDLE));
after(async () => {
  await browser?.close().catch(() => {});
  await chromium?.close();
  await srv?.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  let v;
  while (!(v = await fn()) && Date.now() - t0 < ms) await sleep(50);
  return v;
};
/** Tab ids with the debugger attached (by any extension: only ours runs here). */
const attachedTabs = () => swEval('chrome.debugger.getTargets().then((ts) => ts.filter((t) => t.attached && t.tabId != null).map((t) => t.tabId))');
const anyAttached = async () => (await attachedTabs()).length > 0;
const released = async () => {
  // idle detach turned off (a lost script world): turn it on again and arm it (as a command would)
  if (!c.idleDetachMs) {
    c.idleDetachMs = IDLE;
    browser.conn.onActivity();
  }
  return until(async () => !(await anyAttached()), IDLE + 3000);
};
/** True when the refs in out survived the release. A Chrome that does not keep script worlds fails them clearly. */
const refsKept = (out) => {
  if (KEEPS) assert.doesNotMatch(out, /✗|stale|unknown ref|gone/, out);
  else assert.match(out, RESET, out);
  return KEEPS;
};
const refOf = (snap, re) => new RegExp(re.source + String.raw`.*?\[((?:f\d+)?e\d+)\]`).exec(snap)?.[1];

test('BBM_IDLE_DETACH_MS: default 10 s, 0 turns it off, junk falls back to the default', () => {
  assert.equal(idleDetachMs(undefined), 10_000);
  assert.equal(idleDetachMs('0'), 0);
  assert.equal(idleDetachMs('2500'), 2500);
  assert.equal(idleDetachMs('soon'), 10_000);
});

test('after the idle time with no command, the debugger lets go of the tab', async () => {
  await c.navigate(`${srv.base}/login-form/`);
  assert.ok(await anyAttached(), 'attached while working');
  await sleep(IDLE / 2);
  assert.ok(await anyAttached(), 'still attached before the idle time');
  assert.ok(await released(), 'released after the idle time');
});

test('the next command attaches again, and refs from before the release still work', async () => {
  await c.navigate(`${srv.base}/login-form/`);
  const snap = await c.snapshot({});
  const user = refOf(snap, /textbox "Username"/);
  const pass = refOf(snap, /textbox "Password"/);
  assert.ok(user && pass, snap);
  assert.ok(await released());
  const { text: out } = await c.act([
    { type: user, text: LOGIN.username },
    { type: pass, text: LOGIN.password },
  ]);
  assert.ok(await anyAttached(), 'attached again');
  if (!refsKept(out)) return;
  assert.equal(await (await c.tab()).evaluate('document.getElementById("u").value'), LOGIN.username);
  // the refs the act result shows keep working after the next release too
  assert.ok(await released());
  const { text: out2 } = await c.act([{ click: refOf(snap, /button "Sign in"/) }]);
  assert.doesNotMatch(out2, /✗|stale|unknown ref/, out2);
  assert.match(await c.wait({ text: 'Welcome back', timeout: 3000 }), /^ok/);
});

test('console messages from before, during and after the release are each reported once', async () => {
  await c.navigate(`${srv.base}/login-form/?console`);
  await c.evaluate({ expression: `console.log('before-idle'); setTimeout(() => console.log('while-idle'), ${IDLE + 1500}); 1` });
  assert.ok(await released());
  await sleep(2000); // the page logs while no debugger is attached
  await c.evaluate({ expression: `console.log('after-idle'); 1` });
  const out = await c.console({});
  for (const m of ['before-idle', 'while-idle', 'after-idle']) assert.equal(out.split(m).length - 1, 1, `${m} once in:\n${out}`);
});

test('network requests made while released are missing, and the network result says so', async () => {
  await c.navigate(`${srv.base}/login-form/?net`);
  assert.ok(await released());
  await swEval(
    `chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.includes('?net'))).then((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => fetch('/shared/style.css?while-idle') }))`,
  );
  await sleep(300);
  const out = await c.network({});
  assert.doesNotMatch(out, /while-idle/);
  assert.match(out, /not recorded .*idle/i, out);
});

test('refs inside a cross-origin (out-of-process) iframe work after the re-attach', async () => {
  // localhost vs 127.0.0.1: another site, so Chrome runs the frame in its own process (an OOPIF session)
  const alt = new URL(srv.base);
  alt.hostname = 'localhost';
  alt.port = String(+alt.port + 1);
  const page = http.createServer((_, res) =>
    res.end(`<h1>Shop</h1><iframe src="${alt.origin}/iframe-cross-origin/widget.html" style="width:600px;height:300px"></iframe>`),
  );
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  try {
    const snap = await c.navigate(`http://127.0.0.1:${page.address().port}/`);
    const code = refOf(snap, /textbox "Coupon code"/);
    assert.match(code || '', /^f\d+e\d+$/, snap);
    assert.ok(await released());
    const { text: out } = await c.act([{ type: code, text: 'XO-1' }]);
    if (!refsKept(out)) return;
    assert.match(await c.snapshot({}), /textbox "Coupon code" \[f\d+e\d+\] = "XO-1"/);
  } finally {
    page.close();
  }
});

test('the page navigated while released: old refs fail with a clear error, the next snapshot shows the new page', async () => {
  await c.navigate(`${srv.base}/login-form/?nav`);
  const ref = refOf(await c.snapshot({}), /textbox "Username"/);
  assert.ok(await released());
  await swEval(
    `chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.includes('?nav'))).then((t) => chrome.tabs.update(t.id, { url: ${JSON.stringify(srv.base + '/agent-ux/')} }))`,
  );
  await sleep(1000);
  const out = await c.act([{ type: ref, text: 'x' }]).then(
    (r) => r.text,
    (e) => e.message,
  );
  assert.match(out, /new snapshot|stale|unknown ref/i, out);
  assert.match(c.takeNotice(), /navigated .*agent-ux.*while bopbop was idle/);
  assert.doesNotMatch(await c.snapshot({}), /Username/);
});

test('a dialog the page opens while released is the native one: bopbop answers nothing and patches nothing', async () => {
  await c.navigate(`${srv.base}/login-form/?dialog`);
  await c.evaluate({ expression: `setTimeout(() => { window.answer = confirm('delete everything?'); }, ${IDLE + 1500}); 1` });
  assert.ok(await released());
  // while released the page's own functions stay native (no stub a page could see, or that outlives the session)
  const tabId = await swEval(`chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.includes('?dialog')).id)`);
  const native = await swEval(
    `chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: 'MAIN', func: () => [alert, confirm, prompt].every((f) => String(f).includes('[native code]')) }).then((r) => r[0].result)`,
  );
  assert.equal(native, true);
  await sleep(2000);
  // headless Chrome dismisses a dialog nobody handles; a headed one waits for the user. Never an agent "OK".
  assert.notEqual(await c.evaluate({ expression: 'String(window.answer)' }), 'true');
  assert.doesNotMatch(c.takeNotice(), /accepted/);
});

test('a tab where the agent set a dialog policy keeps the debugger (its dialogs follow that policy)', async () => {
  await c.navigate(`${srv.base}/login-form/?policy`);
  await c.act([{ dialog: 'dismiss' }]);
  await sleep(IDLE + 1000);
  assert.ok(await anyAttached());
  (await c.tab()).dialogPolicy = null;
  await c.snapshot({});
  assert.ok(await released());
});

const headed = process.env.BBM_HEADLESS === '0';
test(
  'a native dialog left open while released: the next command says so instead of hanging',
  { skip: !headed && 'needs a headed Chrome (headless dismisses dialogs)' },
  async () => {
    await c.navigate(`${srv.base}/login-form/?blocking`);
    // in front: Chrome holds back a background tab's dialog until the user looks at that tab
    await swEval(`chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.includes('?blocking'))).then((t) => chrome.tabs.update(t.id, { active: true }))`);
    await c.evaluate({ expression: `setTimeout(() => alert('still open'), ${IDLE + 1500}); 1` });
    assert.ok(await released());
    await sleep(2000);
    const t0 = Date.now();
    await assert.rejects(c.snapshot({}), /dialog .*close it/);
    assert.ok(Date.now() - t0 < 8000, 'answers within seconds');
    assert.ok(await released(), 'the debugger is let go again, the dialog stays for the user');
    // a second try says the same, in seconds again (the user has not closed it yet)
    await assert.rejects(c.snapshot({}), /dialog .*close it/);
    // nothing in the protocol closes a dialog a session did not see open: the test closes the tab instead
    const { targetInfos } = await chromium.conn.send('Target.getTargets');
    await chromium.conn.send('Target.closeTarget', { targetId: targetInfos.find((x) => x.url.includes('?blocking')).targetId });
  },
);

test('a tool call that waits without commands keeps the debugger the whole time', async () => {
  // tool calls run inside runCall (server.ts): a direct controller call has no such bracket
  await runCall({ expired: false }, () => c.navigate(`${srv.base}/login-form/?long`));
  let lost = false;
  const watch = (async () => {
    for (let i = 0; i < 25; i++) {
      if (!(await anyAttached())) lost = true;
      await sleep(100);
    }
  })();
  // the url wait polls the known URL: no CDP command for 2.5 s
  assert.match(await runCall({ expired: false }, () => c.wait({ url: '*never*', timeout: 2500 })), /timeout/);
  await watch;
  assert.equal(lost, false);
});

test('a tab with emulation keeps the debugger (a release would undo the emulation)', async () => {
  await c.navigate(`${srv.base}/login-form/?emulate`);
  await c.emulate({ width: 500, height: 700 });
  await sleep(IDLE + 1000);
  assert.ok(await anyAttached());
  await c.emulate({ reset: true });
  assert.ok(await released());
});

test("the user's shared tab is released and taken back the same way, and stays open", async () => {
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/login-form/?shared')}, active: true }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmToolbarClick(t))`);
  const sid = await until(() => [...c.tabs].find(([, e]) => e.targetId === String(userTab))?.[0]);
  assert.ok(sid, 'shared tab registered');
  const snap = await c.snapshot({ tab: sid });
  const user = refOf(snap, /textbox "Username"/);
  assert.ok((await attachedTabs()).includes(userTab));
  assert.ok(await released());
  const { text: out } = await c.act([{ type: user, text: 'bob' }], { tab: sid });
  refsKept(out);
  assert.ok(await released());
  assert.ok(await swEval(`chrome.tabs.get(${userTab}).then(() => true, () => false)`), 'still open');
});

// A page of our own: buttons that record which one was clicked.
async function buttonsPage(fn) {
  const page = http.createServer((_, res) =>
    res.end(`<title>Buttons</title><div id="bar"><button id="save" onclick="window.clicked = 'save'">Save</button></div>`),
  );
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${page.address().port}/`);
  } finally {
    page.close();
  }
}
/** Runs fn in the page's main world while the debugger is released (as the page's own scripts would). */
const inPage = (urlPart, fn) =>
  swEval(
    `chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.includes(${JSON.stringify(urlPart)}))).then((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, world: 'MAIN', func: ${fn} }))`,
  );

test('an element the page inserts while released at the old place of a ref is never clicked for it', async () => {
  await buttonsPage(async (url) => {
    const snap = await c.navigate(`${url}?insert`);
    const save = refOf(snap, /button "Save"/);
    assert.ok(save, snap);
    assert.ok(await released());
    // same tag at the same child index: a Delete button before Save
    await inPage(
      '?insert',
      `() => document.getElementById('save').insertAdjacentHTML('beforebegin', '<button onclick="window.clicked = \\'delete\\'">Delete</button>')`,
    );
    const { text } = await c.act([{ click: save }]);
    assert.equal(await c.evaluate({ expression: 'String(window.clicked)' }), refsKept(text) ? 'save' : 'undefined');
  });
});

test('a ref whose element the page replaced while released fails as stale instead of clicking the new one', async () => {
  await buttonsPage(async (url) => {
    const snap = await c.navigate(`${url}?replace`);
    const save = refOf(snap, /button "Save"/);
    assert.ok(await released());
    await inPage('?replace', `() => { document.getElementById('bar').innerHTML = '<button onclick="window.clicked = \\'delete\\'">Delete</button>'; }`);
    const { text } = await c.act([{ click: save }]);
    assert.match(text, KEEPS ? /stale/ : RESET, text);
    assert.equal(await c.evaluate({ expression: 'String(window.clicked)' }), 'undefined');
  });
});

test('refs survive two releases with only console/network calls between them', async () => {
  await c.navigate(`${srv.base}/login-form/?twice`);
  const user = refOf(await c.snapshot({}), /textbox "Username"/);
  // a field above it, seen later: a fresh script world would number the two the other way round
  await c.evaluate({ expression: `document.body.insertAdjacentHTML('afterbegin', '<input aria-label="Search">'); 1` });
  await c.snapshot({});
  assert.ok(await released());
  await c.console({}); // re-attaches, but runs nothing in the page's script world
  await c.network({});
  if (KEEPS) assert.ok(await released());
  const { text } = await c.act([{ type: user, text: 'twice' }]);
  if (!refsKept(text)) return;
  assert.equal(await c.evaluate({ expression: 'document.getElementById("u").value' }), 'twice');
});

test('a tool call that starts while tabs are being released stops the release of the others', async () => {
  await c.navigate(`${srv.base}/login-form/?first`);
  const b = await c.newTab(`${srv.base}/login-form/?second`);
  await c.snapshot({ tab: b });
  const tabs = [...c.tabs.values()].filter((e) => e.tab && /\?(first|second)/.test(e.tab.mainFrame?.url || ''));
  assert.equal(tabs.length, 2);
  const [first, second] = tabs;
  const suspend = first.tab.suspend.bind(first.tab);
  let call;
  first.tab.suspend = async () => {
    await suspend();
    call ??= runCall({ expired: false }, () => sleep(1500)); // the agent's next tool call starts meanwhile
  };
  try {
    await until(() => call !== undefined, IDLE + 3000); // (not the promise itself: until would wait for it)
    assert.ok(call, 'the first tab was released');
    assert.ok((await attachedTabs()).includes(+second.targetId), 'the second tab is still attached during the call');
    await Promise.resolve(call);
  } finally {
    delete first.tab.suspend;
  }
});

/** A page on 127.0.0.1 with an iframe from localhost (another site: an out-of-process frame). */
async function oopifPage(fn) {
  const alt = new URL(srv.base);
  alt.hostname = 'localhost';
  alt.port = String(+alt.port + 1);
  const page = http.createServer((_, res) =>
    res.end(`<h1>Shop</h1><iframe src="${alt.origin}/iframe-cross-origin/widget.html" style="width:600px;height:300px"></iframe>`),
  );
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${page.address().port}/`);
  } finally {
    page.close();
  }
}

test('two tool calls right after a release both get the fully attached tab', async () => {
  await oopifPage(async (url) => {
    const snap = await c.navigate(`${url}?concurrent`);
    const code = refOf(snap, /textbox "Coupon code"/);
    assert.ok(await released());
    // the second call must not see a tab whose frames are still being set up again
    const [a, frame] = await Promise.all([c.snapshot({}), c.tab().then((t) => t.frameForRef(code))]);
    assert.match(a, /Coupon code/);
    assert.ok(frame);
  });
});

test('slow frame setup after a re-attach is not mistaken for a blocking dialog', async () => {
  await c.navigate(`${srv.base}/iframe-same-origin/?slow`);
  assert.ok(await released());
  // each frame's script world answers late (as a frame with a blocked load does); 3 frames x 1.8 s > 4 s
  const conn = browser.conn;
  const send = conn.send.bind(conn);
  let slow = 3;
  conn.send = (method, params, sessionId) =>
    method === 'Page.createIsolatedWorld' && slow-- > 0 ? sleep(1800).then(() => send(method, params, sessionId)) : send(method, params, sessionId);
  try {
    assert.match(await runCall({ expired: false }, () => c.snapshot({})), /Approval note/);
  } finally {
    delete conn.send;
  }
});

test('a response body recorded before the release can still be read after it', async () => {
  await c.navigate(`${srv.base}/network/`);
  await c.wait({ text: 'items', timeout: 5000 });
  const id = /^(\S+) GET 200 Fetch .*\/api\/slow/m.exec(await c.network({}))?.[1];
  assert.ok(id, 'the fetch is listed');
  assert.ok(await released());
  assert.match(await c.network({ id }), /response body:\n\{.*"items"/s);
});

test('a big body that came small over the wire (gzip) is not kept in memory', async () => {
  const big = gzipSync('a'.repeat(2_000_000)); // ~2 KB on the wire, 2 MB decoded
  const page = http.createServer((req, res) => {
    if (req.url === '/big') res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end(big);
    else res.end(`<title>Big</title><script>fetch('/big').then((r) => r.text()).then((t) => (document.title = 'got ' + t.length))</script>`);
  });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  try {
    await c.navigate(`http://127.0.0.1:${page.address().port}/`);
    await until(async () => /got/.test(await c.evaluate({ expression: 'document.title' })));
    const id = /^(\S+) GET 200 Fetch .*\/big/m.exec(await c.network({}))?.[1];
    assert.ok(id, 'the fetch is listed');
    assert.ok(await released());
    const entry = (await c.tab()).network.get(id);
    assert.equal(entry.body, undefined);
  } finally {
    page.close();
  }
});

test('a Tab replaced after Chrome dropped the debugger stops answering dialogs (one answer, the policy one)', async () => {
  await c.navigate(`${srv.base}/login-form/?replaced`);
  const old = await c.tab();
  assert.ok(await released()); // the old Tab is released, then replaced, as a failed command's recovery does
  await c.reattach(old);
  await c.act([{ dialog: 'accept', text: 'from policy' }]);
  const out = await c.evaluate({ expression: 'prompt("name?", "")' });
  assert.match(out, /^from policy\n/, out);
  assert.equal(out.split('dialog prompt').length - 1, 1, out);
  (await c.tab()).dialogPolicy = null;
});

test('a frame the page removed while released is forgotten on the re-attach', async () => {
  await c.navigate(`${srv.base}/iframe-same-origin/?prune`);
  assert.ok((await c.tab()).frames.size > 1, 'the page has frames');
  assert.ok(await released());
  await inPage('?prune', `() => document.querySelectorAll('iframe').forEach((f) => f.remove())`);
  const tab = await c.tab();
  assert.equal(tab.frames.size, 1, [...tab.frames.values()].map((f) => f.url).join(', '));
});

test('a command Chrome never answers does not keep the debugger attached forever', async () => {
  await c.navigate(`${srv.base}/login-form/?abandoned`);
  const tab = await c.tab();
  // outside any tool call, as a frame setup that timed out leaves its command behind
  tab.root.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }).catch(() => {});
  assert.ok(await until(async () => !(await anyAttached()), 9000), 'released once the command is old');
});

test('a relay without Target.detachFromTarget: the tab stays attached and usable, and idle detach turns off', async () => {
  await c.navigate(`${srv.base}/login-form/?oldrelay`);
  const user = refOf(await c.snapshot({}), /textbox "Username"/);
  const gaps = (await c.tab()).gaps.length;
  const detach = browser.detach;
  browser.detach = () => Promise.reject(new Error('Target.detachFromTarget: Target.detachFromTarget is not supported by the extension relay'));
  try {
    await sleep(IDLE + 1000);
    const tab = await c.tab();
    assert.equal(tab.suspended, false);
    assert.equal(c.idleDetachMs, 0);
    assert.ok(await anyAttached());
    const { text } = await c.act([{ type: user, text: 'old' }]);
    assert.doesNotMatch(text, /✗|stale|unknown ref/, text);
    assert.equal(tab.gaps.length, gaps, 'no idle period recorded');
    // the next document's script world is used at once (nothing waits for a release that never happened)
    await c.navigate(`${srv.base}/login-form/?oldrelay-next`);
    const t0 = Date.now();
    const next = refOf(await c.snapshot({}), /textbox "Username"/);
    const { text: after } = await c.act([{ type: next, text: 'next' }], { snapshot: 'none' });
    assert.doesNotMatch(after, /✗/, after);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  } finally {
    browser.detach = detach;
    c.idleDetachMs = IDLE;
  }
});

test('the release runs outside the tool call that armed it (a call past its deadline does not block it)', async () => {
  const state = { expired: false };
  await runCall(state, async () => {
    await c.navigate(`${srv.base}/login-form/?expired`);
    // the call's last command never gets an answer: the idle timer is armed from inside this call
    (await c.tab()).root.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }).catch(() => {});
  });
  state.expired = true; // the call's deadline passed: its context refuses browser commands
  assert.ok(await until(async () => !(await anyAttached()), 9000), 'released once the command is old');
});

test('release cycles on a page with an out-of-process frame do not pile up listeners', async () => {
  await oopifPage(async (url) => {
    await c.navigate(`${url}?cycles`);
    const tab = await c.tab();
    assert.ok(await released());
    await c.snapshot({});
    const first = tab.listenerCount;
    for (let i = 0; i < 3; i++) {
      assert.ok(await released());
      await c.snapshot({});
    }
    assert.equal(tab.listenerCount, first);
  });
});

test('a response body Chrome never returns does not stop the release', async () => {
  await c.navigate(`${srv.base}/network/?hangbody`);
  await c.wait({ text: 'items', timeout: 5000 });
  const tab = await c.tab();
  const conn = tab.root.conn;
  const send = conn.send;
  for (const e of tab.network.values()) delete e.body; // bodies not read yet
  let asked = 0;
  conn.send = (m, p, s) => (m === 'Network.getResponseBody' ? (asked++, new Promise(() => {})) : send.call(conn, m, p, s));
  try {
    assert.ok(await until(async () => !(await anyAttached()), IDLE + 4000), 'released although the body read hangs');
    assert.ok(asked > 0, 'a body was asked for: ' + JSON.stringify([...tab.network.values()].map((e) => [e.type, !!e.end, e.failed, !!e.body, e.size])));
  } finally {
    conn.send = send;
  }
  assert.match(await c.snapshot({}), /items/, 'the next command takes the tab back');
});

test('a re-attach that fails after attaching leaves the tab to be set up again by the next command', async () => {
  await c.navigate(`${srv.base}/login-form/?resumefail`);
  const tab = await c.tab();
  assert.ok(await released());
  const conn = tab.root.conn;
  const send = conn.send;
  let fail = true;
  conn.send = (m, p, s) => (fail && m === 'Page.enable' ? ((fail = false), Promise.reject(new Error('call expired'))) : send.call(conn, m, p, s));
  try {
    await assert.rejects(tab.resume(), /call expired/);
  } finally {
    conn.send = send;
  }
  assert.equal(tab.suspended, true, 'still marked released, so the next command sets it up');
  const user = refOf(await c.snapshot({}), /textbox "Username"/);
  assert.ok(user, 'snapshot works after the retry');
  const { text } = await c.act([{ type: user, text: 'again' }]);
  assert.doesNotMatch(text, /✗|stale|unknown ref/, text);
});

test('a re-attach whose call passes its deadline during setup still lets go of the debugger', async () => {
  await c.navigate(`${srv.base}/login-form/?resumeexpired`);
  const tab = await c.tab();
  assert.ok(await released());
  const conn = tab.root.conn;
  const send = conn.send;
  const state = { expired: false };
  let fail = true;
  // the deadline passes while the re-attached session is being set up: the call's context refuses commands now
  conn.send = (m, p, s) => {
    if (fail && m === 'Page.enable') {
      fail = false;
      state.expired = true;
      return Promise.reject(new Error('stopped before Page.enable: this call passed its deadline'));
    }
    return send.call(conn, m, p, s);
  };
  try {
    await assert.rejects(
      runCall(state, () => tab.resume()),
      /deadline/,
    );
  } finally {
    conn.send = send;
  }
  assert.equal(tab.suspended, true, 'marked released, so the next command sets it up');
  assert.ok(await until(async () => !(await anyAttached()), IDLE + 2000), 'the debugger is released, not left attached');
  assert.ok(refOf(await c.snapshot({}), /textbox "Username"/), 'the next command takes the tab back');
});

test('the overlay heartbeat does not keep the debugger attached; a release ends the overlay as idle', async () => {
  await c.navigate(`${srv.base}/login-form/?overlay`);
  const tab = await c.tab();
  const ov = new Overlay('full', { beatMs: 200, idleMs: 10_000 }); // renews far more often than the idle time
  c.overlay = ov;
  try {
    await ov.show(tab, { state: 'thinking' }); // between tool calls: the agent thinks, the heartbeat renews the lease
    assert.ok(await released(), 'released although the overlay renews its lease');
    await sleep(800);
    assert.equal(await anyAttached(), false, 'the heartbeat does not take the tab back');
    await tab.resume();
    const st = await tab.ov({ t: 'debug' });
    if (KEEPS) assert.ok(st === null || st.state === 'idle', `overlay ended as idle, not left to lose its lease: ${JSON.stringify(st?.state)}`);
    else {
      // an empty script world: the overlay code is gone, and the page shows no overlay
      assert.equal(st, 'missing');
      assert.ok(await until(async () => Number(await tab.evaluate('document.querySelectorAll("bopbop-overlay").length')) === 0, 4000), 'overlay removed');
    }
  } finally {
    ov.stop();
    c.overlay = null;
  }
});

test('a re-attach whose attach reply comes after the deadline still lets go of the debugger', async () => {
  await c.navigate(`${srv.base}/login-form/?attachexpired`);
  const tab = await c.tab();
  assert.ok(await released());
  const conn = tab.root.conn;
  const send = conn.send;
  const state = { expired: false };
  // Chrome attaches, but the deadline passes before its reply: the reply is refused
  conn.send = (m, p, s) => {
    const r = send.call(conn, m, p, s);
    if (m === 'Target.attachToTarget') state.expired = true;
    return r;
  };
  try {
    await assert.rejects(
      runCall(state, () => tab.resume()),
      /deadline/,
    );
  } finally {
    conn.send = send;
  }
  assert.equal(tab.suspended, true);
  assert.ok(await until(async () => !(await anyAttached()), IDLE + 2000), 'the debugger is released, not left attached');
  assert.ok(refOf(await c.snapshot({}), /textbox "Username"/), 'the next command takes the tab back');
});

test('an out-of-process frame whose setup takes over a second after the re-attach keeps its ref prefix', async () => {
  await oopifPage(async (url) => {
    const snap = await c.navigate(`${url}?slowoopif`);
    const code = refOf(snap, /textbox "Coupon code"/);
    assert.match(code || '', /^f\d+e\d+$/, snap);
    const tab = await c.tab();
    assert.ok(await released());
    const conn = browser.conn;
    const send = conn.send;
    let slow = true;
    conn.send = (m, p, s) =>
      slow && m === 'Runtime.enable' && s && s !== tab.root.id ? ((slow = false), sleep(1800).then(() => send.call(conn, m, p, s))) : send.call(conn, m, p, s);
    try {
      await tab.resume();
      await sleep(2000); // the frame's setup finishes after the re-attach stopped waiting for it
    } finally {
      conn.send = send;
    }
    const { text } = await c.act([{ type: code, text: 'XO-2' }]);
    refsKept(text);
  });
});

test('a script world that comes back empty: old refs fail clearly, new refs work, idle detach turns off', async () => {
  await c.navigate(`${srv.base}/login-form/?lostworld`);
  const snap = await c.snapshot({});
  const user = refOf(snap, /textbox "Username"/);
  const tab = await c.tab();
  // as Chromium 141 does: remove the agent from the world right before the release (any Chrome)
  const conn = browser.conn;
  const send = conn.send;
  conn.send = async (m, p, s) => {
    if (m === 'Target.detachFromTarget') {
      conn.send = send;
      await send.call(conn, 'Runtime.evaluate', { expression: 'delete globalThis.__bbm', contextId: tab.mainFrame.ctx }, tab.root.id);
    }
    return send.call(conn, m, p, s);
  };
  try {
    assert.ok(await released());
  } finally {
    conn.send = send;
  }
  const { text } = await c.act([{ type: user, text: 'lost' }]);
  assert.match(text, /✗ ref e\d+: refs were reset when bopbop let go of the tab; take a new snapshot/, text);
  assert.match(c.takeNotice(), /while idle: refs were reset/);
  assert.equal(c.idleDetachMs, 0, 'idle detach is off for the rest of the session');
  await sleep(IDLE + 1000);
  assert.ok(await anyAttached(), 'not released again');
  // new refs never take an old number: an old ref cannot point at another element
  const fresh = refOf(await c.snapshot({}), /textbox "Username"/);
  assert.ok(+fresh.slice(1) > +user.slice(1), `${fresh} after ${user}`);
  const { text: out } = await c.act([{ type: fresh, text: 'new' }]);
  assert.doesNotMatch(out, /✗/, out);
  assert.equal(await c.evaluate({ expression: 'document.getElementById("u").value' }), 'new');
});

test('a ref in an out-of-process frame works at once after a re-attach whose frame setup takes over a second', async () => {
  await oopifPage(async (url) => {
    const snap = await c.navigate(`${url}?slowoopif-now`);
    const code = refOf(snap, /textbox "Coupon code"/);
    assert.match(code || '', /^f\d+e\d+$/, snap);
    const tab = await c.tab();
    assert.ok(await released());
    const conn = browser.conn;
    const send = conn.send;
    let slow = true;
    conn.send = (m, p, s) =>
      slow && m === 'Runtime.enable' && s && s !== tab.root.id ? ((slow = false), sleep(1800).then(() => send.call(conn, m, p, s))) : send.call(conn, m, p, s);
    try {
      // no pause: the act (a running tool call) re-attaches and uses the frame's ref while the frame is still being set up
      const { text } = await runCall({ expired: false }, () => c.act([{ type: code, text: 'XO-3' }]));
      refsKept(text);
    } finally {
      conn.send = send;
    }
  });
});

test('kept response bodies stay at most 30 across many release cycles (older ones are let go)', async () => {
  await c.navigate(`${srv.base}/login-form/?manybodies`);
  const tab = await c.tab();
  const entry = (id, body) => ({ id, method: 'GET', url: `${srv.base}/${id}`, type: 'Fetch', ts: 1, session: tab.root, status: 200, end: 1, size: 10, body });
  // bodies kept by earlier release cycles (their entries are still in the network list), then one new response
  for (let i = 0; i < 50; i++) tab.network.set(`old-${i}`, entry(`old-${i}`, { body: 'old', base64Encoded: false }));
  tab.network.set('new-1', entry('new-1'));
  const conn = tab.root.conn;
  const send = conn.send;
  conn.send = (m, p, s) =>
    m === 'Network.getResponseBody' && p.requestId === 'new-1' ? Promise.resolve({ body: 'fresh', base64Encoded: false }) : send.call(conn, m, p, s);
  try {
    assert.ok(await released());
  } finally {
    conn.send = send;
  }
  const kept = [...tab.network.values()].filter((e) => e.body);
  assert.ok(kept.length <= 30, `kept ${kept.length} bodies`);
  assert.equal(tab.network.get('new-1').body?.body, 'fresh', 'the newest body is kept');
  assert.equal(tab.network.get('old-0').body, undefined, 'the oldest body is let go');
});
