// A tab the user shares (extension mode) still obeys the allowlist: outside it the tab is given back,
// inside it the tab is attached at once so Fetch interception guards where it goes next.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../../src/controller.ts';

function fakeBrowser() {
  const b = { closed: [], attached: [], targets: new Map() };
  b.onTabCreated = (fn) => (b.created = fn);
  b.onTabChanged = (fn) => (b.changed = fn);
  b.onTabDestroyed = () => {};
  b.listTabs = () => [];
  b.closeTab = async (id) => b.closed.push(id);
  b.attach = async (id) => {
    b.attached.push(id);
    throw new Error('no real browser');
  };
  return b;
}

test('a shared tab outside the allowlist is given back, not exposed to the agent', async () => {
  const b = fakeBrowser();
  const c = new Controller(b, { allow: ['http://127.0.0.1:1'] });
  b.created({ targetId: '9', type: 'page', url: 'https://bank.example/', title: 'Bank', shared: true });
  assert.deepEqual(b.closed, ['9']); // the extension ungroups a shared tab on close, never closes it
  assert.equal(c.byTarget.has('9'), false);
  assert.match(c.takeNotice(), /outside the allowlist/);
});

test('a shared tab inside the allowlist is attached at once (Fetch interception guards its navigations)', async () => {
  const b = fakeBrowser();
  const c = new Controller(b, { allow: ['http://127.0.0.1:1'] });
  b.created({ targetId: '7', type: 'page', url: 'http://127.0.0.1:1/x', title: 'X', shared: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(b.attached, ['7']);
  assert.match(c.takeNotice(), /the user shared tab t\d+ "X"/);
});

test('a popup outside the allowlist never becomes a tab the agent can use, even before Chrome closes it', async () => {
  const b = fakeBrowser();
  const c = new Controller(b, { allow: ['http://127.0.0.1:1'] });
  b.created({ targetId: '1', type: 'page', url: 'http://127.0.0.1:1/', title: 'Opener' });
  b.created({ targetId: '2', type: 'page', url: 'https://bank.example/', title: 'Bank', openerId: '1' });
  assert.deepEqual(b.closed, ['2']);
  assert.equal(c.byTarget.has('2'), false);
  assert.deepEqual(c.popups, []);
});

test('an unattached tab that moves outside the allowlist is not attached or listed while it closes', async () => {
  const b = fakeBrowser();
  const c = new Controller(b, { allow: ['http://127.0.0.1:1'] });
  b.created({ targetId: '1', type: 'page', url: 'http://127.0.0.1:1/', title: 'Fine' });
  await new Promise((r) => setTimeout(r, 10));
  const sid = c.byTarget.get('1');
  const moved = { targetId: '1', type: 'page', url: 'https://bank.example/', title: 'Bank' };
  b.changed(moved);
  b.listTabs = () => [moved];
  b.attached.length = 0;
  await assert.rejects(c.tab(sid), /outside the allowlist/);
  await assert.rejects(c.selectTab(sid), /outside the allowlist/);
  assert.deepEqual(b.attached, []);
  assert.equal(await c.listTabs(), '');
});

test('an attached tab that lands outside the allowlist anyway is rejected; browser and error pages are not', async () => {
  const b = fakeBrowser();
  b.mode = 'extension';
  b.conn = { on() {}, send: async () => ({}) };
  const c = new Controller(b, { allow: ['http://127.0.0.1:1'] });
  b.created({ targetId: '1', type: 'page', url: 'http://127.0.0.1:1/', title: 'Fine' });
  await new Promise((r) => setTimeout(r, 10));
  const sid = c.byTarget.get('1');
  c.tabs.get(sid).tab = { resumePending: false, dispose() {} }; // attached
  for (const url of ['chrome-error://chromewebdata/', 'chrome://newtab/', 'about:blank']) b.changed({ targetId: '1', type: 'page', url, title: '' });
  assert.deepEqual(b.closed, []);
  b.changed({ targetId: '1', type: 'page', url: 'https://bank.example/', title: 'Bank' });
  assert.deepEqual(b.closed, ['1']);
  await assert.rejects(c.tab(sid), /outside the allowlist/);
});
