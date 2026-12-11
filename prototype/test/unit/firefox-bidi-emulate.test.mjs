import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FirefoxController } from '../../src/firefox/controller.ts';
import { buildServer } from '../../src/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DEVICES } from '../../src/emulation.ts';

// Fake BiDi + extension link: one agent tab (extension tab 7 -> context top-7).
async function fixture(t, { unknown = [], origin = 'https://turboai.dev', dialogShim = false, fail = [] } = {}) {
  const sent = [],
    markers = new Map(),
    closeListeners = [];
  const bidi = {
    on() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    async subscribe() {},
    async send(method, params) {
      if (unknown.includes(method)) throw new Error(`unknown command: ${method}`);
      if (fail.includes(method)) throw new Error('Firefox BiDi socket closed');
      if (method === 'browsingContext.getTree') return { contexts: [{ context: 'top-7', children: [] }] };
      if (method === 'script.evaluate') {
        if (params.expression === 'location.origin') return { type: 'success', result: { type: 'string', value: origin } };
        const nonce = markers.get(params.target.context);
        return {
          type: 'success',
          result: {
            type: 'array',
            value: [
              { type: 'boolean', value: !!nonce && params.expression.includes(JSON.stringify(nonce)) },
              { type: 'number', value: 0 },
            ],
          },
        };
      }
      if (method.startsWith('network.')) return { collector: 'c' };
      sent.push({ method, params });
      return {};
    },
  };
  const link = {
    on() {
      return () => {};
    },
    onClose(fn) {
      closeListeners.push(fn);
    },
    async send(method, p) {
      if (method === 'tabs.create') return { tabId: 7 };
      if (method === 'mark') markers.set(`top-${p.tabId}`, p.nonce);
      if (method === 'unmark') markers.delete(`top-${p.tabId}`);
      return null;
    },
  };
  const c = new FirefoxController(link, { bidi, dialogShim });
  t.after(() => closeListeners.forEach((fn) => fn()));
  await c.newTab();
  return { c, sent, fail, commands: () => sent.map((s) => s.method) };
}

test('emulate width/height sets the BiDi viewport of the agent tab', async (t) => {
  const { c, sent } = await fixture(t);
  const out = await c.emulate({ width: 800, height: 600 });
  assert.deepEqual(sent, [{ method: 'browsingContext.setViewport', params: { context: 'top-7', viewport: { width: 800, height: 600 }, devicePixelRatio: 1 } }]);
  assert.equal(out, 'viewport 800×600 @1x');
});

test('emulate keeps the earlier size when only one dimension changes', async (t) => {
  const { c, sent } = await fixture(t);
  await c.emulate({ width: 800, height: 600 });
  await c.emulate({ width: 500 });
  assert.deepEqual(sent.at(-1).params.viewport, { width: 500, height: 600 });
});

test('emulate device sets viewport, pixel ratio and user agent; touch is reported as unavailable', async (t) => {
  const { c, sent } = await fixture(t);
  const out = await c.emulate({ device: 'iphone-15' });
  const dev = DEVICES['iphone-15'];
  assert.deepEqual(sent[0].params, { context: 'top-7', viewport: { width: dev.width, height: dev.height }, devicePixelRatio: dev.deviceScaleFactor });
  assert.deepEqual(sent[1], { method: 'emulation.setUserAgentOverride', params: { userAgent: dev.ua, contexts: ['top-7'] } });
  assert.match(out, /^viewport 393×852 @3x; user agent iphone-15\nnot available in Firefox: touch \(mobile\)$/);
});

test('emulate locale, timezone and user agent use the emulation module for the tab context', async (t) => {
  const { c, sent } = await fixture(t);
  const out = await c.emulate({ locale: 'fr-FR', timezone: 'Asia/Tokyo', userAgent: 'TestUA/1.0' });
  assert.deepEqual(sent, [
    { method: 'emulation.setUserAgentOverride', params: { userAgent: 'TestUA/1.0', contexts: ['top-7'] } },
    { method: 'emulation.setLocaleOverride', params: { locale: 'fr-FR', contexts: ['top-7'] } },
    { method: 'emulation.setTimezoneOverride', params: { timezone: 'Asia/Tokyo', contexts: ['top-7'] } },
  ]);
  assert.equal(out, 'user agent custom; locale fr-FR; timezone Asia/Tokyo');
});

test('emulate geolocation grants the permission for the page origin and sets the position', async (t) => {
  const { c, sent } = await fixture(t);
  const out = await c.emulate({ geolocation: { latitude: 48.85, longitude: 2.35 } });
  // the position first: a grant without an override would let the site read the real location
  assert.deepEqual(sent, [
    { method: 'emulation.setGeolocationOverride', params: { coordinates: { latitude: 48.85, longitude: 2.35, accuracy: 1 }, contexts: ['top-7'] } },
    { method: 'permissions.setPermission', params: { descriptor: { name: 'geolocation' }, state: 'granted', origin: 'https://turboai.dev' } },
  ]);
  assert.equal(out, 'geolocation 48.85,2.35 (permission granted for https://turboai.dev)');
});

test('emulate geolocation on a page without an origin sets the position and says the permission was not granted', async (t) => {
  const { c, commands } = await fixture(t, { origin: 'null' });
  const out = await c.emulate({ geolocation: { latitude: 1, longitude: 2 } });
  assert.deepEqual(commands(), ['emulation.setGeolocationOverride']);
  assert.match(out, /geolocation 1,2 \(no permission granted: the page has no origin/);
});

test('emulate geolocation: no permission grant when this Firefox cannot override the position', async (t) => {
  const { c, commands } = await fixture(t, { unknown: ['emulation.setGeolocationOverride'] });
  await assert.rejects(c.emulate({ geolocation: { latitude: 1, longitude: 2 } }), /not available in Firefox: geolocation/);
  assert.deepEqual(commands(), []);
});

test("emulate geolocation in the user's own Firefox (attach) never changes its stored permissions", async (t) => {
  const { c, commands } = await fixture(t, { dialogShim: true });
  const out = await c.emulate({ geolocation: { latitude: 1, longitude: 2 } });
  assert.deepEqual(commands(), ['emulation.setGeolocationOverride']);
  assert.match(out, /geolocation 1,2 \(no permission granted in your own Firefox: allow the page's location prompt\)/);
});

test('emulate network offline / none; throttling presets, CPU and media features are one unavailable line', async (t) => {
  const { c, sent } = await fixture(t);
  assert.equal(await c.emulate({ network: 'offline' }), 'network offline');
  assert.deepEqual(sent.at(-1), { method: 'emulation.setNetworkConditions', params: { networkConditions: { type: 'offline' }, contexts: ['top-7'] } });
  assert.equal(await c.emulate({ network: 'none' }), 'network none');
  assert.deepEqual(sent.at(-1).params.networkConditions, null);
  const n = sent.length;
  await assert.rejects(
    c.emulate({ network: 'slow-3g', cpu: 4, colorScheme: 'dark', reducedMotion: 'reduce' }),
    /^Error: not available in Firefox: colorScheme, reducedMotion, network slow-3g \(only offline and none\), cpu$/,
  );
  assert.equal(sent.length, n);
  await assert.rejects(c.emulate({ network: 'warp' }), /unknown network warp/);
});

test('emulate applies what Firefox supports and lists the rest on one line', async (t) => {
  const { c } = await fixture(t);
  const out = await c.emulate({ width: 400, height: 300, colorScheme: 'dark' });
  assert.equal(out, 'viewport 400×300 @1x\nnot available in Firefox: colorScheme');
});

test('emulate: a command this Firefox version lacks becomes an unavailable item, not an error', async (t) => {
  const { c } = await fixture(t, { unknown: ['emulation.setTimezoneOverride'] });
  const out = await c.emulate({ locale: 'de-DE', timezone: 'Europe/Berlin' });
  assert.equal(out, 'locale de-DE\nnot available in Firefox: timezone (this Firefox version has no emulation.setTimezoneOverride)');
});

test('emulate window=true is unavailable in Firefox', async (t) => {
  const { c, sent } = await fixture(t);
  await assert.rejects(c.emulate({ width: 400, height: 300, window: true }), /not available in Firefox: window/);
  assert.equal(sent.length, 0);
});

test('emulate reset clears every override and the granted geolocation permission', async (t) => {
  const { c, sent } = await fixture(t);
  await c.emulate({ geolocation: { latitude: 1, longitude: 2 }, width: 400, height: 300 });
  sent.length = 0;
  assert.equal(await c.emulate({ reset: true }), 'emulation reset');
  const byMethod = Object.fromEntries(sent.map((s) => [s.method, s.params]));
  assert.deepEqual(byMethod['browsingContext.setViewport'], { context: 'top-7', viewport: null, devicePixelRatio: null });
  for (const [m, key] of [
    ['emulation.setUserAgentOverride', 'userAgent'],
    ['emulation.setLocaleOverride', 'locale'],
    ['emulation.setTimezoneOverride', 'timezone'],
    ['emulation.setGeolocationOverride', 'coordinates'],
    ['emulation.setNetworkConditions', 'networkConditions'],
  ])
    assert.deepEqual(byMethod[m], { [key]: null, contexts: ['top-7'] }, m);
  assert.deepEqual(byMethod['permissions.setPermission'], { descriptor: { name: 'geolocation' }, state: 'prompt', origin: 'https://turboai.dev' });
  // the next size change starts from the default again
  await c.emulate({ width: 500 });
  assert.deepEqual(sent.at(-1).params.viewport, { width: 500, height: 800 });
});

test('emulate reset reports a failed cleanup and keeps the permission to clear on the next reset', async (t) => {
  const { c, sent, fail } = await fixture(t, { unknown: ['emulation.setTimezoneOverride'] });
  await c.emulate({ geolocation: { latitude: 1, longitude: 2 } });
  fail.push('permissions.setPermission');
  await assert.rejects(c.emulate({ reset: true }), /emulation reset failed: permissions.setPermission: Firefox BiDi socket closed/);
  fail.length = 0;
  sent.length = 0;
  assert.equal(await c.emulate({ reset: true }), 'emulation reset');
  assert.deepEqual(sent.find((s) => s.method === 'permissions.setPermission')?.params.origin, 'https://turboai.dev');
});

test('emulate without options says what it can change', async (t) => {
  const { c } = await fixture(t);
  assert.match(
    await c.emulate({}),
    /^nothing to change \(give device, width\/height, userAgent, locale, timezone, geolocation, network offline\/none or reset\)$/,
  );
});

test('BiDi emulate tool: schema has locale, timezone, geolocation, userAgent; Chrome and the overlay instruction', async () => {
  const list = async (opts) => {
    const server = buildServer(() => ({}), opts);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(b);
    const { tools } = await client.listTools();
    const instructions = client.getInstructions();
    await client.close();
    return { emulate: tools.find((x) => x.name === 'emulate'), instructions };
  };
  const ff = await list({ firefox: true, bidi: true });
  for (const k of ['locale', 'timezone', 'geolocation', 'userAgent']) assert.ok(ff.emulate.inputSchema.properties[k], k);
  assert.match(ff.emulate.description, /Firefox/);
  assert.match(ff.instructions, /emulate overlay=false/);
  const chrome = await list({});
  assert.equal(chrome.emulate.inputSchema.properties.locale, undefined);
  assert.doesNotMatch(chrome.emulate.description, /Firefox/);
  const ext = await list({ firefox: true });
  assert.equal(ext.emulate, undefined);
  assert.doesNotMatch(ext.instructions, /emulate/);
});
