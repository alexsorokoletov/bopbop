// Agent overlay, server side: the agent name in "<Agent> + bopbop is working" (from MCP clientInfo.name),
// the BBM_OVERLAY default, and the heartbeat that keeps the page overlay alive (the page removes it when it stops).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentName, overlayMode, Overlay } from '../../src/overlay.ts';

test('known MCP clients get their short name', () => {
  for (const [name, want] of [
    ['claude-code', 'Claude'],
    ['Claude Code', 'Claude'],
    ['claude-ai', 'Claude'],
    ['Claude Desktop', 'Claude'],
    ['codex-mcp-client', 'Codex'],
    ['Codex', 'Codex'],
    ['cursor-vscode', 'Cursor'],
    ['gemini-cli-mcp-client', 'Gemini'],
    ['GitHub Copilot', 'Copilot'],
    ['Visual Studio Code', 'Copilot'],
  ])
    assert.equal(agentName(name), want, name);
});

test('an unknown client is title-cased without mcp/client/cli suffixes and versions; empty = no name', () => {
  assert.equal(agentName('acme-helper-mcp-client'), 'Acme Helper');
  assert.equal(agentName('my_tool-cli-2.1.0'), 'My Tool');
  assert.equal(agentName('test'), 'Test');
  assert.ok(agentName('a-very-long-client-name-that-goes-on').length <= 16);
  assert.equal(agentName(''), '');
  assert.equal(agentName(undefined), '');
  assert.equal(agentName('  '), '');
});

test('BBM_OVERLAY sets the startup default: on unless off', () => {
  assert.equal(overlayMode(undefined), 'full');
  assert.equal(overlayMode(''), 'full');
  for (const v of ['off', '0', 'false', 'no', 'OFF']) assert.equal(overlayMode(v), 'off', v);
  assert.equal(overlayMode('cursor'), 'cursor');
  assert.equal(overlayMode('on'), 'full');
});

// A fake tab: records what the overlay driver sends to the page.
const fakeTab = () => {
  const sent = [];
  return { sent, closed: false, ov: async (msg) => (sent.push(msg), msg.t === 'renew' ? true : undefined) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('every state has a lease; the heartbeat renews it every second, and stops when the driver is off', async () => {
  const ov = new Overlay('full', { beatMs: 50, idleMs: 400 });
  const tab = fakeTab();
  await ov.show(tab, { state: 'acting', label: "Clicking 'Save'", x: 10, y: 10 });
  const ev = tab.sent.find((m) => m.t === 'ev');
  assert.equal(ev.state, 'acting');
  assert.ok(ev.lease >= 3000, 'acting state carries a lease');
  ov.callStart();
  await sleep(180);
  assert.ok(tab.sent.filter((m) => m.t === 'renew').length >= 2, 'renewed while the call runs');
  await ov.set(false);
  const n = tab.sent.length;
  assert.equal(tab.sent.at(-1).t, 'off', 'turning it off removes the overlay at once');
  await sleep(150);
  assert.equal(tab.sent.length, n, 'no heartbeat when off');
  await ov.show(tab, { state: 'acting', label: 'x' });
  assert.equal(tab.sent.length, n, 'nothing is sent when off');
  ov.callEnd();
  ov.stop();
});

test('after a call: thinking, then idle when no call comes (agent gone, Esc between calls)', async () => {
  const ov = new Overlay('full', { beatMs: 50, idleMs: 300 });
  const tab = fakeTab();
  ov.callStart();
  await ov.show(tab, { state: 'acting', label: 'x' });
  ov.callEnd(tab);
  await sleep(20);
  assert.equal(tab.sent.filter((m) => m.t === 'ev').at(-1).state, 'thinking');
  await sleep(450);
  assert.equal(tab.sent.filter((m) => m.t === 'ev').at(-1).state, 'idle', 'idle after the idle time');
  const n = tab.sent.length;
  await sleep(150);
  assert.equal(tab.sent.length, n, 'no more renewals after idle: the page removes the overlay');
  ov.stop();
});

test('cancel (Esc while a call runs) and clearAll (exit) end the overlay in every live tab', async () => {
  const ov = new Overlay('full', { beatMs: 1000, idleMs: 10000 });
  const a = fakeTab(),
    b = fakeTab();
  await ov.show(a, { state: 'acting', label: 'x' });
  await ov.show(b, { state: 'thinking' });
  await ov.cancel();
  assert.equal(a.sent.at(-1).t, 'cancel');
  assert.equal(b.sent.at(-1).t, 'cancel');
  await ov.show(a, { state: 'acting', label: 'x' });
  await ov.clearAll();
  assert.equal(a.sent.at(-1).t, 'clear');
  ov.stop();
});

test('reset brings back the startup default', async () => {
  const ov = new Overlay('full');
  await ov.set(false);
  assert.equal(ov.mode, 'off');
  await ov.reset();
  assert.equal(ov.mode, 'full');
  const off = new Overlay('off');
  await off.set(true);
  assert.equal(off.mode, 'full');
  await off.reset();
  assert.equal(off.mode, 'off');
  ov.stop();
  off.stop();
});

test('the client name goes to the page with each state', async () => {
  const ov = new Overlay('full');
  ov.client = agentName('claude-code');
  const tab = fakeTab();
  await ov.show(tab, { state: 'thinking' });
  assert.equal(tab.sent[0].client, 'Claude');
  ov.stop();
});

test('a tab that lost its overlay (navigation) gets the last state again on the next beat, without travel', async () => {
  const ov = new Overlay('full', { beatMs: 40, idleMs: 5000 });
  let fresh = false;
  const sent = [];
  const tab = { closed: false, sent, ov: async (m) => (sent.push(m), m.t === 'renew' ? (fresh ? 'missing' : true) : undefined) };
  ov.callStart();
  await ov.show(tab, { state: 'acting', label: "Clicking 'Next'", x: 5, y: 6 });
  fresh = true; // a new document: no overlay there yet
  await sleep(120);
  const again = sent.filter((m) => m.t === 'ev');
  assert.ok(again.length >= 2, 'state sent again');
  assert.equal(again.at(-1).instant, true);
  assert.equal(again.at(-1).label, "Clicking 'Next'");
  ov.callEnd();
  ov.stop();
});

test('a screenshot still hides an overlay that is fading out (after idle or cancel)', async () => {
  const ov = new Overlay('full');
  const tab = fakeTab();
  await ov.show(tab, { state: 'acting', label: 'x' });
  await ov.cancel(); // "Stopped" is still on screen for a moment
  await ov.hide(tab, true);
  assert.deepEqual(tab.sent.at(-1), { t: 'hide', on: true });
  const never = fakeTab();
  await ov.hide(never, true);
  assert.equal(never.sent.length, 0, 'a tab that never had an overlay gets nothing');
  ov.stop();
});

test('a stalled page does not hold the heartbeat of the other tabs', async () => {
  const ov = new Overlay('full', { beatMs: 50, idleMs: 10000 });
  const stalled = { closed: false, sent: [], ov: (m) => (stalled.sent.push(m), m.t === 'renew' ? new Promise(() => {}) : Promise.resolve()) };
  const ok = fakeTab();
  ov.callStart();
  await ov.show(stalled, { state: 'acting', label: 'x' });
  await ov.show(ok, { state: 'acting', label: 'y' });
  await sleep(300);
  assert.ok(ok.sent.filter((m) => m.t === 'renew').length >= 3, 'the healthy tab keeps its lease');
  ov.callEnd();
  ov.stop();
});
