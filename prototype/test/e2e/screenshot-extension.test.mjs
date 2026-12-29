import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startServer } from '../../../fixtures/server.mjs';
import { listenRelayAuto } from '../../src/relay.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

let fixtures, relay, chromium, session, tabId;
before(async () => {
  fixtures = await startServer({ port: 0 });
  const token = randomBytes(16).toString('hex');
  relay = await listenRelayAuto({ basePort: 19460, token, log: () => {} });
  chromium = await launchWithExtension({ token, port: relay.port });
  const browser = await relay.browser({ timeoutMs: 30000 });
  const targetId = await browser.createTab(`${fixtures.base}/login-form/`, { background: true });
  tabId = Number(targetId);
  session = await browser.attach(targetId);

  assert.equal(
    await chromium.swEval(`(async () => {
      const { windowId } = await chrome.tabs.get(${tabId});
      const getWindow = chrome.windows.get.bind(chrome.windows);
      const send = chrome.debugger.sendCommand.bind(chrome.debugger);
      globalThis.captureCalls = 0;
      chrome.windows.get = async (id, ...args) => {
        const win = await getWindow(id, ...args);
        return id === windowId && globalThis.testWindowState ? { ...win, state: globalThis.testWindowState } : win;
      };
      chrome.debugger.sendCommand = (target, method, ...args) => {
        if (method === 'Page.captureScreenshot') globalThis.captureCalls++;
        return send(target, method, ...args);
      };
      return true;
    })()`),
    true,
  );
});

after(async () => {
  await relay?.close();
  await chromium?.close();
  await fixtures?.close();
});

const setWindowState = (state) => chromium.swEval(`globalThis.testWindowState = ${JSON.stringify(state)}`);
const captures = () => chromium.swEval('globalThis.captureCalls');
const active = () => chromium.swEval(`chrome.tabs.get(${tabId}).then(tab => tab.active)`);
const capture = () => session.send('Page.captureScreenshot', { format: 'jpeg' });

test('an inactive tab still returns a screenshot in a non-minimized window', async () => {
  assert.equal(await active(), false);
  const before = await captures();
  for (const state of [null, 'maximized', 'fullscreen']) {
    await setWindowState(state);
    const { data } = await capture();
    assert.equal(Buffer.from(data, 'base64').subarray(0, 2).toString('hex'), 'ffd8');
  }
  assert.equal(await captures(), before + 3);
  assert.equal(await active(), false);
});

test('a minimized window returns a prompt to restore it without sending a capture command', async () => {
  await setWindowState('minimized');
  const before = await captures();
  const start = performance.now();
  const [result] = await Promise.allSettled([capture()]);
  const elapsed = performance.now() - start;

  assert.equal(await captures(), before, 'no capture command may reach the debugger in a minimized window');
  assert.equal(result.status, 'rejected');
  assert.match(result.reason.message, /window is minimized\. Ask the user to restore the window/);
  assert.ok(elapsed < 2000, `minimized window error took ${elapsed.toFixed(1)} ms`);
  assert.equal(await active(), false);
});
