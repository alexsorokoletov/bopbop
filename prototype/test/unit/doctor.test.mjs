// bopbop doctor: finds the relay extension in browser profiles and reports what would stop it from pairing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findExtensions, extensionReport } from '../../src/doctor.ts';
import { WEB_STORE_ID } from '../../src/native-host.ts';

const UNPACKED_ID = 'gpnpjkapphhbjionlchnpmofnbegaach';
const OTHER_ID = 'aaaabbbbccccddddeeeeffffgggghhhh';

/** A fake macOS home with Chrome profiles: { profile: { 'Secure Preferences'?: settings, Preferences?: settings } }. */
function fakeHome(profiles, names = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bbm-doctor-'));
  const chrome = join(home, 'Library/Application Support/Google/Chrome');
  for (const [profile, files] of Object.entries(profiles)) {
    mkdirSync(join(chrome, profile), { recursive: true });
    for (const [file, settings] of Object.entries(files)) writeFileSync(join(chrome, profile, file), JSON.stringify({ extensions: { settings } }));
  }
  writeFileSync(
    join(chrome, 'Local State'),
    JSON.stringify({ profile: { info_cache: Object.fromEntries(Object.entries(names).map(([p, n]) => [p, { name: n }])) } }),
  );
  return home;
}

function unpackedDir(name) {
  const dir = mkdtempSync(join(tmpdir(), 'bbm-unpacked-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name, version: '0.1.0' }));
  return dir;
}

const store = (version = '0.1.4', name = 'bopbop relay', extra = {}) => ({
  location: 1,
  manifest: { name, version },
  path: `${WEB_STORE_ID}/${version}_0`,
  ...extra,
});

test('finds the store extension and an unpacked build (name from its manifest.json), skips other extensions', () => {
  const dir = unpackedDir('bopbop relay');
  const home = fakeHome(
    {
      Default: {
        'Secure Preferences': {
          [WEB_STORE_ID]: store(),
          [UNPACKED_ID]: { location: 4, path: dir },
          [OTHER_ID]: { location: 1, manifest: { name: 'uBlock', version: '1' } },
        },
      },
    },
    { Default: 'Alex' },
  );
  const found = findExtensions({ home, platform: 'darwin', env: {} });
  assert.deepEqual(
    found.map((f) => [f.browser, f.profile, f.id, f.name, f.version, f.source, f.on]),
    [
      ['Google/Chrome', 'Default (Alex)', WEB_STORE_ID, 'bopbop relay', '0.1.4', 'store', true],
      ['Google/Chrome', 'Default (Alex)', UNPACKED_ID, 'bopbop relay', '0.1.0', 'unpacked', true],
    ],
  );
  assert.equal(found[1].path, dir);
});

test('reads Preferences too, and a disabled extension is off', () => {
  const home = fakeHome({ 'Profile 1': { Preferences: { [WEB_STORE_ID]: store('0.1.4', 'bopbop relay', { disable_reasons: [1] }) } } });
  const [f] = findExtensions({ home, platform: 'darwin', env: {} });
  assert.equal(f.profile, 'Profile 1');
  assert.equal(f.on, false);
});

test('report: one store extension on is fine', () => {
  const r = extensionReport([
    { browser: 'Google/Chrome', profile: 'Default', id: WEB_STORE_ID, name: 'bopbop relay', version: '0.1.4', source: 'store', on: true },
  ]);
  assert.equal(r.ok, true);
  assert.match(r.lines.join('\n'), /✔ Google\/Chrome \/ Default: bopbop relay 0\.1\.4 from the Chrome Web Store, on/);
});

test('report: no extension anywhere fails with the store link', () => {
  const r = extensionReport([]);
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /✖ no bopbop relay extension found.*chromewebstore\.google\.com\/detail\/emlckjhnbjogdooccahhbkhciflhobpp/s);
});

test('report: two relays on in one profile fail (they compete); an old name and unpacked builds are warned about', () => {
  const r = extensionReport([
    { browser: 'Google/Chrome', profile: 'Default', id: WEB_STORE_ID, name: 'better-browser-mcp relay', version: '0.1.3', source: 'store', on: true },
    { browser: 'Google/Chrome', profile: 'Default', id: UNPACKED_ID, name: 'bopbop relay', version: '0.1.0', source: 'unpacked', path: '/x/ext', on: true },
  ]);
  const out = r.lines.join('\n');
  assert.equal(r.ok, false);
  assert.match(out, /✖ Google\/Chrome \/ Default: 2 bopbop relays are on/);
  assert.match(out, /⚠ .*better-browser-mcp relay.*old build/);
  assert.match(out, /unpacked from \/x\/ext/);
});

test('report: only off extensions fail with how to turn one on', () => {
  const r = extensionReport([
    { browser: 'Google/Chrome', profile: 'Default', id: WEB_STORE_ID, name: 'bopbop relay', version: '0.1.4', source: 'store', on: false },
  ]);
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /✖ every bopbop relay found is off: turn it on at chrome:\/\/extensions/);
});

test('doctor checks pairing on BBM_RELAY_PORT when it is set, else on the default slots', async () => {
  const { pairingRange } = await import('../../src/doctor.ts');
  assert.deepEqual(pairingRange({ BBM_RELAY_PORT: '9471' }), { basePort: 9471, slots: 1 });
  assert.deepEqual(pairingRange({}), { basePort: 9333, slots: 30 });
});
