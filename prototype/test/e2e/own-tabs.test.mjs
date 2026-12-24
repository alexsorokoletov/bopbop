// The Android mode uses the user's own Chrome over plain CDP: the session must never see or touch the user's tabs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectCDP, launchChromium } from '../../src/cdp/browser.ts';
import { Controller } from '../../src/controller.ts';
import { sleep, until } from '../helpers/overlay.mjs';

let chrome, own, c, userTab;
before(async () => {
  chrome = await launchChromium();
  userTab = await chrome.createTab('data:text/html,<title>private</title>');
  own = await connectCDP(chrome.wsUrl, { ownOnly: true });
  c = new Controller(own);
  await c.init();
});
after(() => chrome?.close());
const userTabs = async () => (await chrome.conn.send('Target.getTargets')).targetInfos.filter((t) => t.targetId === userTab);

test('the user tabs are not listed, and the first navigate opens a new tab', async () => {
  assert.equal(own.listTabs().length, 0);
  assert.doesNotMatch(await c.listTabs(), /private/);
  await c.navigate('data:text/html,<title>agent</title><button>Go</button>');
  assert.equal(own.listTabs().length, 1);
  assert.equal((await userTabs())[0].title, 'private');
});
test('a tab the user opens later stays hidden', async () => {
  await chrome.createTab('data:text/html,<title>later</title>');
  await sleep(300);
  assert.doesNotMatch(await c.listTabs(), /later|private/);
});
test('a popup of an agent tab joins the session', async () => {
  await c.evaluate({ expression: `window.open('data:text/html,x') || window.open('about:blank'); 1` });
  await until(() => own.listTabs().length === 2, 3000);
  assert.equal(own.listTabs().length, 2);
});
test('direct access to a user tab is refused', async () => {
  await assert.rejects(async () => own.attach(userTab), /not a tab of this session/);
  await assert.rejects(async () => own.closeTab(userTab), /not a tab of this session/);
});
test('close closes the agent tabs and keeps the user tabs', async () => {
  await own.close();
  await sleep(300);
  const left = (await chrome.conn.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page').map((t) => t.title);
  assert.ok(left.includes('private') && left.includes('later'), left.join());
  assert.ok(!left.includes('agent'), left.join());
});
