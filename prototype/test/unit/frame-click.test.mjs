// Clicks inside child frames: the point is measured again until stable, a target that went away fails the
// click, and a press that did not reach the element (hit-test data of other-process frames can lag a fresh
// load) is retried once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tab } from '../../src/cdp/tab.ts';

function tabWithChild(call) {
  const sent = [];
  const session = { id: 's1', send: async (m, p) => (m === 'Input.dispatchMouseEvent' && sent.push(p.type), {}) };
  const tab = new Tab({}, 't1', session);
  tab.mainFrameId = 'main';
  tab.frames = new Map([
    ['main', { id: 'main', prefix: '', session }],
    ['child', { id: 'child', parentId: 'main', prefix: 'f1', session }],
  ]);
  tab.prefixes = new Map([
    ['', 'main'],
    ['f1', 'child'],
  ]);
  tab.frameOffset = async () => ({ x: 0, y: 0 });
  tab.call = call;
  return { tab, sent };
}

test('a frame element that is gone on the second measure fails the click (no click at old coordinates)', async () => {
  let n = 0;
  const { tab, sent } = tabWithChild(async (fid, fn) => {
    if (fn === 'point') return n++ === 0 ? { x: 5, y: 5 } : { error: 'element f1e1 is hidden' };
    return true;
  });
  await assert.rejects(tab.click('f1e1'), /hidden/);
  assert.deepEqual(sent, []);
});

test('a press in a frame that missed the element is retried once', async () => {
  let checks = 0;
  const { tab, sent } = tabWithChild(async (fid, fn) => {
    if (fn === 'point') return { x: 5, y: 5 };
    if (fn === 'hitResult') return checks++ > 0;
    return true;
  });
  await tab.click('f1e1');
  assert.deepEqual(sent, ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseMoved', 'mousePressed', 'mouseReleased']);
});

test('a press in a frame that hit the element is not repeated', async () => {
  const { tab, sent } = tabWithChild(async (fid, fn) => (fn === 'point' ? { x: 5, y: 5 } : true));
  await tab.click('f1e1');
  assert.deepEqual(sent, ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

// A phone: the touch events go to the document under the finger, which is not always the one that is watched.
async function tapsFor(ref, point) {
  const { tab } = tabWithChild(async (fid, fn) => {
    if (fn === 'point') return { x: 5, y: 5, ...point };
    if (fn === 'hitWait') return { touched: false, clicked: false };
    return true;
  });
  tab.browser = { touch: true };
  tab.uncover = async () => false;
  let taps = 0;
  tab.tap = async () => void taps++;
  await tab.click(ref);
  return taps;
}
test('a tap that the page did not get is retried once', async () => assert.equal(await tapsFor('e1', {}), 2));
test('a tap on an iframe is not repeated: its document got the touch', async () => assert.equal(await tapsFor('e1', { frame: true }), 1));
test('a tap in a child frame is not repeated: another frame can cover it', async () => assert.equal(await tapsFor('f1e1', {}), 1));

test('a tap waits until the visible part of the page stands still, also sideways', async () => {
  const { tab } = tabWithChild(async () => true);
  const at = [];
  const xs = [0, 100, 100];
  const send = async (method, { touchPoints } = {}) => {
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { offsetX: xs.length > 1 ? xs.shift() : xs[0], offsetY: 0, clientHeight: 600 } };
    if (touchPoints[0]) at.push(touchPoints[0]);
    return {};
  };
  Object.defineProperty(tab, 'root', { value: { send } });
  await tab.tap(150, 50);
  assert.deepEqual(at, [{ x: 50, y: 50 }]);
});
