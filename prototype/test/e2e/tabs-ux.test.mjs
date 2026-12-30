// Extension mode tab UX: a session opens no empty tab of its own, and the agent can label its tab group.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startServer } from '../../../fixtures/server.mjs';
import { startRelay } from '../../src/relay.ts';
import { Controller } from '../../src/controller.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

const PORT = 9382;
let srv, chromium, browser, c, swEval;
const relayLogs = [];
before(async () => {
  srv = await startServer({ port: 0 });
  const token = randomBytes(16).toString('hex');
  const relay = startRelay({ port: PORT, token, timeoutMs: 30000, log: (message) => relayLogs.push(message) });
  chromium = await launchWithExtension({ token, port: PORT });
  browser = await relay;
  const { targetInfos } = await chromium.conn.send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${chromium.extensionId}/`)); // new Chrome runs built-in extension workers too
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
  swEval = async (expr) =>
    (await chromium.conn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
  c = new Controller(browser, { front: false, project: '/work/connected-things' });
  await c.init();
});
after(async () => {
  await browser?.close().catch(() => {});
  await chromium?.close();
  await srv?.close();
});

const groups = () => swEval('chrome.tabGroups.query({}).then((gs) => gs.map((g) => g.title))');
const groupedUrls = () => swEval('chrome.tabs.query({}).then((ts) => ts.filter((t) => t.groupId !== -1).map((t) => t.pendingUrl || t.url))');

test('the relay reports the build of the running extension', async () => {
  const build = await swEval('chrome.runtime.getManifest().version_name');
  assert.match(build, /\(\d{4}-.*Z; [a-f0-9]{12}\)/);
  assert.ok(relayLogs.includes(`[bopbop] extension build: ${JSON.stringify(build)}`));
});

test('init opens no tab', async () => {
  assert.equal(c.tabs.size, 0);
  assert.deepEqual(await groupedUrls(), []);
});

test('tools that need a tab say so when none is open', async () => {
  await assert.rejects(c.snapshot({}), /no tab open/);
});

test('labeling before any group exists describes the future name', async () => {
  assert.equal(await c.setLabel('NEXT'), 'new tab groups will be named Agent:NEXT');
  assert.deepEqual(await groups(), []);
  await c.setLabel('');
  await c.init(); // Restore the initial naming notice for the following test.
});

test('navigate with no tab opens exactly one tab, at the URL', async () => {
  assert.match(await c.navigate(`${srv.base}/login-form/`), /Sign in/);
  assert.equal(c.tabs.size, 1);
  const urls = await groupedUrls();
  assert.equal(urls.length, 1);
  assert.match(urls[0], /login-form/);
});

test('the group is named after the project and slot, and the agent is asked once to name it', async () => {
  // port 9382 is outside 9333-9362: its last two digits give the number
  assert.deepEqual(await groups(), ['Agent:CT82']);
  assert.match(c.takeNotice(), /^your tab group is Agent:CT82; name it for your task: tabs action=label/);
  assert.equal(c.takeNotice(), '');
});

test('label renames the agent group: letters, digits or emoji, 1-5 of them', async () => {
  assert.equal(await c.setLabel('ALD'), 'tab group: Agent:ALD');
  assert.deepEqual(await groups(), ['Agent:ALD']);
  await c.setLabel('🧪🔥');
  assert.deepEqual(await groups(), ['Agent:🧪🔥']);
  await assert.rejects(c.setLabel('two words'), /1-5 letters, digits or emoji/);
  await assert.rejects(c.setLabel('TOOLONG'), /1-5 letters, digits or emoji/);
  assert.deepEqual(await groups(), ['Agent:🧪🔥']);
});

test('an empty label restores the default title', async () => {
  await c.setLabel('');
  assert.deepEqual(await groups(), ['Agent:CT82']);
});

const colors = () => swEval('chrome.tabGroups.query({}).then((gs) => gs.map((g) => g.title + "/" + g.color))');

test('color sets the tab group color; a color alone keeps the label', async () => {
  assert.equal(await c.setLabel('GW44', 'green'), 'tab group: Agent:GW44 (green)');
  assert.deepEqual(await colors(), ['Agent:GW44/green']);
  await c.setLabel(undefined, 'orange');
  assert.deepEqual(await colors(), ['Agent:GW44/orange']);
  await c.setLabel('ALD');
  assert.deepEqual(await colors(), ['Agent:ALD/orange']); // a label alone keeps the color
  await assert.rejects(c.setLabel(undefined, 'teal'), /color must be one of/);
  assert.deepEqual(await colors(), ['Agent:ALD/orange']);
});

test('after a service-worker restart, a new tab joins our colored group', async () => {
  await swEval('bbmForget()');
  await c.newTab(`${srv.base}/login-form/?color=1`);
  assert.deepEqual(await colors(), ['Agent:ALD/orange']);
  await c.setLabel('', 'purple');
  assert.deepEqual(await colors(), ['Agent:CT82/purple']);
});

test('after a service-worker restart, a new tab joins the group with our title instead of a second one', async () => {
  await swEval('bbmForget()');
  await c.newTab(`${srv.base}/login-form/?again=1`);
  assert.deepEqual(await groups(), ['Agent:CT82']);
});

test('duplicate copies sessionStorage, joins the agent group, and leaves the user tab active', async () => {
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/login-form/')}, active: true }).then((t) => t.id)`);
  await c.navigate(`${srv.base}/agent-ux/?s=1#signin`);
  await c.navigate(`${srv.base}/agent-ux/`);
  const dup = await c.duplicateTab();
  assert.equal(await c.evaluate({ expression: 'document.getElementById("auth").textContent' }), 'signed in');
  const dupId = +c.tabs.get(dup).targetId;
  assert.notEqual(await swEval(`chrome.tabs.get(${dupId}).then((t) => t.groupId)`), -1);
  assert.equal(await swEval('chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((t) => t[0]?.id)'), userTab);
});

test('a Chrome rename failure is reported instead of claiming the group was renamed', async () => {
  const previous = c.label;
  const before = await groups();
  // Chrome refuses the update (not a closed group: that one is forgotten, see below)
  await swEval('(globalThis.__update = chrome.tabGroups.update, chrome.tabGroups.update = () => Promise.reject(new Error("tab group update failed")), 1)');
  try {
    await assert.rejects(c.setLabel('FAIL'), /group/i);
  } finally {
    await swEval('(chrome.tabGroups.update = globalThis.__update, 1)');
  }
  assert.equal(c.label, previous);
  assert.deepEqual(await groups(), before);
});

test('when the current tab closes, the tab used before it becomes current', async () => {
  const [a, b] = [await c.newTab(`${srv.base}/login-form/?a`), await c.newTab(`${srv.base}/login-form/?b`)];
  await c.newTab(`${srv.base}/login-form/?last`);
  await c.selectTab(a);
  await c.selectTab(b);
  await c.closeTab(b);
  assert.equal(c.current, a);
  const [x, y] = [await c.newTab(`${srv.base}/login-form/?x`), await c.newTab(`${srv.base}/login-form/?y`)];
  await c.newTab(`${srv.base}/login-form/?last2`);
  await c.selectTab(x);
  await c.selectTab(y);
  await swEval(`chrome.tabs.remove(${+c.tabs.get(y).targetId})`); // closed by the user or the page
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(c.current, x);
});

test('an agent tab moved to a browser page (chrome://) fails with a clear message', async () => {
  const sid = await c.newTab(`${srv.base}/login-form/`);
  await swEval(`chrome.tabs.update(${+c.tabs.get(sid).targetId}, {url: 'chrome://version/'})`);
  await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(c.snapshot({}), /browser page chrome:\/\/version.*navigate it to a web page or pick another tab/);
});

test('a download from an agent tab reports the saved path and size', async () => {
  await c.newTab(`${srv.base}/agent-ux/`);
  const r = (await c.act([{ click: 'text=Export CSV' }], { snapshot: 'none' })).text;
  const m = /download saved (.+?) \((\d+) bytes\)/.exec(r);
  assert.ok(m, r);
  assert.equal(readFileSync(m[1], 'utf8'), 'name,score\nALD,3.7\n');
});

test('a blob: download (Bing Webmaster export) is reported', async () => {
  await c.newTab(`${srv.base}/agent-ux/`);
  const r = (await c.act([{ click: 'text=Export blob' }], { snapshot: 'none' })).text;
  const m = /download saved (.+?) \((\d+) bytes\)/.exec(r);
  assert.ok(m, r);
  assert.equal(readFileSync(m[1], 'utf8'), 'name,score\nBLB,1\n');
});

test('a download whose referrer is only the origin (GSC export) is reported', async () => {
  await c.newTab(`${srv.base}/agent-ux/`);
  const r = (await c.act([{ click: 'text=Export origin referrer' }], { snapshot: 'none' })).text;
  assert.match(r, /download saved .+ \(\d+ bytes\)/);
});

test('a download the user starts while the agent works is not reported to the agent', async () => {
  await c.newTab(`${srv.base}/agent-ux/`);
  await c.act([{ press: 'Tab' }], { snapshot: 'none' }); // agent input just now
  // not from an agent tab (no referrer): e.g. the user's own tab, another extension
  await swEval(`chrome.downloads.download({url: ${JSON.stringify(srv.base + '/agent-ux/report.csv?user')}})`);
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepEqual(
    [...c.downloads.values()].filter((d) => /\?user/.test(d.url || '')),
    [],
  );
});

test('a download from a user tab on the same site, right after agent input, is not reported', async () => {
  const userUrl = `${srv.base}/agent-ux/?user-tab`;
  await swEval(`chrome.tabs.create({ url: ${JSON.stringify(userUrl)}, active: false }).then((t) => t.id)`);
  await new Promise((r) => setTimeout(r, 800));
  const { targetInfos } = await chromium.conn.send('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'page' && x.url === userUrl);
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  await c.newTab(`${srv.base}/agent-ux/`);
  await c.act([{ press: 'Tab' }], { snapshot: 'none' }); // agent input just now, in its own tab on the same origin
  const before = new Set(c.downloads.keys());
  // the user exports from their own tab: blob: URL, no referrer (as Bing does)
  await chromium.conn.send('Runtime.evaluate', { expression: `document.getElementById('export-blob').click()`, userGesture: true }, sessionId);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(
    [...c.downloads.keys()].filter((id) => !before.has(id)),
    [],
  );
});

test('a download the user starts in an idle agent tab is not reported', async () => {
  const url = `${srv.base}/agent-ux/?idle-agent-tab`;
  await c.newTab(url);
  await new Promise((r) => setTimeout(r, 10_500)); // no agent input for longer than the window
  const { targetInfos } = await chromium.conn.send('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'page' && x.url === url);
  const { sessionId } = await chromium.conn.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const before = new Set(c.downloads.keys());
  // the user clicks Export in the agent's tab
  await chromium.conn.send('Runtime.evaluate', { expression: `document.getElementById('export-blob').click()`, userGesture: true }, sessionId);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(
    [...c.downloads.keys()].filter((id) => !before.has(id)),
    [],
  );
});

test('label after the user closed our tab group still works (no "No group with id")', async () => {
  await c.newTab(`${srv.base}/login-form/?regroup`);
  await swEval(
    'chrome.tabGroups.query({}).then((gs) => Promise.all(gs.map((g) => chrome.tabs.query({ groupId: g.id }).then((ts) => chrome.tabs.ungroup(ts.map((t) => t.id))))))',
  );
  const r = await c.setLabel('NEW').catch((e) => e.message);
  assert.equal(r, 'new tab groups will be named Agent:NEW'); // true: no group exists now
  await c.newTab(`${srv.base}/login-form/?regroup2`);
  assert.ok((await groups()).includes('Agent:NEW'), JSON.stringify(await groups()));
});

test('file:// in extension mode is refused at once with what to do', async () => {
  await assert.rejects(c.navigate('file:///tmp/x.html'), /file:\/\/ pages cannot be opened in extension mode.*http/);
});

const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  let v;
  while (!(v = await fn()) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  return v;
};
const agentGroup = () => swEval("chrome.tabGroups.query({}).then((gs) => gs.find((g) => g.title.startsWith('Agent:'))?.id)");

test('a user tab dragged into the agent group is shared with the agent; dragged out, it is taken back', async () => {
  await c.newTab(`${srv.base}/login-form/?agent-side`);
  c.takeNotice();
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?mine')}, active: false }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  assert.doesNotMatch(await c.listTabs(), /\?mine/); // not shared yet: the agent does not see it
  await swEval(`chrome.tabs.group({ groupId: ${await agentGroup()}, tabIds: [${userTab}] })`);
  const line = await until(async () => (await c.listTabs()).split('\n').find((l) => l.includes('?mine')));
  assert.ok(line, await c.listTabs());
  assert.match(c.takeNotice(), /the user shared tab t\d+ "Listing cards" .*\?mine/);
  const sid = /(t\d+)/.exec(line)[1];
  assert.match(await c.snapshot({ tab: sid }), /Used laptops/);

  await swEval(`chrome.tabs.ungroup(${userTab})`);
  assert.ok(await until(async () => !(await c.listTabs()).includes('?mine')), await c.listTabs());
  assert.match(c.takeNotice(), new RegExp(`the user took back tab ${sid}`));
  await assert.rejects(c.snapshot({ tab: sid }), /no tab|not an agent tab|took back/);
  assert.equal(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.id, () => null)`), userTab); // still open
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('a tab a page in an agent tab opened is not counted as shared when Chrome groups it', async () => {
  const agentSid = await c.newTab(`${srv.base}/login-form/?opener`);
  const agentId = +c.tabs.get(agentSid).targetId;
  const child = await swEval(
    `chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?child')}, openerTabId: ${agentId}, active: false }).then((t) => t.id)`,
  );
  await swEval(`chrome.tabs.group({ groupId: ${await agentGroup()}, tabIds: [${child}] })`);
  await new Promise((r) => setTimeout(r, 500));
  assert.doesNotMatch(await c.listTabs(), /\?child/);
  await swEval(`chrome.tabs.remove(${child})`);
});

test('the toolbar button shares the current user tab and takes it back on the next click', async () => {
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?button')}, active: false }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  c.takeNotice();
  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmToolbarClick(t))`);
  assert.ok(await until(async () => (await c.listTabs()).includes('?button')), await c.listTabs());
  assert.match(c.takeNotice(), /the user shared tab/);
  assert.equal(await swEval(`chrome.action.getBadgeText({ tabId: ${userTab} })`), 'AI');
  assert.equal(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.groupId)`), await agentGroup());

  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmToolbarClick(t))`);
  assert.ok(await until(async () => !(await c.listTabs()).includes('?button')), await c.listTabs());
  assert.equal(await swEval(`chrome.action.getBadgeText({ tabId: ${userTab} })`), '');
  assert.equal(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.groupId)`), -1);
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('right-click on a page offers "Share this tab with Agent:…"; on a shared tab, "Stop sharing"', async () => {
  await c.newTab(`${srv.base}/login-form/?menu-agent`);
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?rclick')}, active: true }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  const menu = () => swEval('globalThis.bbmMenu.items()');
  const share = await until(async () => (await menu()).find((i) => i.visible && i.id.startsWith('share:')));
  assert.match(share?.title || '', /^Share this tab with Agent/, JSON.stringify(await menu()));
  c.takeNotice();
  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmMenu.click(${JSON.stringify(share.id)}, t))`);
  assert.ok(await until(async () => (await c.listTabs()).includes('?rclick')), await c.listTabs());
  assert.match(c.takeNotice(), /the user shared tab/);
  const stop = await until(async () => (await menu()).find((i) => i.visible && i.id === 'unshare'));
  assert.equal(stop?.title, 'Stop sharing this tab with the agent');
  assert.ok(!(await menu()).some((i) => i.visible && i.id.startsWith('share:'))); // already shared
  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmMenu.click('unshare', t))`);
  assert.ok(await until(async () => !(await c.listTabs()).includes('?rclick')));
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('the right-click menu follows the focused window, not only the last activated tab', async () => {
  const menu = () => swEval('globalThis.bbmMenu.items()');
  const w1 = await swEval(`chrome.windows.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?focus-one')}, focused: true }).then((w) => w.id)`);
  const t1 = await swEval(`chrome.tabs.query({ windowId: ${w1} }).then((ts) => ts[0].id)`);
  await until(() => swEval(`chrome.tabs.get(${t1}).then((t) => t.status === 'complete')`));
  await swEval(`chrome.tabs.get(${t1}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
  assert.ok(await until(async () => (await menu()).some((i) => i.visible && i.id === 'unshare')), JSON.stringify(await menu()));
  const w2 = await swEval(`chrome.windows.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?focus-two')}, focused: true }).then((w) => w.id)`);
  assert.ok(await until(async () => (await menu()).some((i) => i.visible && i.id.startsWith('share:'))), JSON.stringify(await menu()));
  await swEval(`globalThis.bbmMenu.focus(${w1})`); // the user moves to window 1: no tab is activated (headless Chrome fires no focus event)
  assert.ok(await until(async () => (await menu()).some((i) => i.visible && i.id === 'unshare')), JSON.stringify(await menu()));
  await swEval(`chrome.windows.remove(${w2})`);
  await swEval(`chrome.windows.remove(${w1})`);
});

test('after a service-worker restart, a tab the user had shared is given back (ungrouped), so cleanup never closes it', async () => {
  await c.newTab(`${srv.base}/login-form/?rs-agent`);
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?restart')}, active: false }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmToolbarClick(t))`);
  assert.ok(await until(async () => (await c.listTabs()).includes('?restart')), await c.listTabs());
  await swEval('globalThis.bbmRestart()'); // in-memory state gone, as after a worker restart; storage.session stays
  assert.equal(await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.groupId === -1)`)), true);
  assert.equal(await swEval(`chrome.action.getBadgeText({ tabId: ${userTab} })`), '');
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('the agent asks for a tab: the user gets a notification with Share; the agent learns nothing until then', async () => {
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?asked')}, active: false }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  // a default name says nothing to the user: the agent must name itself first
  await c.setLabel('');
  await assert.rejects(c.requestTab('listing-cards'), /tabs action=label label=/);
  assert.deepEqual(await swEval('globalThis.bbmRequests()'), []);
  await c.setLabel('ASK');
  const asked = await c.requestTab('listing-cards', 'to read the prices');
  const none = await c.requestTab('no-such-site.example');
  assert.match(asked, /Right-click the listing-cards page → Share this tab with Agent:ASK\. Or, while the bopbop icon shows a number, click it → Share\./);
  // an older extension has no popup: a click on its icon would share the current tab at once
  const { conn } = c.browser;
  const send = conn.send;
  conn.send = async (method, ...rest) => (method === 'Bbm.requestTab' ? {} : send.call(conn, method, ...rest));
  assert.doesNotMatch(await c.requestTab('listing-cards'), /icon/);
  conn.send = send;
  // the same answer whether or not a tab matches: the agent does not learn which tabs are open
  assert.equal(asked.replaceAll('listing-cards', 'X'), none.replaceAll('no-such-site.example', 'X'));
  assert.doesNotMatch(await c.listTabs(), /\?asked/);
  // one pending request per agent: the second replaced the first
  const req = await swEval(`globalThis.bbmRequests()`);
  assert.equal(req.length, 1, JSON.stringify(req));
  assert.equal(req[0].tabId, null);
  assert.match(req[0].message, /no-such-site\.example/);
  await c.requestTab('listing-cards', 'to read the prices');
  const [match] = await swEval(`globalThis.bbmRequests()`);
  assert.equal(match.tabId, userTab, JSON.stringify(match));
  assert.match(match.message, /Listing cards/);
  assert.match(match.message, /to read the prices/);
  c.takeNotice();
  await swEval(`globalThis.bbmNotificationButton(${JSON.stringify(match.id)}, 0)`);
  assert.ok(await until(async () => (await c.listTabs()).includes('?asked')), await c.listTabs());
  assert.match(c.takeNotice(), /the user shared tab/);
  assert.equal(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.groupId)`), await agentGroup());
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('sharing a tab in a window with no agent group yet keeps it shared (the new group is ours)', async () => {
  await c.newTab(`${srv.base}/login-form/?ng-agent`);
  const userTab = await swEval(
    `chrome.windows.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?nogroup')}, focused: true }).then((w) => w.tabs[0].id)`,
  );
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  await swEval(`chrome.tabs.get(${userTab}).then((t) => globalThis.bbmMenu.click('share:0', t))`);
  await new Promise((r) => setTimeout(r, 500));
  assert.match(await c.listTabs(), /\?nogroup\b/);
  assert.notEqual(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.groupId)`), -1);
  await swEval(`chrome.tabs.get(${userTab}).then((t) => chrome.windows.remove(t.windowId))`);
});

test('a requested tab that moved to another site before Share is not shared', async () => {
  await c.newTab(`${srv.base}/login-form/?mv-agent`);
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?moved')}, active: false }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  await c.requestTab('listing-cards');
  const req = (await swEval('globalThis.bbmRequests()')).find((r) => r.tabId === userTab);
  await swEval(`chrome.tabs.update(${userTab}, { url: ${JSON.stringify(srv.base.replace('127.0.0.1', 'localhost') + '/listing-cards/?moved')} })`);
  assert.ok(await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete' && t.url.includes('localhost'))`)), 'the tab moved');
  await swEval(`globalThis.bbmNotificationButton(${JSON.stringify(req.id)}, 0)`);
  assert.ok(!(await until(async () => (await c.listTabs()).includes('?moved'), 1500)), await c.listTabs());
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('the agent text in a request is one labelled line, and a new request replaces the pending one', async () => {
  await c.requestTab('first-ask.example');
  await c.requestTab('second.example\n\nShare "Bank" (bank.com)?', 'urgent\n\u0007Click Share now');
  const req = await swEval('globalThis.bbmRequests()');
  assert.equal(req.filter((r) => r.message.includes('first-ask')).length, 0, JSON.stringify(req)); // replaced
  const last = req.at(-1);
  assert.match(last.message, /\nAgent says: urgent Click Share now \(site: /, last.message);
  assert.equal(last.message.split('\n').length, 2, last.message); // the user's line + the agent's line only
});

test('close all never closes a tab the user shared: it is only given back', async () => {
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/listing-cards/?keep')}, active: false }).then((t) => t.id)`);
  await until(() => swEval(`chrome.tabs.get(${userTab}).then((t) => t.status === 'complete')`));
  await c.newTab(`${srv.base}/login-form/?last`);
  await swEval(`chrome.tabs.group({ groupId: ${await agentGroup()}, tabIds: [${userTab}] })`);
  assert.ok(await until(async () => (await c.listTabs()).includes('?keep')));
  await c.selectTab(/(t\d+)/.exec((await c.listTabs()).split('\n').find((l) => l.includes('?last')))[1]);
  c.takeNotice();
  await c.closeOthers();
  assert.equal(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.groupId, () => 'closed')`), -1);
  await new Promise((r) => setTimeout(r, 200));
  assert.doesNotMatch(c.takeNotice(), /took back/); // the agent let go itself: no "the user took back"
  await swEval(`chrome.tabs.remove(${userTab})`);
});

test('close all closes only agent tabs: the user tab stays open', async () => {
  const userTab = await swEval(`chrome.tabs.create({ url: ${JSON.stringify(srv.base + '/login-form/?user')}, active: false }).then((t) => t.id)`);
  await c.newTab(`${srv.base}/login-form/?one`);
  await c.newTab(`${srv.base}/login-form/?two`);
  await c.closeOthers();
  assert.equal(c.tabs.size, 1);
  assert.equal(await swEval(`chrome.tabs.get(${userTab}).then((t) => t.id, () => null)`), userTab);
  assert.equal((await c.listTabs()).split('\n').length, 1);
});

test('fetch through the relay sends the page origin', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  assert.match(await c.fetch({ url: '/listing-cards/', selector: 'li.card', fields: { id: '@data-id' } }), /"rows":\[\{"id":"101"\}/);
});
