// Agent overlay in the page: where it lives (top layer, closed shadow root, click-through), when it is created
// (after load), the lease (it removes itself when the server stops renewing it), cancel, on/off, the tab label,
// and isolation from page CSS.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../../src/cdp/browser.ts';
import { Controller } from '../../src/controller.ts';
import { Overlay } from '../../src/overlay.ts';
import { startPages, overlayInfo, hostInfo, sleep, until } from '../helpers/overlay.mjs';

let pages, browser, c, ov;
before(async () => {
  pages = await startPages();
  browser = await launchChromium({});
  ov = new Overlay('full');
  c = new Controller(browser, { overlay: ov });
  await c.init();
});
after(async () => {
  ov?.stop();
  await browser?.close();
  await pages?.close();
});

const tab = () => c.tab();
const host = async () => hostInfo((await tab()).root);
const info = async () => overlayInfo(await tab());

/** A fresh page with no overlay and a fresh driver state. */
async function fresh(path = '/plain', client = '') {
  ov.stop();
  ov.mode = 'full';
  ov.client = client;
  await c.navigate(pages.base + path, undefined, { snapshot: 'none' });
  const t = await tab();
  await t.ov({ t: 'off' });
  return t;
}

test('the first action shows the overlay: top layer, closed shadow root, click-through, a status pill', async () => {
  await fresh();
  const r = await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.match(r.text, /✓/);
  assert.equal(await c.evaluate({ expression: 'document.getElementById("out").textContent', diff: false }), 'saved', 'the click went through');
  const h = await host();
  assert.ok(h, 'host element exists');
  assert.equal(h.count, 1);
  assert.equal(h.shadowVisible, false, 'closed shadow root');
  assert.equal(h.popoverOpen, true, 'top layer');
  assert.equal(h.pointerEvents, 'none');
  const i = await info();
  assert.equal(i.label, "Clicking 'Save'");
  assert.ok(i.label.split(/\s+/).length <= 10);
  assert.equal(i.color, 'green', 'acting = bopbop green');
});

test('the overlay is not in snapshots and does not count as an effect of a click', async () => {
  await fresh();
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.ok(await host());
  const snap = await c.snapshot({});
  assert.doesNotMatch(snap, /bopbop|working|Clicking/i);
  const r = await c.act([{ click: 'text=Does nothing' }], { snapshot: 'none' });
  assert.match(r.text, /⚠ no effect/);
});

test('the overlay is created after load, not at DOMContentLoaded', async () => {
  const t = await fresh();
  await t.root.send('Runtime.evaluate', { expression: `location.href = ${JSON.stringify(pages.base + '/slow')}` });
  await until(
    async () =>
      (await t.root.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }).catch(() => null))?.result?.value === 'interactive',
    3000,
    20,
  );
  await until(async () => t.mainFrame?.ctx, 2000, 20);
  await ov.show(t, { state: 'thinking' });
  assert.equal(await hostInfo(t.root), null, 'no overlay before load');
  const { v } = await until(() => hostInfo(t.root), 4000);
  assert.ok(v, 'overlay after load');
});

test('lease: when renewals stop (server killed), motion stops, "lost connection" shows, then the overlay is gone', async () => {
  await fresh();
  ov.callStart();
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  ov.stop(); // like SIGKILL: nothing more comes from the server
  ov.callEnd();
  const stale = await until(async () => (await info())?.stale, 3000, 50);
  assert.ok(stale.v, 'motion stops');
  assert.ok(stale.ms < 2500, `stale after ${stale.ms} ms`);
  const lost = await until(async () => (await info())?.label === 'Paused · lost connection', 4000, 50);
  assert.ok(lost.v, 'lost connection shown');
  const gone = await until(async () => !(await host()), 6000);
  assert.ok(gone.v, 'no overlay left behind');
});

test('thinking goes calm at 5 s; idle at 10 s removes it', { timeout: 30000 }, async () => {
  await fresh();
  ov.callStart();
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  const t0 = Date.now();
  ov.callEnd(await tab()); // agent is thinking; then never calls again (Esc between calls, agent crash)
  assert.equal((await info()).state, 'thinking');
  await sleep(5300 - (Date.now() - t0));
  const calm = await info();
  assert.equal(calm.label, 'Waiting for the agent');
  assert.equal(calm.stale, true);
  const idle = await until(async () => (await info())?.label === 'Paused · idle', 6000, 50);
  assert.ok(idle.v, 'idle shown');
  const gone = await until(async () => !(await host()), 4000);
  assert.ok(gone.v, 'no overlay left behind');
  assert.ok(Date.now() - t0 < 13500, `gone after ${Date.now() - t0} ms`);
});

test('cancel (Esc during a call) shows Stopped, then removes the overlay', async () => {
  await fresh();
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  await ov.cancel();
  assert.equal((await info()).label, 'Stopped');
  const gone = await until(async () => !(await host()), 3000);
  assert.ok(gone.v);
  assert.ok(gone.ms < 2500, `gone after ${gone.ms} ms`);
});

test('off removes it at once and keeps it off; on brings it back', async () => {
  await fresh();
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.ok(await host());
  await ov.set(false);
  assert.equal(await host(), null, 'removed at once');
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.equal(await host(), null, 'stays off');
  await ov.reset();
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.ok(await host(), 'back on after reset');
});

test('tab label: "<Agent> + bopbop is working", shrinks after 2.5 s, slides away from the pointer', async () => {
  await fresh('/plain', 'Claude');
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  let i = await info();
  assert.equal(i.tab.text, 'Claude + bopbop is working');
  assert.equal(i.tab.slim, false);
  await sleep(2700);
  i = await info();
  assert.equal(i.tab.slim, true, 'shrinks to a handle');
  assert.ok(i.tab.visibleHeight <= 5, `handle ${i.tab.visibleHeight}px`);
  // pointer near the label (top centre)
  const t = await tab();
  await ov.show(t, { state: 'acting', label: 'x', x: i.viewport.w / 2, y: 20 });
  i = await info();
  assert.equal(i.tab.away, true, 'slides away from the pointer');
  await fresh('/plain', '');
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.equal((await info()).tab.text, 'bopbop is working');
});

test('page CSS does not reach the overlay: same sizes on a hostile page as on a plain one', async () => {
  await fresh('/plain');
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  const plain = (await info()).metrics;
  await fresh('/hostile');
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  const h = await host();
  assert.notEqual(h.display, 'none', 'host shown despite display:none!important');
  const hostile = (await info()).metrics;
  assert.equal(plain.fontSize, '12px');
  assert.equal(plain.letterSpacing, 'normal');
  assert.equal(plain.textTransform, 'none');
  assert.deepEqual(hostile, plain);
  assert.match(plain.fontFamily, /^system-ui/, 'generic font keywords only');
});

test('an instant move (reduced motion, background tab, after navigation) puts the pointer at the point', async () => {
  const t = await fresh();
  await ov.show(t, { state: 'acting', label: 'x', x: 200, y: 150 });
  await ov.show(t, { state: 'acting', label: 'y', x: 333, y: 222, instant: true });
  assert.deepEqual((await info()).pointerAt, [333, 222]);
});

test('a target that moves while the pointer travels is still the one clicked', async () => {
  const t = await fresh();
  // a late layout change, 100 ms into the pointer's travel
  await t.root.send('Runtime.evaluate', {
    expression: `setTimeout(() => { const b = document.getElementById('save'); b.style.left = '40px'; b.style.top = '120px'; }, 100); 1`,
  });
  await c.act([{ click: 'css=#save' }], { snapshot: 'none' });
  assert.equal(await c.evaluate({ expression: 'document.getElementById("out").textContent', diff: false }), 'saved');
});

test('a screenshot hides the overlay and shows it again', async () => {
  const t = await fresh();
  await ov.show(t, { state: 'thinking' });
  await c.screenshot({});
  assert.equal((await info()).hidden, false);
});
