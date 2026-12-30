// Tab requests the user can find: the toolbar badge and popup, and menu lines that say which agent is which.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { startServer } from '../../../fixtures/server.mjs';
import { startRelay } from '../../src/relay.ts';
import { Controller } from '../../src/controller.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

const PORT = 9540;
let srv, chromium, b1, b2, c1, c2, sw;
const token = randomBytes(16).toString('hex');
before(async () => {
  srv = await startServer({ port: 0 });
  const relays = [startRelay({ port: PORT, token, timeoutMs: 30000 }), startRelay({ port: PORT + 1, token, timeoutMs: 30000 })];
  chromium = await launchWithExtension({ token, port: PORT });
  sw = chromium.swEval;
  [b1, b2] = await Promise.all(relays);
  c1 = new Controller(b1, { front: false, project: '/work/xmas-show', label: 'KIM' });
  c2 = new Controller(b2, { front: false, project: '/work/real-estate', label: '3161' });
  await c1.init();
  await c2.init();
});
after(async () => {
  await b1?.close().catch(() => {});
  await b2?.close().catch(() => {});
  await chromium?.close();
  await srv?.close();
});

async function until(fn, ms = 8000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}
const badge = (tabId) => sw(`chrome.action.getBadgeText(${tabId ? `{ tabId: ${tabId} }` : '{}'})`);
const popupPage = () => sw('chrome.action.getPopup({})');
const requests = () => sw('globalThis.bbmRequests()');
async function userTab(path, base = srv.base) {
  const id = await sw(`chrome.tabs.create({ url: ${JSON.stringify(base + path)}, active: false }).then((t) => t.id)`);
  await until(() => sw(`chrome.tabs.get(${id}).then((t) => t.status === 'complete')`));
  return id;
}
const closeTab = (id) => sw(`chrome.tabs.remove(${id}).catch(() => {})`);
// The real toolbar popup.
const popups = async () =>
  (await chromium.conn.send('Target.getTargets')).targetInfos.filter((t) => t.url === `chrome-extension://${chromium.extensionId}/popup.html`);
async function openPopup({ byItself = false } = {}) {
  if (!byItself) {
    await until(async () => !(await popups()).length, 2000);
    assert.deepEqual(await popups(), [], 'no popup page is left from before');
    await sw('chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((w) => chrome.action.openPopup({ windowId: w.id }))');
  }
  const target = await until(async () => (await popups())[0]);
  assert.ok(target, 'the popup opened');
  const { targetId } = target;
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId, flatten: true });
  const run = async (expression) =>
    (await chromium.conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
  await until(() => run('document.body?.dataset.ready === "1"'));
  return {
    text: () => run('document.body.innerText'),
    run,
    // click a button of the request of one agent
    click: (agent, name) =>
      run(
        `(() => { const card = [...document.querySelectorAll('.request')].find((e) => e.innerText.includes(${JSON.stringify(agent)})); const b = card && [...card.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(name)} && !x.disabled); b?.click(); return !!b; })()`,
      ),
    close: () => chromium.conn.send('Target.closeTarget', { targetId }).catch(() => {}),
  };
}

test('two agents ask at once: the badge counts them, the popup shows both, each gets its own answer', async () => {
  assert.equal(await badge(), '');
  assert.equal(await popupPage(), '');
  const tab = await userTab('/listing-cards/?two');
  await c1.requestTab('listing-cards', 'to read the prices');
  await c2.requestTab('no-such-site.example');
  assert.equal(await until(async () => (await badge()) === '2'), true, await badge());
  assert.match(await popupPage(), /popup\.html$/);
  const p = await openPopup();
  const text = await p.text();
  for (const re of [/Agent:KIM/, /xmas-show/, /Listing cards/, /to read the prices/, /Agent:3161/, /real-estate/, /no-such-site\.example/])
    assert.match(text, re);
  assert.equal(await p.click('Agent:3161', 'Share'), false, 'no Share without a matching tab');
  assert.equal(await p.click('Agent:3161', 'Not now'), true);
  assert.equal(await until(async () => (await badge()) === '1'), true);
  assert.ok(await until(() => p.click('Agent:KIM', 'Share')));
  assert.ok(await until(async () => (await c1.listTabs()).includes('?two')), await c1.listTabs());
  assert.doesNotMatch(await c2.listTabs(), /\?two/);
  assert.equal(await popupPage(), ''); // no request: the icon works as before
  assert.equal(await badge(tab), 'AI');
  assert.match(await sw(`chrome.action.getTitle({ tabId: ${tab} })`), /Agent:KIM/);
  await p.close();
  await closeTab(tab);
});

test('a waiting request also shows on a shared tab, which then gets its AI badge back', async () => {
  const tab = await userTab('/listing-cards/?shared');
  await sw(`chrome.tabs.get(${tab}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
  assert.equal(await until(async () => (await badge(tab)) === 'AI'), true);
  await c2.requestTab('no-such-site.example');
  assert.equal(await until(async () => (await badge(tab)) === '1'), true, await badge(tab));
  const [r] = await requests();
  await sw(`globalThis.bbmNotificationButton(${JSON.stringify(r.id)}, 1)`);
  assert.equal(await until(async () => (await badge(tab)) === 'AI'), true, await badge(tab));
  await closeTab(tab);
});

test('Share appears once a matching tab is open', async () => {
  await c1.requestTab('listing-cards/?later');
  let p = await openPopup();
  assert.equal(await p.click('Agent:KIM', 'Share'), false);
  await p.close();
  const tab = await userTab('/listing-cards/?later');
  p = await openPopup();
  assert.equal(await p.click('Agent:KIM', 'Share'), true);
  assert.ok(await until(async () => (await c1.listTabs()).includes('?later')), await c1.listTabs());
  await p.close();
  await closeTab(tab);
});

test('an open popup shows Share when the site opens or the server is back, without opening it again', async () => {
  await c1.requestTab('listing-cards/?while-open');
  const p = await openPopup();
  assert.equal(await p.click('Agent:KIM', 'Share'), false);
  const tab = await userTab('/listing-cards/?while-open');
  assert.ok(await until(() => p.click('Agent:KIM', 'Share'), 4000), await p.text());
  assert.ok(await until(async () => (await c1.listTabs()).includes('?while-open')));
  await p.close();
  await closeTab(tab);
});

test('a request that changes under the pointer cannot be shared by that click: Share waits after a refresh', async () => {
  const tab = await userTab('/listing-cards/?swap');
  await c2.requestTab('no-such-site.example'); // keeps the popup refreshing
  await c1.requestTab('no-such-site.example');
  const p = await openPopup();
  // note the state of each Share button at the moment it appears
  await p.run(
    `globalThis.seen = []; new MutationObserver(() => { for (const b of document.querySelectorAll('button.share')) if (!b.seen) { b.seen = true; seen.push(b.disabled); } }).observe(document.body, { childList: true, subtree: true });`,
  );
  await c1.requestTab('listing-cards', 'something else'); // the agent swaps its request while the user looks
  assert.ok(await until(async () => (await p.run('seen.length')) > 0, 4000));
  assert.deepEqual(await p.run('seen'), [true]);
  assert.ok(await until(() => p.run(`!document.querySelector('button.share').disabled`), 3000), 'it works a moment later');
  assert.doesNotMatch(await c1.listTabs(), /\?swap/);
  await p.close();
  await sw('globalThis.bbmExpireRequests(Date.now() + 11 * 60_000)');
  await closeTab(tab);
});

test('a tab that moved to another site after the popup opened is not shared', async () => {
  const tab = await userTab('/listing-cards/?moved');
  await c1.requestTab('listing-cards');
  const p = await openPopup();
  await sw(`chrome.tabs.update(${tab}, { url: ${JSON.stringify(srv.base.replace('127.0.0.1', 'localhost') + '/listing-cards/?moved')} })`);
  assert.ok(await until(() => sw(`chrome.tabs.get(${tab}).then((t) => t.status === 'complete' && t.url.includes('localhost'))`)));
  assert.equal(await p.click('Agent:KIM', 'Share'), true);
  await new Promise((r) => setTimeout(r, 700));
  assert.doesNotMatch(await c1.listTabs(), /\?moved/);
  assert.equal((await requests()).length, 1, 'the request still waits');
  await p.close();
  await closeTab(tab);
});

test('a request survives a closed notification and a service-worker restart, and ends after 10 minutes', async () => {
  await c1.requestTab('no-such-site.example', 'still here');
  const [{ id }] = await requests();
  await sw(`chrome.notifications.clear(${JSON.stringify(id)})`);
  await sw('globalThis.bbmReloadRequests()'); // memory gone, storage.session stays
  assert.deepEqual(
    (await requests()).map((r) => r.id),
    [id],
  );
  assert.equal(await badge(), '1');
  await sw('globalThis.bbmExpireRequests(Date.now() + 9 * 60_000)');
  assert.equal((await requests()).length, 1);
  await sw('globalThis.bbmExpireRequests(Date.now() + 11 * 60_000)');
  assert.equal((await requests()).length, 0);
  assert.equal(await badge(), '');
  assert.equal(await popupPage(), '');
});

test('only the popup page may answer a request', async () => {
  await c1.requestTab('no-such-site.example');
  const { targetId } = await chromium.conn.send('Target.createTarget', { url: `chrome-extension://${chromium.extensionId}/options.html` });
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId, flatten: true });
  await until(
    async () =>
      (
        await chromium.conn.send(
          'Runtime.evaluate',
          { expression: 'document.readyState === "complete" && !!chrome.runtime?.id', returnByValue: true },
          sessionId,
        )
      ).result.value,
  );
  const [{ id }] = await requests();
  await chromium.conn.send(
    'Runtime.evaluate',
    { expression: `chrome.runtime.sendMessage({ type: 'answer', id: ${JSON.stringify(id)} }).catch(() => {})` },
    sessionId,
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await requests()).length, 1);
  await chromium.conn.send('Target.closeTarget', { targetId });
});

test('an agent cannot open or drive the extension pages: it cannot answer its own request', async () => {
  const tab = await userTab('/listing-cards/?victim');
  await c1.requestTab('listing-cards');
  for (const page of ['popup.html', 'options.html']) {
    const url = `chrome-extension://${chromium.extensionId}/${page}`;
    await assert.rejects(b1.conn.send('Target.createTarget', { url }), /extension pages/);
    await assert.rejects(b1.conn.send('Target.createTarget', { url: ` ${url.replace('chrome-', 'CHROME-')}` }), /extension pages/);
    await assert.rejects(c1.newTab(url), /extension pages/);
    // a tab that got there some other way (here: the user's own navigation) takes no commands
    const { targetId } = await b1.conn.send('Target.createTarget', { url: 'about:blank', background: true });
    const { sessionId } = await b1.conn.send('Target.attachToTarget', { targetId, flatten: true });
    await sw(`chrome.tabs.update(${targetId}, { url: ${JSON.stringify(url)} })`);
    await until(() => sw(`chrome.tabs.get(${targetId}).then((t) => t.status === 'complete' && t.url.endsWith('${page}'))`));
    await assert.rejects(b1.conn.send('Runtime.evaluate', { expression: 'chrome.runtime.id' }, sessionId), /extension pages|not attached|unknown session/i);
    await assert.rejects(b1.conn.send('Target.attachToTarget', { targetId, flatten: true }), /extension pages/);
    await closeTab(+targetId);
  }
  assert.doesNotMatch(await c1.listTabs(), /\?victim/);
  await closeTab(tab);
});

test('relative and malformed URLs do not reach the extension pages', async () => {
  for (const url of ['popup.html', '/options.html', '//popup.html', ['popup.html'], { a: 1 }])
    await assert.rejects(b1.conn.send('Target.createTarget', { url }), /blocked|invalid/i, JSON.stringify(url));
  await assert.rejects(b1.conn.send('Target.createTarget', { url: ['popup.html'], newWindow: true }), /blocked|invalid/i);
  const page = `chrome-extension://${chromium.extensionId}/options.html`;
  const { targetId } = await b1.conn.send('Target.createTarget', { url: 'about:blank', background: true });
  const { sessionId } = await b1.conn.send('Target.attachToTarget', { targetId, flatten: true });
  for (const url of [`view-source:${page}`, `view-source: ${page}`, `view-source:\t${page}`, `view-source:view-source: ${page}`]) {
    await assert.rejects(b1.conn.send('Target.createTarget', { url }), /blocked/, JSON.stringify(url));
    await assert.rejects(b1.conn.send('Page.navigate', { url }, sessionId), /blocked/, JSON.stringify(url));
  }
  await closeTab(+targetId);
});

test('a tab with an extension page in its history is refused: the agent could go back to it', async () => {
  const id = await sw(`chrome.tabs.create({ url: 'options.html', active: false }).then((t) => t.id)`);
  await until(() => sw(`chrome.tabs.get(${id}).then((t) => t.status === 'complete')`));
  await sw(`chrome.tabs.update(${id}, { url: ${JSON.stringify(srv.base + '/listing-cards/?history')} })`);
  await until(() => sw(`chrome.tabs.get(${id}).then((t) => t.status === 'complete' && t.url.includes('?history'))`));
  await sw(`chrome.tabs.get(${id}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
  // commands sent while the attach is still being checked do not run (the session id is easy to guess)
  const attach = b1.conn.send('Target.attachToTarget', { targetId: String(id), flatten: true });
  const early = Array.from({ length: 40 }, () =>
    b1.conn.send('Runtime.evaluate', { expression: '1' }, `tab-${id}`).then(
      () => 'ran',
      () => 'refused',
    ),
  );
  await assert.rejects(attach, /extension page/);
  assert.deepEqual([...new Set(await Promise.all(early))], ['refused']);
  assert.equal(await sw(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${id}).attached)`), false);
  await closeTab(id);
});

test('popup.html in a tab is not the popup: it gets no requests', async () => {
  await c1.requestTab('no-such-site.example');
  const { targetId } = await chromium.conn.send('Target.createTarget', { url: `chrome-extension://${chromium.extensionId}/popup.html` });
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId, flatten: true });
  await new Promise((r) => setTimeout(r, 700));
  const { result } = await chromium.conn.send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true }, sessionId);
  assert.doesNotMatch(result.value, /Agent:KIM/);
  await chromium.conn.send('Target.closeTarget', { targetId });
});

const clickShare = (r) => sw(`globalThis.bbmNotificationButton(${JSON.stringify(r.id)}, 0)`);

test('a tab already on its way to another site is not shared', async () => {
  const tab = await userTab('/listing-cards/?leaving');
  await c1.requestTab('listing-cards');
  const [r] = await requests();
  const slow = createServer(() => {}); // never answers: the navigation stays pending
  await new Promise((res) => slow.listen(0, '127.0.0.1', res));
  await sw(`chrome.tabs.update(${tab}, { url: 'http://localhost:${slow.address().port}/' })`);
  assert.ok(await until(() => sw(`chrome.tabs.get(${tab}).then((t) => !!t.pendingUrl && t.url.includes('?leaving'))`)), 'pending');
  await clickShare(r);
  assert.doesNotMatch(await c1.listTabs(), /\?leaving|localhost/);
  const p = await openPopup({ byItself: true }); // Share on the notification did not work: the popup opens
  assert.equal(await p.click('Agent:KIM', 'Share'), false, 'the popup does not offer it either');
  await p.close();
  await closeTab(tab);
  slow.closeAllConnections();
  slow.close();
});

test('an expired request shares nothing, even before the cleanup ran', async () => {
  const tab = await userTab('/listing-cards/?expired');
  await c1.requestTab('listing-cards');
  const [r] = await requests();
  await sw('globalThis.bbmAgeRequests(11 * 60_000)');
  await clickShare(r);
  assert.doesNotMatch(await c1.listTabs(), /\?expired/);
  assert.deepEqual(await requests(), []);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await popups(), [], 'no empty popup opens');
  await closeTab(tab);
});

test('sharing by right-click answers the matching request, not another one', async () => {
  const tab = await userTab('/listing-cards/?menu');
  const other = await userTab('/login-form/?menu-other');
  const share = (id) => sw(`chrome.tabs.get(${id}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
  await c1.requestTab('listing-cards');
  await share(other);
  assert.equal((await requests()).length, 1);
  await share(tab);
  assert.equal((await requests()).length, 0);
  assert.equal(await badge(), '');
  await closeTab(tab);
  await closeTab(other);
});

test('while a request waits, a shared tab says right-click to stop sharing: the icon opens the popup then', async () => {
  const tab = await userTab('/listing-cards/?tip');
  await sw(`chrome.tabs.get(${tab}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
  const title = () => sw(`chrome.action.getTitle({ tabId: ${tab} })`);
  assert.match(await title(), /Click to stop sharing/);
  await c2.requestTab('no-such-site.example');
  assert.ok(await until(async () => /Right-click the page to stop sharing/.test(await title())), await title());
  await sw('globalThis.bbmExpireRequests(Date.now() + 11 * 60_000)');
  await closeTab(tab);
});

test('a request belongs to one server: another server on the same slot with the same name does not get it', async () => {
  await c1.requestTab('no-such-site.example');
  await sw(
    `chrome.storage.session.get('tabRequests').then(({ tabRequests }) => chrome.storage.session.set({ tabRequests: tabRequests.map((r) => ({ ...r, instance: 'gone' })) }))`,
  );
  await sw('globalThis.bbmReloadRequests()');
  const p = await openPopup();
  assert.match(await p.text(), /not connected/);
  await p.close();
  await sw('globalThis.bbmExpireRequests(Date.now() + 11 * 60_000)');
});

test('menu lines name the folder and the idle time, most recently used agent first', async () => {
  const lines = async () => (await sw('globalThis.bbmMenu.items()')).filter((i) => i.id.startsWith('share:')).map((i) => i.title);
  const now = Date.now();
  await sw(`globalThis.bbmLastUsed([${now - 50 * 3600_000}, ${now - 3 * 3600_000}])`);
  assert.deepEqual(await lines(), ['Share this tab with Agent:3161 · real-estate · idle 3 h', 'Share this tab with Agent:KIM · xmas-show · idle 2 d']);
  await c1.newTab(`${srv.base}/login-form/?used`);
  await sw('globalThis.bbmMenu.refresh()');
  assert.deepEqual(await lines(), ['Share this tab with Agent:KIM · xmas-show', 'Share this tab with Agent:3161 · real-estate · idle 3 h']);
});

test('an older server sends no folder: the menu shows the name only', async () => {
  await b1.conn.send('Bbm.setLabel', { label: 'OLD', color: 'purple' });
  const titles = async () => (await sw('globalThis.bbmMenu.items()')).map((i) => i.title);
  assert.ok(await until(async () => (await titles()).includes('Share this tab with Agent:OLD')), JSON.stringify(await titles()));
  await c1.setLabel('KIM');
});

test('idle times belong to one server, not to a name, and asking for a tab counts as use', async () => {
  const lines = async () => (await sw('globalThis.bbmMenu.items()')).filter((i) => i.id.startsWith('share:')).map((i) => i.title);
  const now = Date.now();
  await c2.setLabel('KIM');
  await sw(`globalThis.bbmLastUsed([${now - 50 * 3600_000}, ${now - 3 * 3600_000}])`);
  await c1.setLabel('KIM');
  assert.deepEqual(await lines(), ['Share this tab with Agent:KIM · real-estate · idle 3 h', 'Share this tab with Agent:KIM · xmas-show · idle 2 d']);
  await c1.requestTab('no-such-site.example');
  assert.ok(await until(async () => (await lines())[0] === 'Share this tab with Agent:KIM · xmas-show'), JSON.stringify(await lines()));
  // again within a minute, by turns: the last one to ask is first
  await c2.requestTab('no-such-site.example');
  assert.ok(await until(async () => (await lines())[0].includes('real-estate'), 2000), JSON.stringify(await lines()));
  await c1.requestTab('no-such-site.example');
  assert.ok(await until(async () => (await lines())[0].includes('xmas-show'), 2000), JSON.stringify(await lines()));
  await sw('globalThis.bbmExpireRequests(Date.now() + 11 * 60_000)');
});

test('taking a tab back while the debugger attaches leaves it free', async () => {
  const tab = await userTab('/listing-cards/?takeback');
  const menu = (id) => sw(`chrome.tabs.get(${tab}).then((t) => globalThis.bbmMenu.click('${id}', t))`);
  await menu('share:0');
  await sw(
    `(() => { const send = chrome.debugger.sendCommand; globalThis.realSend = send; chrome.debugger.sendCommand = async (t, m, p) => { if (m === 'Page.getNavigationHistory') await new Promise((r) => setTimeout(r, 600)); return send.call(chrome.debugger, t, m, p); }; })()`,
  );
  try {
    const attach = assert.rejects(b1.conn.send('Target.attachToTarget', { targetId: String(tab), flatten: true }), /not an agent tab|taken back/);
    await new Promise((r) => setTimeout(r, 200));
    await menu('unshare');
    await attach;
  } finally {
    await sw('void (chrome.debugger.sendCommand = globalThis.realSend)');
  }
  assert.equal(await sw(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${tab}).attached)`), false);
  await closeTab(tab);
});

test('a restored request makes the worker look for its server at once, on any slot', async () => {
  await sw('globalThis.bbmSweep(false)');
  await sw(
    `chrome.storage.session.set({ tabRequests: [{ id: 'req-20', slot: 20, instance: 'x', agent: 'Agent:FAR', color: 'purple', project: '', match: 'a.example', reason: '', at: Date.now(), message: '' }] })`,
  );
  await sw('globalThis.bbmReloadRequests()');
  const tries = () => sw('globalThis.bbmAttempts()[20].length');
  const was = await tries();
  assert.ok(await until(async () => (await tries()) > was, 12000), 'slot 20 is tried');
  await sw('globalThis.bbmExpireRequests(Date.now() + 11 * 60_000)');
});

test('the menu puts the agent that works now first, also within a minute', async () => {
  const first = async () => (await sw('globalThis.bbmMenu.items()')).find((i) => i.id.startsWith('share:')).id;
  const s1 = await c1.newTab(`${srv.base}/login-form/?turn-1`);
  const s2 = await c2.newTab(`${srv.base}/login-form/?turn-2`);
  assert.ok(await until(async () => (await first()) === 'share:1', 3000));
  await c1.tabLine(s1);
  assert.ok(await until(async () => (await first()) === 'share:0', 3000));
  await c2.tabLine(s2);
  assert.ok(await until(async () => (await first()) === 'share:1', 3000));
  // background work of an agent that stopped (the overlay's heartbeat) does not count
  const idle = await c1.tab(s1);
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(await until(async () => (await first()) === 'share:0', 3000));
  await c2.tabLine(s2);
  assert.ok(await until(async () => (await first()) === 'share:1', 3000));
  for (let i = 0; i < 5; i++) {
    await idle.root.send('Runtime.evaluate', { expression: '1' });
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(await first(), 'share:1');
});

test('a tab taken back and shared again keeps its new debugger when the old attach times out', async () => {
  const tab = await userTab('/listing-cards/?again');
  const menu = (id) => sw(`chrome.tabs.get(${tab}).then((t) => globalThis.bbmMenu.click('${id}', t))`);
  const sidOf = () => until(() => c1.byTarget.get(String(tab)));
  await menu('share:0');
  const { conn } = b1;
  const send = conn.send;
  conn.send = (method, ...rest) => (method === 'Page.getFrameTree' ? new Promise(() => {}) : send.call(conn, method, ...rest));
  c1.openTimeoutMs = 1500;
  const old = assert.rejects(c1.tab(await sidOf()), /did not answer|Target closed/);
  await new Promise((r) => setTimeout(r, 300));
  conn.send = send;
  await menu('unshare');
  await until(() => !c1.byTarget.has(String(tab)));
  await menu('share:0');
  const fresh = await c1.tab(await sidOf());
  await old;
  c1.openTimeoutMs = 20_000;
  assert.equal(await sw(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${tab}).attached)`), true);
  assert.equal(await fresh.evaluate('1 + 1'), '2');
  // shared again but not used yet: a late attach of the old share has nothing to protect and lets go
  const sharedAgain = async () => {
    await menu('unshare');
    await until(() => !c1.byTarget.has(String(tab)));
    await menu('share:0');
    return sidOf();
  };
  const sid = await sharedAgain();
  const { attach } = b1;
  b1.attach = async (id) => {
    await new Promise((r) => setTimeout(r, 1200));
    return attach.call(b1, id);
  };
  c1.openTimeoutMs = 300;
  await assert.rejects(c1.tab(sid), /did not answer/);
  b1.attach = attach;
  c1.openTimeoutMs = 20_000;
  await sharedAgain();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await sw(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${tab}).attached)`), false);
  await closeTab(tab);
});

test('a tab shared before the server has a controller goes through the allowlist and is announced', async () => {
  const bad = await userTab('/listing-cards/?early-bad');
  const good = await userTab('/listing-cards/?early-good', srv.base.replace('127.0.0.1', 'localhost'));
  for (const id of [bad, good]) await sw(`chrome.tabs.get(${id}).then((t) => globalThis.bbmMenu.click('share:1', t))`);
  await until(async () => /early-bad[^]*early-good|early-good[^]*early-bad/.test(await c2.listTabs()));
  await c2.newTab(`${srv.base}/login-form/?early-own`); // the agent's own tab, outside the allowlist of the next controller
  const late = new Controller(b2, {
    front: false,
    project: '/work/real-estate',
    label: '3161',
    allow: [new URL(srv.base).host.replace('127.0.0.1', 'localhost')],
  });
  await late.init();
  // at once, before Chrome reports the rejected tabs gone: no title or URL of them reaches the agent
  const listed = await late.listTabs();
  assert.match(listed, /early-good/);
  assert.doesNotMatch(listed, /early-bad|early-own/);
  assert.match(late.takeNotice(), /outside the allowlist[^]*early-bad|early-bad[^]*given back/);
  // the attach that init started is shared with the first call, not done twice
  const sid = /(t\d+)/.exec(listed.split('\n').find((l) => l.includes('early-good')))[1];
  const [t1, t2] = await Promise.all([late.tab(sid), late.tab(sid)]);
  assert.equal(t1, t2);
  assert.equal(await late.tab(sid), t1);
  assert.ok(await until(() => sw(`chrome.tabs.query({}).then((ts) => !ts.some((t) => t.url.includes('early-own')))`)), 'the agent tab is closed');
  assert.doesNotMatch(await late.listTabs(), /early-own/);
  assert.ok(await until(() => sw(`chrome.tabs.get(${bad}).then((t) => t.groupId === -1)`)), 'given back, still open');
  assert.match(await late.listTabs(), /early-good/);
  assert.notEqual(await sw(`chrome.tabs.get(${good}).then((t) => t.groupId)`), -1, 'the allowed tab stays shared');
  // a tab that leaves the allowed site while it attaches is not handed out
  const outside = `${srv.base}/listing-cards/?moved-out`;
  const allowed = `${srv.base.replace('127.0.0.1', 'localhost')}/listing-cards/`;
  const { attach } = b2;
  const s1 = await late.newTab(`${allowed}?attach-1`);
  const e1 = late.tabs.get(s1);
  e1.tab.dispose();
  e1.tab = null;
  await b2.conn.send('Target.detachFromTarget', { targetId: e1.targetId });
  b2.attach = async (id) => {
    await sw(`chrome.tabs.update(${id}, { url: ${JSON.stringify(outside)} })`);
    await until(() => sw(`chrome.tabs.get(${id}).then((t) => t.url.includes('moved-out'), () => true)`));
    return attach.call(b2, id);
  };
  await assert.rejects(late.tab(s1), /outside the allowlist|not an agent tab|No tab with|no tab/i);
  b2.attach = attach;
  // the same when no event told us: the page's own address is checked after the attach
  const s2 = await late.newTab(`${allowed}?attach-2`);
  const e2 = late.tabs.get(s2);
  e2.tab.dispose();
  e2.tab = null;
  const { conn } = b2;
  const send = conn.send;
  conn.send = (method, ...rest) =>
    method === 'Page.getNavigationHistory' ? Promise.resolve({ currentIndex: 0, entries: [{ url: outside }] }) : send.call(conn, method, ...rest);
  await assert.rejects(late.tab(s2), /outside the allowlist/);
  conn.send = send;
  // an attach that times out lets go of the page: its requests are not left paused
  const s3 = await late.newTab(`${allowed}?attach-3`);
  const e3 = late.tabs.get(s3);
  e3.tab.dispose();
  e3.tab = null;
  await b2.detach(e3.targetId);
  conn.send = (method, ...rest) => (method === 'Page.getNavigationHistory' ? new Promise(() => {}) : send.call(conn, method, ...rest)); // after Fetch.enable
  late.openTimeoutMs = 700;
  await assert.rejects(late.tab(s3), /did not answer/);
  // the answer comes while the timed-out attach is cleaned up: the disposed tab (no guards) is not handed out
  const { detach } = b2;
  conn.send = async (method, ...rest) => {
    if (method === 'Page.getNavigationHistory') await new Promise((r) => setTimeout(r, 900));
    return send.call(conn, method, ...rest);
  };
  b2.detach = async (id) => {
    await new Promise((r) => setTimeout(r, 600));
    return detach.call(b2, id);
  };
  await assert.rejects(late.tab(s3), /did not answer/);
  b2.detach = detach;
  assert.equal(e3.tab, null);
  // a late answer about an old address does not close a tab that a retry attached meanwhile
  conn.send = async (method, ...rest) => {
    if (method !== 'Page.getNavigationHistory') return send.call(conn, method, ...rest);
    await new Promise((r) => setTimeout(r, 1200));
    return { currentIndex: 0, entries: [{ url: outside }] };
  };
  await assert.rejects(late.tab(s3), /did not answer/);
  conn.send = send;
  await late.tab(s3);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal((await late.tab(s3)).targetId, e3.targetId);
  e3.tab.dispose();
  e3.tab = null;
  await b2.detach(e3.targetId);
  // an attach that succeeds only after the timeout is let go too: no infobar stays
  conn.send = send;
  b2.attach = async (id) => {
    await new Promise((r) => setTimeout(r, 1000));
    return attach.call(b2, id);
  };
  await assert.rejects(late.tab(s3), /did not answer/);
  b2.attach = attach;
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(await sw(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${e3.targetId}).attached)`), false);
  conn.send = send;
  late.openTimeoutMs = 20_000;
  await sw(`chrome.tabs.update(${e3.targetId}, { url: ${JSON.stringify(`${allowed}?loads-again`)} })`);
  assert.ok(
    await until(() => sw(`chrome.tabs.get(${e3.targetId}).then((t) => t.status === 'complete' && t.url.includes('loads-again'))`), 5000),
    'the page loads',
  );
  await closeTab(bad);
  await closeTab(good);
});

test('a tab that does not answer while it attaches fails that call only: the next one attaches again', async () => {
  const sid = await c1.newTab(`${srv.base}/login-form/?hang`);
  const ent = c1.tabs.get(sid);
  ent.tab.dispose();
  ent.tab = null;
  const { attach } = b1;
  c1.openTimeoutMs = 300;
  b1.attach = () => new Promise(() => {}); // no reply, ever
  await assert.rejects(c1.tab(sid), /did not answer/);
  b1.attach = attach;
  c1.openTimeoutMs = 20_000;
  assert.match(await c1.tabLine(sid), /\?hang/);
});

test('a tab shared while the controller starts is still announced', async () => {
  const tab = await userTab('/listing-cards/?while-init');
  const { conn } = b1;
  const send = conn.send;
  conn.send = async (method, ...rest) => {
    const r = await send.call(conn, method, ...rest);
    if (method === 'Bbm.setLabel') await sw(`chrome.tabs.get(${tab}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
    return r;
  };
  const starting = new Controller(b1, { front: false, project: '/work/xmas-show' }); // no label: init adds a reminder
  await starting.init();
  conn.send = send;
  const notice = starting.takeNotice();
  assert.match(notice, /the user shared tab [^]*while-init/);
  assert.match(notice, /name it for your task/);
  // naming the group removes the reminder, not the news about the shared tab
  starting.notice = notice;
  await starting.setLabel('KIM');
  assert.match(starting.notice, /while-init/);
  assert.doesNotMatch(starting.notice, /name it for your task/);
  await c1.setLabel('KIM');
  await closeTab(tab);
});

test('a rename keeps the request under the new name; a disconnect removes it', async () => {
  await c2.requestTab('no-such-site.example');
  await sw(
    '(() => { const update = chrome.notifications.update; globalThis.updates = []; chrome.notifications.update = (id, o) => { globalThis.updates.push(o); return update.call(chrome.notifications, id, o); }; })()',
  );
  await c2.setLabel('HOME');
  const [note] = await sw('globalThis.updates');
  assert.match(note?.title ?? '', /Agent:HOME/); // the notification follows the rename
  assert.match(note.message, /Share this tab with Agent:HOME/);
  const p = await openPopup();
  assert.match(await p.text(), /Agent:HOME/);
  await p.close();
  // a request still looking for its tab when the agent leaves is not stored afterwards
  await sw(
    `(() => { const query = chrome.tabs.query; globalThis.realQuery = query; chrome.tabs.query = async (q) => { await new Promise((r) => setTimeout(r, 500)); return query.call(chrome.tabs, q); }; })()`,
  );
  void c2.requestTab('too-late.example').catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  await b2.close();
  await new Promise((r) => setTimeout(r, 1200));
  await sw('void (chrome.tabs.query = globalThis.realQuery)');
  assert.deepEqual(await requests(), []);
  // the next server on this slot is not shown with the old one's folder before it names itself
  const next = await startRelay({ port: PORT + 1, token, timeoutMs: 15000, log: () => {} });
  const line = async () => (await sw('globalThis.bbmMenu.items()')).find((i) => i.id === 'share:1')?.title;
  assert.ok(await until(line), 'the new server is in the menu');
  assert.doesNotMatch(await line(), /real-estate/);
  await next.close();
});

for (const how of ['popup', 'notification'])
  test(`after a real service-worker restart the user can still answer, before the agent makes another call (${how})`, async () => {
    const tab = await userTab(`/listing-cards/?restarted-${how}`);
    if (c1.browser.conn.closed) {
      c1 = new Controller(await b1.relay.browser(), { front: false, project: '/work/xmas-show', label: 'KIM' });
      await c1.init();
    }
    await c1.requestTab(`restarted-${how}`);
    const [{ id }] = await requests();
    const find = async () =>
      (await chromium.conn.send('Target.getTargets')).targetInfos.find(
        (t) => t.type === 'service_worker' && t.url === `chrome-extension://${chromium.extensionId}/sw.js`,
      );
    const old = await find();
    await sw('globalThis.beforeRestart = true');
    await chromium.conn.send('Target.closeTarget', { targetId: old.targetId });
    await until(async () => (await find())?.targetId !== old.targetId);
    // a message from an extension page starts the worker again
    const { targetId } = await chromium.conn.send('Target.createTarget', { url: `chrome-extension://${chromium.extensionId}/popup.html` });
    const fresh = await until(find);
    const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId: fresh.targetId, flatten: true });
    sw = async (expression) => (await chromium.conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
    await until(() => sw('typeof globalThis.bbmNotificationButton === "function"'));
    assert.equal(await sw('globalThis.beforeRestart ?? null'), null, 'a new worker');
    await chromium.conn.send('Target.closeTarget', { targetId }); // openPopup() must find the real popup, not this tab
    await until(async () => !(await chromium.conn.send('Target.getTargets')).targetInfos.some((x) => x.targetId === targetId));
    if (how === 'notification') {
      await sw(`globalThis.bbmNotificationButton(${JSON.stringify(id)}, 0)`); // at once: the server is not connected yet
    } else {
      assert.ok(await until(async () => (await requests())?.length === 1), 'the request is back');
      assert.equal(await badge(), '1');
      // opened at once, while the server still connects: Share appears in the open popup
      const p = await openPopup();
      assert.ok(await until(() => p.click('Agent:KIM', 'Share'), 15000), await p.text());
      await p.close();
    }
    assert.ok(
      await until(() => sw(`chrome.tabs.get(${tab}).then((t) => t.groupId !== -1 && chrome.tabGroups.get(t.groupId)).then((g) => g?.title === 'Agent:KIM')`)),
      'shared with KIM',
    );
    assert.equal((await requests()).length, 0);
    await closeTab(tab);
  });
