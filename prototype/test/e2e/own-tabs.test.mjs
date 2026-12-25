// The Android mode uses the user's own Chrome over plain CDP: the session must never see or touch the user's tabs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectCDP, launchChromium } from '../../src/cdp/browser.ts';
import { runCall } from '../../src/call.ts';
import { Controller } from '../../src/controller.ts';
import { sleep, until } from '../helpers/overlay.mjs';

const tabs = new Set(); // the session's tab ids, kept across connections
let chrome, own, c, userTab;
before(async () => {
  chrome = await launchChromium();
  userTab = await chrome.createTab('data:text/html,<title>private</title>');
  own = await connectCDP(chrome.wsUrl, { own: tabs });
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
test('only downloads of an agent tab are reported', async () => {
  const save = (name) => `(() => { const a = document.createElement('a'); a.download = '${name}'; a.href = 'data:text/plain,x'; a.click(); return 1; })()`;
  const { sessionId } = await chrome.conn.send('Target.attachToTarget', { targetId: userTab, flatten: true });
  await chrome.conn.send('Runtime.evaluate', { expression: save('private.txt'), userGesture: true }, sessionId);
  await sleep(500);
  await c.navigate('data:text/html,<title>agent</title><a download="agent.txt" href="data:text/plain,x">Save</a>');
  const saved = await c.act([{ click: 'text=Save' }, { wait: 500 }]);
  assert.match(saved.text, /agent\.txt/);
  assert.deepEqual(
    [...c.downloads.values()].map((d) => d.name),
    ['agent.txt'],
  );
});
test('a tab whose creation is confirmed after the deadline still belongs to the session', async () => {
  const before = own.listTabs().length;
  const state = { expired: false };
  const opening = runCall(state, () => own.createTab('data:text/html,<title>late</title>'));
  state.expired = true;
  await opening.catch(() => {});
  assert.equal(own.listTabs().length, before + 1);
});
test('a tap is not repeated on a page that hides its events from everyone else', async () => {
  const hide = `let n = 0; for (const t of ['pointerdown', 'mousedown', 'click']) addEventListener(t, (e) => { e.stopImmediatePropagation(); if (t === 'click') document.title = 'clicks ' + ++n; }, true)`;
  own.touch = true;
  try {
    await c.navigate(`data:text/html,<title>agent</title><script>${encodeURIComponent(hide)}</script><button>Go</button>`);
    await c.act([{ click: 'text=Go' }, { wait: 500 }]);
    assert.equal(await c.evaluate({ expression: 'document.title' }), 'clicks 1');
  } finally {
    own.touch = false;
  }
});
test('after a dropped connection the session has its tabs again, and no tab of the user', async () => {
  const mine = own.listTabs().map((t) => t.targetId);
  const gone = mine[0];
  own.conn.close();
  await chrome.closeTab(gone); // closed while nobody listened
  await sleep(300);
  own = await connectCDP(chrome.wsUrl, { own: tabs });
  assert.deepEqual(new Set(own.listTabs().map((t) => t.targetId)), new Set(mine.slice(1)));
  assert.ok(!tabs.has(gone));
  await assert.rejects(async () => own.attach(userTab), /not a tab of this session/);
});
test('close closes the agent tabs and keeps the user tabs', async () => {
  await own.close();
  await sleep(300);
  const left = (await chrome.conn.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page').map((t) => t.title);
  assert.ok(left.includes('private') && left.includes('later'), left.join());
  assert.ok(!left.includes('agent') && !left.includes('late'), left.join());
});
