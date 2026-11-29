// A tab the user shares (extension mode) still obeys the allowlist: outside it the tab is given back,
// inside it the tab is attached at once so Fetch interception guards where it goes next.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../../src/controller.ts';

function fakeBrowser() {
  const b = { closed: [], attached: [], targets: new Map() };
  b.onTabCreated = (fn) => (b.created = fn);
  b.onTabChanged = () => {};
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
