// bopbop doctor --browser firefox: finds the add-on in Firefox profiles and checks that it pairs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { findFirefoxAddons, firefoxAddonReport, firefoxPairingCheck, AMO_URL } from '../../src/firefox/doctor.ts';
import { runDoctor } from '../../src/doctor.ts';
import { proof } from '../../src/firefox/relay.ts';

const ID = 'bopbop@bopbop.dev';
const TOKEN = 'x'.repeat(32);
const ORIGIN = 'moz-extension://12345678-1234-1234-1234-123456789abc';

/** A fake home with Firefox profiles: { 'abcd.default': [addons] }. */
function fakeHome(profiles, root = 'Library/Application Support/Firefox/Profiles') {
  const home = mkdtempSync(join(tmpdir(), 'bbm-ff-doctor-'));
  for (const [profile, addons] of Object.entries(profiles)) {
    mkdirSync(join(home, root, profile), { recursive: true });
    if (addons) writeFileSync(join(home, root, profile, 'extensions.json'), JSON.stringify({ addons }));
  }
  return home;
}

const addon = (over = {}) => ({ id: ID, version: '0.1.4', active: true, userDisabled: false, appDisabled: false, location: 'app-profile', ...over });

test('finds the add-on in each Firefox profile, on or off, and skips other add-ons', () => {
  const home = fakeHome({
    'a1.default-release': [addon(), { id: 'other@example.test', version: '1', active: true }],
    'b2.work': [addon({ version: '0.1.3', active: false, userDisabled: true })],
    'c3.empty': [{ id: 'other@example.test', version: '1', active: true }],
    'd4.new': null, // a profile Firefox never started: no extensions.json
  });
  assert.deepEqual(findFirefoxAddons({ home, platform: 'darwin' }), [
    { profile: 'a1.default-release', version: '0.1.4', on: true, temporary: false },
    { profile: 'b2.work', version: '0.1.3', on: false, temporary: false },
  ]);
});

test('finds Firefox profiles on Linux and Windows', () => {
  const linux = fakeHome({ 'x.default': [addon()] }, '.mozilla/firefox');
  assert.equal(findFirefoxAddons({ home: linux, platform: 'linux' }).length, 1);
  const appdata = fakeHome({ 'y.default': [addon()] }, 'Mozilla/Firefox/Profiles');
  assert.equal(findFirefoxAddons({ home: 'unused', platform: 'win32', env: { APPDATA: appdata } }).length, 1);
});

test('report: no add-on fails with the add-on page; only off fails with where to turn it on; a temporary one is warned', () => {
  const none = firefoxAddonReport([]);
  assert.equal(none.ok, false);
  assert.match(none.lines[0], new RegExp(`✖ no bopbop add-on found in Firefox: install it from ${AMO_URL.replace(/[/.]/g, '\\$&')}`));
  const off = firefoxAddonReport([{ profile: 'b2.work', version: '0.1.3', on: false, temporary: false }]);
  assert.equal(off.ok, false);
  assert.match(off.lines.join('\n'), /· b2\.work: bopbop 0\.1\.3, off[\s\S]*✖ .*about:addons/);
  const ok = firefoxAddonReport([{ profile: 'a1.default-release', version: '0.1.4', on: true, temporary: true }]);
  assert.equal(ok.ok, true);
  assert.match(ok.lines.join('\n'), /✔ a1\.default-release: bopbop 0\.1\.4, on[\s\S]*⚠ .*temporary/);
});

// The add-on side of the pairing, as background.js does it.
function pair(port, token = TOKEN) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/firefox`, { origin: ORIGIN });
  const nonce = 'n'.repeat(32);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', nonce, build: 'firefox 0.1.4' })));
  ws.on('message', (/** @type {Buffer} */ d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'hello') ws.send(JSON.stringify({ type: 'auth', proof: proof(token, 'ext', m.nonce) }));
  });
  ws.on('error', () => {});
  return ws;
}

test('pairing: no add-on fails after the wait and says what to check', async () => {
  const r = await firefoxPairingCheck({ basePort: 9581, slots: 1, token: TOKEN, waitMs: 300 });
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /✖ the Firefox add-on did not connect in 1 s: is Firefox open/);
});

test('pairing: the add-on pairs and reports its build; a wrong token says how to fix it', async () => {
  const okP = firefoxPairingCheck({ basePort: 9582, slots: 1, token: TOKEN, waitMs: 5000 });
  await new Promise((r) => setTimeout(r, 100));
  const ws = pair(9582);
  const ok = await okP;
  ws.close();
  assert.equal(ok.ok, true, ok.lines.join('\n'));
  assert.match(ok.lines.join('\n'), /✔ the Firefox add-on paired on port 9582, build "firefox 0\.1\.4"/);

  const badP = firefoxPairingCheck({ basePort: 9583, slots: 1, token: TOKEN, waitMs: 1500 });
  await new Promise((r) => setTimeout(r, 100));
  const bad = pair(9583, 'y'.repeat(32));
  const r = await badP;
  bad.close();
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /✖ the Firefox add-on connected but has a different token: .*options page/);
});

test('doctor follows the browser: Firefox checks the add-on, Chrome points to the Firefox doctor when the add-on is there', async () => {
  const out = [];
  const fake = {
    chrome: () => ({ ok: true, lines: ['✔ chrome ext'] }),
    chromePair: async () => ({ ok: true, lines: ['✔ chrome paired'] }),
    firefox: () => ({ ok: true, lines: ['✔ firefox addon'] }),
    firefoxPair: async () => ({ ok: false, lines: ['✖ firefox not paired'] }),
    firefoxFound: () => true,
  };
  assert.equal(await runDoctor((s) => out.push(s), { browser: 'firefox', checks: fake }), 1);
  const ff = out.join('\n');
  assert.match(ff, /Firefox add-on[\s\S]*✔ firefox addon[\s\S]*✖ firefox not paired/);
  assert.doesNotMatch(ff, /chrome/i);
  out.length = 0;
  assert.equal(await runDoctor((s) => out.push(s), { browser: 'chrome', checks: fake }), 0);
  const chrome = out.join('\n');
  assert.match(chrome, /✔ chrome ext[\s\S]*✔ chrome paired/);
  assert.match(chrome, /bopbop Firefox add-on is installed too: check it with npx bopbop doctor --browser firefox/);
});
