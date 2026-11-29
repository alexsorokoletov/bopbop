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
