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
