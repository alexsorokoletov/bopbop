import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, realpathSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { FirefoxController } from '../../src/firefox/controller.ts';

// An in-memory BiDi transport: these checks need neither Firefox nor a listening socket.
async function fixture(t, { synthetic = false, dialogShim = false, draggable = false } = {}) {
  const sent = [],
    calls = [],
    listeners = new Map(),
    markers = new Map(),
    linkListeners = new Set();
  const contexts = [
    { context: 'other', url: 'https://same.test', children: [] },
    { context: 'top-7', url: 'https://same.test', children: [{ context: 'child-9', url: 'https://same.test/frame', children: [] }] },
    { context: 'top-8', url: 'https://same.test', children: [] },
  ];
  let nextTab = 7,
    scrollTop = 0;
  const bidi = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    onClose(fn) {
      return this.on('close', fn);
    },
    subscribe(events) {
      return this.send('session.subscribe', { events });
    },
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'browsingContext.getTree') return { contexts };
      if (method === 'script.evaluate') {
        if (params.resultOwnership === 'root') return { type: 'success', result: { type: 'node', sharedId: 'file-node', handle: 'file-handle' } };
        if (params.expression.includes('.draggable')) return { type: 'success', result: { type: 'string', value: String(draggable) } };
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
      if (method === 'input.performActions' && params.actions[0].type === 'wheel') scrollTop += params.actions[0].actions[0].deltaY;
      return {};
    },
  };
  const link = {
    on(fn) {
      linkListeners.add(fn);
      return () => linkListeners.delete(fn);
    },
    onClose: () => () => {},
    async send(method, p) {
      calls.push({ method, ...p });
      if (method === 'tabs.create') return { tabId: nextTab++ };
      if (method === 'mark') markers.set(p.frameId === 9 ? 'child-9' : `top-${p.tabId}`, p.nonce);
      if (method === 'unmark') markers.delete(p.frameId === 9 ? 'child-9' : `top-${p.tabId}`);
      if (method === 'childFrame') return 9;
      if (method !== 'call') return null;
      if (p.fn === 'point') return { x: p.args[0] === 'e2' ? 90 : 10.4, y: 20.6, covered: null };
      if (p.fn === 'frameBox') return { x: 100, y: 200 };
      if (p.fn === 'info') return { tag: 'input', type: 'text' };
      if (p.fn === 'origin') return 'https://same.test';
      if (p.fn === 'fileInputIn') return p.args[0];
      if (p.fn === 'scrollState') return { x: 300, y: 200, h: 400, height: 2000, top: scrollTop };
      if (p.fn === 'scrollStep') {
        const steps = p.args[0].batch;
        scrollTop += steps * 320;
        return { found: scrollTop >= 320, steps, rendered: true };
      }
      if (p.fn === 'takeDialogLog') return dialogShim ? [{ type: 'confirm', message: 'Delete?', accept: true }] : [];
      if (p.fn === 'snapshot') return { lines: [{ d: 0, t: 'frame' }], frames: p.frameId === 0 ? [{ at: 0, ref: 'e9', depth: 0 }] : [] };
      return null;
    },
  };
  const c = new FirefoxController(link, { bidi: synthetic ? undefined : bidi, dialogShim });
  t.after(() => c.bidiMap?.close());
  await c.newTab();
  const tab = await c.tab();
  return {
    c,
    tab,
    bidi,
    link,
    emitLink: async (message) => {
      for (const fn of linkListeners) fn(message);
      await new Promise((r) => setImmediate(r));
    },
    sent,
    calls,
    contexts,
    emit: async (event, params) => {
      for (const fn of listeners.get(event) || []) fn(params);
      await new Promise((r) => setImmediate(r));
    },
    actions: () => sent.filter((r) => r.method === 'input.performActions').map((r) => r.params),
  };
}

test('BiDi click uses the mapped tab, with top-viewport iframe coordinates', async (t) => {
  const { c, tab, calls, actions } = await fixture(t);
  assert.equal(tab.inputBackend, 'bidi');
  await tab.snapshot();
  const r = await c.act([{ click: 'f1e1' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(actions()[0], {
    context: 'top-7',
    actions: [
      {
        type: 'pointer',
        id: 'mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: 110, y: 221 },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ],
  });
  await c.newTab();
  await (await c.tab()).click('e1');
  assert.equal(actions()[1].context, 'top-8');
  assert.ok(!calls.some((x) => x.ns === '__bbmSynth' && ['click', 'setDialogPolicy'].includes(x.fn)));
});

test('BiDi type uses Unicode key pairs, preserves clear selection and submit; press releases modifiers in reverse', async (t) => {
  const { c, calls, actions } = await fixture(t);
  const r = await c.act(
    [
      { type: 'e1', text: 'A😀', submit: true },
      { type: 'e1', text: 'b', clear: false },
      { press: 'Control+Shift+ArrowLeft', ref: 'e1' },
    ],
    { snapshot: 'none' },
  );
  assert.equal(r.ok, true, r.text);
  const keys = actions()
    .filter((a) => a.actions[0].type === 'key')
    .map((a) => a.actions[0].actions);
  assert.deepEqual(keys[0], [
    { type: 'keyDown', value: 'A' },
    { type: 'keyUp', value: 'A' },
    { type: 'keyDown', value: '😀' },
    { type: 'keyUp', value: '😀' },
  ]);
  assert.deepEqual(keys[1], [
    { type: 'keyDown', value: '\uE007' },
    { type: 'keyUp', value: '\uE007' },
  ]);
  assert.deepEqual(
    keys[3].map((a) => a.value),
    ['\uE009', '\uE008', '\uE012', '\uE012', '\uE008', '\uE009'],
  );
  assert.deepEqual(
    calls
      .filter((x) => x.fn === 'focus')
      .slice(0, 2)
      .map((x) => x.args[1]),
    [{ clear: true }, { clear: false }],
  );
  assert.ok(!calls.some((x) => x.fn === 'insertText'));
});

test('BiDi hover, drag, click_xy and wheel use actions without synthetic hover or scroll', async (t) => {
  const { c, calls, actions } = await fixture(t);
  const r = await c.act([{ hover: 'e1' }, { drag: 'e1', to: 'e2', position: 'after' }, { click_xy: [5.4, 6.7] }, { scroll: 'page', dy: 0.5 }], {
    snapshot: 'none',
  });
  assert.equal(r.ok, true, r.text);
  const a = actions().map((p) => p.actions[0]);
  assert.deepEqual(a[0].actions, [{ type: 'pointerMove', x: 10, y: 21 }]);
  assert.equal(a[1].actions.length, 8);
  assert.deepEqual(a[1].actions.at(-2), { type: 'pointerMove', x: 90, y: 21, duration: 20 });
  assert.deepEqual(a[2].actions[0], { type: 'pointerMove', x: 5, y: 7 });
  assert.deepEqual(a[3], { type: 'wheel', id: 'wheel', actions: [{ type: 'scroll', x: 300, y: 200, deltaX: 0, deltaY: 200, duration: 100 }] });
  assert.ok(!calls.some((x) => ['hover', 'drag', 'clickXY', 'scroll'].includes(x.fn)));
  assert.ok(calls.some((x) => x.fn === 'point' && x.args[1].noScroll && x.args[1].position === 'after'));
  const until = await c.act([{ scroll: 'page', until: 'target' }], { snapshot: 'none' });
  assert.equal(until.ok, true, until.text);
  assert.ok(calls.some((x) => x.fn === 'scrollStep' && x.args[0].batch === 10));
  assert.equal(actions().filter((x) => x.actions[0].type === 'wheel').length, 1, 'until adds no wheel actions');
});

test('BiDi drag of a native HTML5 draggable uses synthetic DragEvents (Firefox BiDi never drops it)', async (t) => {
  const { c, calls, actions } = await fixture(t, { draggable: true });
  const r = await c.act([{ drag: 'e1', to: 'e2', position: 'after' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(calls.find((x) => x.fn === 'drag')?.args, ['e1', 'e2', 'after']);
  assert.equal(actions().length, 0);
  assert.match(r.text, /native HTML5 drag/);
});

test('BiDi native prompts follow tab policy, survive navigation and route unmapped child frames', async (t) => {
  const { c, tab, sent, calls, emit: emitEvent } = await fixture(t);
  assert.ok(sent.some((x) => x.method === 'session.subscribe' && x.params.events.includes('browsingContext.userPromptOpened')));
  assert.ok(calls.some((x) => x.method === 'input.backend' && x.bidi === true));
  await c.act([{ dialog: 'accept', text: 'answer' }], { snapshot: 'none' });
  await emitEvent('browsingContext.navigationStarted', { context: 'top-7' });
  await emitEvent('browsingContext.userPromptOpened', { context: 'child-9', type: 'prompt', message: 'Name?', defaultValue: 'default' });
  let answer = sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').at(-1);
  assert.deepEqual(answer.params, { context: 'child-9', accept: true, userText: 'answer' });
  assert.ok(tab.events.includes('dialog prompt "Name?" accepted with "answer"'));
  await c.act([{ dialog: 'dismiss' }], { snapshot: 'none' });
  await emitEvent('browsingContext.userPromptOpened', { context: 'top-7', type: 'confirm', message: 'Sure?' });
  answer = sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').at(-1);
  assert.deepEqual(answer.params, { context: 'top-7', accept: false });
  await emitEvent('browsingContext.userPromptOpened', { context: 'top-7', type: 'beforeunload', message: 'Leave?' });
  assert.deepEqual(sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').at(-1).params, { context: 'top-7', accept: true });
  tab.dialogPolicy = { accept: true };
  await emitEvent('browsingContext.userPromptOpened', { context: 'top-7', type: 'prompt', message: 'Default?', defaultValue: 'prefilled' });
  assert.deepEqual(sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').at(-1).params, {
    context: 'top-7',
    accept: true,
    userText: 'prefilled',
  });
  const count = sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').length;
  await emitEvent('browsingContext.userPromptOpened', { context: 'other', type: 'alert', message: 'User tab' });
  assert.equal(sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').length, count);
});

test('BiDi native dialog text goes only to a document of the site it was set on, and fails closed', async (t) => {
  const { c, tab, sent, contexts, bidi, emit } = await fixture(t);
  const answer = () => sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').at(-1).params;
  const ask = (context) => emit('browsingContext.userPromptOpened', { context, type: 'prompt', message: 'Code?', defaultValue: 'd' });
  const child = contexts[1].children[0];
  await c.act([{ dialog: 'accept', text: 'site answer' }], { snapshot: 'none' });
  await ask('child-9');
  assert.deepEqual(answer(), { context: 'child-9', accept: true, userText: 'site answer' }, 'a frame of the same site gets it');
  child.url = 'https://other.test/frame';
  await ask('child-9');
  assert.deepEqual(answer(), { context: 'child-9', accept: true, userText: 'd' }, 'a cross-site frame never gets it');
  child.url = 'about:srcdoc';
  await ask('child-9');
  assert.equal(answer().userText, 'd', 'an opaque origin never gets it');
  child.url = 'https://same.test/frame';
  const send = bidi.send.bind(bidi);
  bidi.send = async (method, params) => (method === 'browsingContext.getTree' ? Promise.reject(new Error('gone')) : send(method, params));
  await ask('child-9');
  assert.equal(answer().userText, 'd', 'an origin that cannot be read never gets it');
  bidi.send = send;
  assert.equal(tab.dialogPolicy.text, 'site answer', 'a frame does not end the policy');
  contexts[1].url = 'https://other.test/';
  await ask('top-7');
  assert.equal(answer().userText, 'd', 'the tab left the site');
  contexts[1].url = 'https://same.test';
  await ask('top-7');
  assert.equal(answer().userText, 'd', 'after the tab left the site the text is gone');
  assert.equal(tab.dialogPolicy.accept, true, 'the accept policy still applies');
});

test('BiDi upload resolves the frame ref to a sharedId, sends checked paths and cleans up', async (t) => {
  const { c, tab, sent, calls, bidi } = await fixture(t);
  const oldRoots = process.env.BBM_UPLOAD_ROOTS;
  t.after(() => {
    if (oldRoots === undefined) delete process.env.BBM_UPLOAD_ROOTS;
    else process.env.BBM_UPLOAD_ROOTS = oldRoots;
  });
  const dir = mkdtempSync(join(tmpdir(), 'bbm-bidi-upload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.BBM_UPLOAD_ROOTS = dir;
  const path = join(dir, 'hello.txt');
  writeFileSync(path, 'hello');
  await tab.snapshot();
  const r = await c.act([{ upload: 'f1e1', files: [path] }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(sent.find((x) => x.method === 'input.setFiles').params, {
    context: 'child-9',
    element: { sharedId: 'file-node' },
    files: [realpathSync(path)],
  });
  const evaluation = sent.find((x) => x.params?.resultOwnership === 'root');
  assert.deepEqual(evaluation.params.target, { context: 'child-9', sandbox: 'bopbop-input' });
  const marks = calls.filter((x) => x.method === 'bidi.element');
  assert.equal(marks[0].ref, 'f1e1');
  assert.equal(marks[0].frameId, 9);
  assert.equal(marks[1].remove, true);
  assert.equal(marks[1].attribute, marks[0].attribute);
  assert.ok(sent.some((x) => x.method === 'script.disown' && x.params.handles[0] === 'file-handle'));
  assert.ok(!calls.some((x) => x.fn === 'putFiles'));
  const secret = join(dir, '.secret');
  writeFileSync(secret, 'secret');
  const denied = await c.act([{ upload: 'e1', files: [secret] }], { snapshot: 'none' });
  assert.equal(denied.ok, false);
  assert.match(denied.text, /hidden files/);
  process.env.BBM_UPLOAD_ROOTS = join(dir, 'elsewhere');
  const outside = await c.act([{ upload: 'e1', files: [path] }], { snapshot: 'none' });
  assert.equal(outside.ok, false);
  assert.match(outside.text, /outside the allowed upload roots/);
  assert.equal(sent.filter((x) => x.method === 'input.setFiles').length, 1);
  process.env.BBM_UPLOAD_ROOTS = dir;
  const original = bidi.send.bind(bidi);
  t.mock.method(bidi, 'send', async (method, params) => {
    if (method === 'input.setFiles') throw new Error('upload rejected');
    return original(method, params);
  });
  const failed = await c.act([{ upload: 'e1', files: [path] }], { snapshot: 'none' });
  assert.equal(failed.ok, true, failed.text);
  assert.match(failed.text, /input\.setFiles failed: upload rejected; used synthetic upload/);
  const fallback = calls.find((x) => x.fn === 'putFiles');
  assert.equal(fallback.frameId, 0);
  assert.deepEqual(fallback.args, ['e1', [{ name: 'hello.txt', type: 'text/plain', base64: 'aGVsbG8=' }]]);
  assert.equal(calls.filter((x) => x.method === 'bidi.element').at(-1).remove, true);
  truncateSync(path, 51 * 1024 * 1024);
  const oversized = await c.act([{ upload: 'e1', files: [path] }], { snapshot: 'none' });
  assert.equal(oversized.ok, false);
  assert.match(oversized.text, /50 MB/);
  assert.equal(calls.filter((x) => x.fn === 'putFiles').length, 1, 'fallback keeps the synthetic byte limit');
});

test('without BiDi the input backend and extension dialog policy remain synthetic', async (t) => {
  const { c, tab, calls, sent } = await fixture(t, { synthetic: true });
  assert.equal(tab.inputBackend, 'synthetic');
  const r = await c.act([{ click: 'e1' }, { type: 'e1', text: 'x' }, { hover: 'e1' }, { press: 'Enter' }, { scroll: 'page' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  for (const fn of ['click', 'insertText', 'hover', 'press', 'setDialogPolicy', 'takeDialogLog'])
    assert.ok(
      calls.some((x) => x.fn === fn && x.ns === '__bbmSynth'),
      fn,
    );
  assert.ok(calls.some((x) => x.fn === 'scroll'));
  assert.equal(sent.length, 0);
  assert.ok(!calls.some((x) => x.method === 'input.backend'));
});

test('attached BiDi keeps the extension dialog shim: policy before, dialog log after trusted click and press', async (t) => {
  const { c, tab, calls, actions } = await fixture(t, { dialogShim: true });
  assert.equal(tab.inputBackend, 'bidi');
  assert.ok(calls.some((x) => x.method === 'input.backend' && x.bidi === true && x.dialogShim === true));
  const r = await c.act([{ dialog: 'dismiss' }, { click: 'e1' }, { press: 'Enter' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.equal(actions().length, 2); // trusted click and key press
  const policies = calls.filter((x) => x.fn === 'setDialogPolicy');
  assert.equal(policies.length, 3); // the dialog step itself, then before the click and the press
  assert.deepEqual(policies[0].args, [{ accept: false, text: undefined }]);
  assert.equal(calls.filter((x) => x.fn === 'takeDialogLog').length, 2);
  assert.match(r.text, /dialog confirm "Delete\?" accepted/);
});

test('attached BiDi: click_xy and eval also apply the dialog policy and read the dialog log', async (t) => {
  const { c, calls } = await fixture(t, { dialogShim: true });
  const r = await c.act([{ dialog: 'dismiss' }, { click_xy: [10, 10] }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(
    calls.filter((x) => x.fn === 'setDialogPolicy').map((x) => x.args),
    [[{ accept: false, text: undefined }], [{ accept: false, text: undefined }]],
  );
  await c.evaluate({ expression: 'confirm("x")', diff: false });
  assert.equal(calls.filter((x) => x.fn === 'setDialogPolicy').length, 3);
  assert.equal(calls.filter((x) => x.fn === 'takeDialogLog').length, 2);
});

test('without BiDi click_xy applies the dialog policy too', async (t) => {
  const { c, calls } = await fixture(t, { synthetic: true });
  const r = await c.act([{ click_xy: [10, 10] }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.ok(calls.some((x) => x.fn === 'setDialogPolicy'));
  assert.ok(calls.some((x) => x.fn === 'takeDialogLog'));
});

test('launched BiDi sends no dialog-shim calls', async (t) => {
  const { c, calls } = await fixture(t);
  assert.ok(calls.some((x) => x.method === 'input.backend' && x.bidi === true && !x.dialogShim));
  await c.act([{ click: 'e1' }, { press: 'Enter' }, { click_xy: [10, 10] }], { snapshot: 'none' });
  await c.evaluate({ expression: '1', diff: false });
  assert.ok(!calls.some((x) => x.fn === 'setDialogPolicy' || x.fn === 'takeDialogLog'));
});

test('extension skips dialogs-main.js only in launched BiDi sessions, including child documents', async () => {
  const injections = [],
    committed = [];
  const event = () => ({ addListener() {}, removeListener() {} });
  const noop = async () => {};
  const browser = {
    webNavigation: {
      onCommitted: {
        addListener(fn) {
          committed.push(fn);
        },
      },
    },
    scripting: {
      async executeScript(p) {
        injections.push(p);
      },
    },
    tabs: { onCreated: event(), onRemoved: event(), onActivated: event() },
    runtime: { onMessage: event(), onStartup: event() },
    storage: {
      local: {
        async get() {
          return { token: '', tokenSource: 'native' };
        },
      },
      onChanged: event(),
    },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop, onClicked: event() },
    alarms: { create() {}, onAlarm: event() },
  };
  const context = vm.createContext({ browser, setInterval() {}, crypto: globalThis.crypto });
  vm.runInContext(
    readFileSync(new URL('../../firefox-extension/src/background.js', import.meta.url), 'utf8') + '\n globalThis.api = { sessions, commands };',
    context,
  );
  const { sessions, commands } = context.api;
  sessions[0].adopt(7);
  sessions[1].adopt(8);
  commands['input.backend'](sessions[0], { bidi: true });
  for (const tabId of [7, 8]) for (const frameId of [0, 9]) committed[0]({ tabId, frameId });
  const files = (x) => x.world === 'MAIN' && x.files;
  for (const p of injections.filter(files)) assert.equal(p.files.includes('dialogs-main.js'), p.target.tabId === 8);
  assert.equal(injections.filter(files).length, 4);
  // the dialog default goes only where the shim goes
  assert.deepEqual(
    injections.filter((x) => x.func).map((x) => x.target.tabId),
    [8, 8],
  );
  // BiDi clicks are trusted and open real popups: the page keeps its own window.open (and the WindowProxy it returns)
  const hooked = (tabId) =>
    injections.some((p) => p.target.tabId === tabId && p.files && (p.files.includes('popup-main.js') || p.files.includes('popup-iso.js')));
  assert.equal(hooked(7), false, 'BiDi tab: no popup hook');
  assert.equal(hooked(8), true, 'extension-only tab: synthetic clicks need the popup hook');
  // attached BiDi (the user's profile): native prompts are not reliable there, so the shim stays
  injections.length = 0;
  commands['input.backend'](sessions[0], { bidi: true, dialogShim: true });
  committed[0]({ tabId: 7, frameId: 0 });
  assert.ok(injections.find((x) => x.world === 'MAIN' && x.files).files.includes('dialogs-main.js'));
  assert.equal(hooked(7), false, 'attached BiDi tab: no popup hook either');
  commands['input.backend'](sessions[0], { bidi: true });
  const attributes = new Map(),
    refs = [];
  const page = vm.createContext({
    __bbmSynth: {},
    __bbm: {
      el(ref) {
        refs.push(ref);
        return { setAttribute: (k, v) => attributes.set(k, v), removeAttribute: (k) => attributes.delete(k) };
      },
    },
  });
  browser.scripting.executeScript = async (p) => {
    assert.deepEqual(Array.from(p.target.frameIds), [9]);
    assert.equal(p.target.tabId, 7);
    return [{ result: vm.runInContext(`(${p.func.toString()})(...${JSON.stringify(p.args || [])})`, page) }];
  };
  const params = { tabId: 7, frameId: 9, ref: 'f1e1', attribute: 'data-bopbop-upload-test' };
  await commands['bidi.element'](sessions[0], params);
  assert.equal(attributes.has(params.attribute), true);
  await commands['bidi.element'](sessions[0], { ...params, remove: true });
  assert.equal(attributes.size, 0);
  assert.deepEqual(refs, ['f1e1', 'f1e1']);
});

test('BiDi popup prompts inherit opener ownership before mapping, then use the popup policy', async (t) => {
  const { c, tab, sent, emit, emitLink, calls } = await fixture(t);
  tab.dialogPolicy = { accept: true, text: 'opener answer', origin: 'https://same.test' };
  assert.ok(sent.some((x) => x.method === 'session.subscribe' && x.params.events.includes('browsingContext.contextCreated')));
  const prompt = (context) => emit('browsingContext.userPromptOpened', { context, type: 'prompt', message: 'Popup?' });
  const answers = () => sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').map((x) => x.params);
  await emit('browsingContext.contextCreated', { context: 'top-8', parent: null, originalOpener: 'top-7' });
  await prompt('top-8');
  assert.deepEqual(answers().at(-1), { context: 'top-8', accept: true, userText: 'opener answer' });
  await emit('browsingContext.contextCreated', { context: 'popup-child', parent: 'top-8' });
  await prompt('popup-child');
  assert.equal(answers().at(-1).context, 'popup-child');
  await emitLink({ event: 'tabCreated', tab: { tabId: 8, openerTabId: 7 } });
  assert.ok(
    calls.some((x) => x.method === 'mark' && x.tabId === 8),
    'registered popup is mapped eagerly',
  );
  const popup = [...c.tabs.values()].find((x) => x.tabId === 8).tab;
  popup.dialogPolicy = { accept: false };
  await prompt('top-8');
  assert.deepEqual(answers().at(-1), { context: 'top-8', accept: false });
  await prompt('popup-child');
  assert.deepEqual(answers().at(-1), { context: 'popup-child', accept: false });
  const count = answers().length;
  await emit('browsingContext.contextCreated', { context: 'user-popup', originalOpener: 'other', parent: null });
  await prompt('user-popup');
  await prompt('unknown');
  await emit('browsingContext.contextDestroyed', { context: 'top-8' });
  await prompt('top-8');
  await prompt('popup-child');
  assert.equal(answers().length, count, 'unrelated and destroyed contexts are never answered');
});

test('BiDi popup mapping failures keep opener dialog handling available', async (t) => {
  const { c, tab, link, sent, emit, emitLink } = await fixture(t);
  const send = link.send.bind(link);
  let attempted = false;
  t.mock.method(link, 'send', async (method, params) => {
    if (method === 'mark' && params.tabId === 8) {
      attempted = true;
      throw new Error('modal blocks mapping');
    }
    return send(method, params);
  });
  tab.dialogPolicy = { accept: false };
  await emit('browsingContext.contextCreated', { context: 'top-8', parent: 'top-7' });
  await emitLink({ event: 'tabCreated', tab: { tabId: 8, openerTabId: 7 } });
  assert.equal(attempted, true);
  await emit('browsingContext.userPromptOpened', { context: 'top-8', type: 'confirm', message: 'Blocked?' });
  assert.deepEqual(sent.filter((x) => x.method === 'browsingContext.handleUserPrompt').at(-1)?.params, { context: 'top-8', accept: false });
  await c.closeTab('t1');
  const count = sent.length;
  await emit('browsingContext.userPromptOpened', { context: 'top-8', type: 'confirm', message: 'Gone?' });
  assert.ok(!sent.slice(count).some((x) => x.method === 'browsingContext.handleUserPrompt'));
});

for (const [tag, type, text] of [
  ['select', 'select-one', 'option'],
  ['input', 'date', '2026-12-07'],
  ['input', 'time', '12:30'],
  ['input', 'datetime-local', '2026-12-07T12:30'],
  ['input', 'month', '2026-12'],
  ['input', 'week', '2026-W50'],
  ['input', 'color', '#123456'],
  ['input', 'range', '42'],
]) {
  test(`BiDi type sets ${type} by value in its frame`, async (t) => {
    const { c, tab, link, calls, actions } = await fixture(t);
    const send = link.send.bind(link);
    t.mock.method(link, 'send', async (method, params) => (method === 'call' && params.fn === 'info' ? { tag, type } : send(method, params)));
    await tab.snapshot();
    const result = await c.act([{ type: 'f1e1', text, clear: false }], { snapshot: 'none' });
    assert.equal(result.ok, true, result.text);
    assert.deepEqual(
      calls.filter((x) => x.fn === 'setValue').map((x) => [x.frameId, x.args]),
      [[9, ['f1e1', text]]],
    );
    assert.deepEqual(actions(), []);
    assert.ok(!calls.some((x) => x.fn === 'focus' || x.fn === 'insertText'));
  });
}

test('BiDi points, rectangles and wheel origins compose nested iframe scales', async (t) => {
  const { tab, link, actions } = await fixture(t);
  const send = link.send.bind(link);
  t.mock.method(link, 'send', async (method, p) => {
    if (method === 'childFrame') return p.frameId === 0 ? 9 : 10;
    if (method === 'call') {
      if (p.fn === 'snapshot') return { lines: [{ d: 0, t: 'frame' }], frames: p.frameId === 10 ? [] : [{ at: 0, ref: 'e9', depth: 0 }] };
      if (p.fn === 'frameBox') return p.frameId === 0 ? { x: 100, y: 200, scaleX: 2, scaleY: 3 } : { x: 20, y: 30, scaleX: 0.5, scaleY: 2 };
      if (p.fn === 'point') return { x: 10, y: 20, rect: { left: 5, right: 15, top: 10, bottom: 30, width: 10, height: 20 } };
    }
    return send(method, p);
  });
  await tab.snapshot();
  assert.deepEqual(await tab.point('f2e1'), {
    x: 150,
    y: 410,
    rect: { left: 145, right: 155, top: 350, bottom: 470, width: 10, height: 120 },
  });
  await tab.click('f2e1');
  assert.deepEqual(actions()[0].actions[0].actions[0], { type: 'pointerMove', x: 150, y: 410 });
  await tab.wheel(10, null, 0.5);
  assert.deepEqual(actions()[1].actions[0].actions[0], { type: 'scroll', x: 440, y: 1490, deltaX: 0, deltaY: 200, duration: 100 });
});

test('Firefox frameBox measures scale and scales border and padding offsets', () => {
  const context = vm.createContext({
    __bbm: {
      el: () => ({
        clientLeft: 2,
        clientTop: 3,
        clientWidth: 100,
        clientHeight: 80,
        getBoundingClientRect: () => ({ left: 50, top: 60, width: 208, height: 258 }),
      }),
    },
    getComputedStyle: () => ({
      paddingLeft: '4px',
      paddingTop: '5px',
      borderLeftWidth: '2px',
      borderRightWidth: '2px',
      borderTopWidth: '3px',
      borderBottomWidth: '3px',
    }),
  });
  vm.runInContext(readFileSync(new URL('../../firefox-extension/src/synth.js', import.meta.url), 'utf8'), context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.__bbmSynth.frameBox('e1'))), { x: 62, y: 84, scaleX: 2, scaleY: 3 });
});

function addonHarness() {
  const injections = [],
    listeners = {},
    removed = [],
    ungrouped = [];
  const event = (name) => ({
    addListener(fn) {
      (listeners[name] ??= []).push(fn);
    },
    removeListener() {},
  });
  const noop = async () => {};
  const browser = {
    webNavigation: { onCommitted: event('committed') },
    scripting: {
      async executeScript(p) {
        injections.push(p);
        return [{ result: null }];
      },
    },
    tabs: {
      onCreated: event('created'),
      onRemoved: event('removed'),
      onActivated: event('activated'),
      get: async (id) => ({ id }),
      ungroup: async (ids) => ungrouped.push(...ids),
      remove: async (ids) => removed.push(...ids),
    },
    runtime: { onMessage: event('message'), onStartup: event('startup') },
    storage: { local: { get: async () => ({ token: '', tokenSource: 'native' }) }, onChanged: event('storage') },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop, onClicked: event('action') },
    alarms: { create() {}, onAlarm: event('alarm') },
  };
  const context = vm.createContext({ browser, setInterval() {}, crypto: globalThis.crypto });
  vm.runInContext(
    readFileSync(new URL('../../firefox-extension/src/background.js', import.meta.url), 'utf8') + '\n globalThis.api = { sessions, commands };',
    context,
  );
  return { ...context.api, injections, listeners, removed, ungrouped };
}

test('a tab the user keeps at session end gets the native dialogs and window.open back', async () => {
  const h = addonHarness();
  const s = h.sessions[0];
  s.adopt(7);
  s.adopt(8);
  for (const fn of h.listeners.activated) fn({ tabId: 7 }); // the user looked at tab 7: it stays
  h.injections.length = 0;
  await s.end();
  assert.deepEqual(h.ungrouped, [7]);
  assert.deepEqual(h.removed, [8]);
  const restore = h.injections.find((p) => p.target.tabId === 7 && p.world === 'MAIN' && p.func);
  assert.ok(restore, 'the kept tab is unhooked in the page world');
  assert.equal(restore.target.allFrames, true, 'in every frame');
});

test('page shims restore the native alert, confirm, prompt and window.open', () => {
  const dataset = { bbmDialog: '{"accept":true}' };
  const listeners = new Set();
  const natives = { alert: () => {}, confirm: () => {}, prompt: () => {}, open: () => {} };
  const win = {
    ...natives,
    document: { documentElement: { dataset }, dispatchEvent() {} },
    location: { href: 'http://127.0.0.1/' },
    addEventListener: (t, fn) => listeners.add(fn),
    removeEventListener: (t, fn) => listeners.delete(fn),
  };
  win.window = win;
  const page = vm.createContext(win);
  for (const f of ['dialogs-main.js', 'popup-main.js'])
    vm.runInContext(readFileSync(new URL(`../../firefox-extension/src/${f}`, import.meta.url), 'utf8'), page);
  assert.notEqual(win.confirm, natives.confirm);
  assert.notEqual(win.open, natives.open);
  assert.equal(listeners.size, 1);
  for (const f of win.__bbmUnhooks.reverse()) f();
  for (const k of Object.keys(natives)) assert.equal(win[k], natives[k], k);
  assert.equal(listeners.size, 0, 'the click hook is gone');
  assert.equal(dataset.bbmDialog, undefined, 'the policy is gone from the page');
});

test('a new pairing token ends the paired sessions: their tabs never pass to the next pairing', async () => {
  const h = addonHarness();
  const s = h.sessions[0];
  s.ws = { readyState: 1, close() {} };
  s.ready = true;
  s.adopt(7);
  for (const fn of h.listeners.storage) fn({ token: { newValue: 'x' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.tabs.size, 0, 'the old session has no tabs');
  assert.deepEqual(h.removed, [7], 'its tab the user never looked at is closed');
  assert.equal(s.ready, false);
});

test('BiDi click holds the modifier keys down around the click and releases them after', async (t) => {
  const { c, actions, sent } = await fixture(t);
  const r = await c.act([{ click: 'e1', modifiers: ['Shift', 'Meta'] }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  const seq = actions().flatMap((a) => a.actions.map((src) => src.actions.map((x) => `${src.type}:${x.type}${x.value ? `:${x.value}` : ''}`)).flat());
  const down = seq.indexOf('key:keyDown:\uE008'),
    click = seq.indexOf('pointer:pointerDown');
  assert.ok(down >= 0 && down < click, seq.join(' '));
  assert.ok(seq.includes('key:keyDown:\uE03D'), 'Meta too');
  // the keys go up with releaseActions, after the click
  const methods = sent.map((x) => x.method);
  assert.ok(methods.lastIndexOf('input.releaseActions') > methods.lastIndexOf('input.performActions'), methods.join());
});

test('an unknown click modifier is refused before any input', async (t) => {
  const { c, actions } = await fixture(t);
  const r = await c.act([{ click: 'e1', modifiers: ['Hyper'] }], { snapshot: 'none' });
  assert.equal(r.ok, false);
  assert.match(r.text, /unknown modifier "Hyper"/);
  assert.equal(actions().length, 0);
});

test('BiDi type with an empty text empties the field instead of sending no keys', async (t) => {
  const { c, calls } = await fixture(t);
  const r = await c.act([{ type: 'e1', text: '' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  assert.ok(calls.some((x) => x.fn === 'setValue' && x.args[1] === ''));
});

test('synthetic click with detail 2 emits the second click and a dblclick', () => {
  const events = [];
  function MouseEvent(type, init) {
    this.type = type;
    this.detail = init.detail ?? 0;
  }
  const el = {
    dispatchEvent: (e) => (events.push(`${e.type}:${e.detail}`), true),
    closest: () => null,
    setAttribute() {},
    removeAttribute() {},
    parentElement: null,
    getRootNode: () => ({}),
    isContentEditable: false,
  };
  const context = vm.createContext({
    __bbm: { point: () => ({ x: 1, y: 2 }), el: () => el },
    MouseEvent,
    PointerEvent: MouseEvent,
    document: { activeElement: null, body: el, styleSheets: [], querySelectorAll: () => [] },
  });
  vm.runInContext(readFileSync(new URL('../../firefox-extension/src/synth.js', import.meta.url), 'utf8'), context);
  context.__bbmSynth.click('e1', {});
  const first = events.splice(0);
  assert.ok(first.includes('click:1') && first.includes('mousedown:1') && !first.some((e) => e.startsWith('dblclick')), first.join());
  context.__bbmSynth.click('e1', {}, 2);
  assert.ok(events.includes('mousedown:2') && events.includes('mouseup:2') && events.includes('click:2'), events.join());
  assert.equal(events.at(-1), 'dblclick:2');
});

test('extension: a new tab whose page loads while it joins the group does not wait for the load timeout', async () => {
  const listeners = { completed: new Set(), error: new Set() };
  const event = () => ({ addListener() {}, removeListener() {} });
  const noop = async () => {};
  const fire = (d) => {
    for (const fn of listeners.completed) fn(d);
  };
  const browser = {
    webNavigation: {
      onCommitted: event(),
      onCompleted: { addListener: (fn) => listeners.completed.add(fn), removeListener: (fn) => listeners.completed.delete(fn) },
      onErrorOccurred: { addListener: (fn) => listeners.error.add(fn), removeListener: (fn) => listeners.error.delete(fn) },
    },
    scripting: { executeScript: noop },
    tabs: {
      onCreated: event(),
      onRemoved: event(),
      onActivated: event(),
      async create({ url }) {
        return { id: 9, url, windowId: 1, status: 'loading' };
      },
      async get(id) {
        return { id, url: 'http://127.0.0.1:1/fast', title: 'Fast', windowId: 1, status: 'complete' };
      },
      async group() {
        fire({ tabId: 9, frameId: 0, url: 'http://127.0.0.1:1/fast' }); // the cached page finishes while the tab is grouped
        return 3;
      },
    },
    tabGroups: { update: noop },
    runtime: { onMessage: event(), onStartup: event() },
    storage: { local: { get: async () => ({ token: '', tokenSource: 'native' }) }, onChanged: event() },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop, onClicked: event() },
    alarms: { create() {}, onAlarm: event() },
  };
  const context = vm.createContext({ browser, setInterval() {}, setTimeout, clearTimeout, crypto: globalThis.crypto });
  vm.runInContext(
    readFileSync(new URL('../../firefox-extension/src/background.js', import.meta.url), 'utf8') + '\n globalThis.api = { sessions, commands };',
    context,
  );
  const { sessions, commands } = context.api;
  const t0 = Date.now();
  const info = await Promise.race([
    commands['tabs.create'](sessions[0], { url: 'http://127.0.0.1:1/fast' }),
    new Promise((r) => setTimeout(() => r('stalled'), 2000)),
  ]);
  assert.notEqual(info, 'stalled', 'the tab open waited for the load timeout');
  assert.equal(info.tabId, 9);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(listeners.completed.size, 0, 'no listener is left behind');
});

test('a modifier click past its deadline still releases the held keys (input.releaseActions)', async (t) => {
  const { checkBidiCommand } = await import('../../src/firefox/deadline.ts');
  const { runCall } = await import('../../src/call.ts');
  const { c, bidi, sent } = await fixture(t);
  const state = { expired: false };
  const send = bidi.send.bind(bidi);
  bidi.send = async (method, params) => {
    checkBidiCommand(method); // as the real transport does
    const r = await send(method, params);
    if (method === 'input.performActions' && params.actions[0].type === 'key' && params.actions[0].actions[0].type === 'keyDown') state.expired = true;
    return r;
  };
  const r = await runCall(state, () => c.act([{ click: 'e1', modifiers: ['Shift'] }], { snapshot: 'none' }));
  assert.equal(r.ok, false, 'the click stopped at the deadline');
  assert.ok(
    sent.some((x) => x.method === 'input.releaseActions' && x.params.context === 'top-7'),
    sent.map((x) => x.method).join(),
  );
});

test('a modifier key down that fails after it reached Firefox is still released', async (t) => {
  const { c, bidi, sent } = await fixture(t);
  const send = bidi.send.bind(bidi);
  bidi.send = async (method, params) => {
    const r = await send(method, params);
    if (method === 'input.performActions' && params.actions[0].type === 'key') throw new Error('the reply was lost');
    return r;
  };
  const r = await c.act([{ click: 'e1', modifiers: ['Shift'] }], { snapshot: 'none' });
  assert.equal(r.ok, false);
  assert.ok(sent.some((x) => x.method === 'input.releaseActions'));
});

test('a dialog step gives the new policy to the page shim at once (an async dialog after it gets the new answer)', async (t) => {
  const { c, calls } = await fixture(t, { synthetic: true });
  await c.act([{ click: 'e1' }], { snapshot: 'none' }); // installs accept
  const r = await c.act([{ dialog: 'dismiss' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  const last = calls.filter((x) => x.fn === 'setDialogPolicy' && x.frameId === 0).at(-1);
  assert.equal(last.args[0].accept, false);
});

test('a press with an iframe ref keeps later presses in that frame', async (t) => {
  const { c, tab, calls } = await fixture(t, { synthetic: true });
  await tab.snapshot();
  const r = await c.act([{ press: 'Tab', ref: 'f1e1' }, { press: 'Enter' }], { snapshot: 'none' });
  assert.equal(r.ok, true, r.text);
  const presses = calls.filter((x) => x.fn === 'press');
  assert.deepEqual(
    presses.map((x) => x.frameId),
    [9, 9],
  );
});

function navHarness() {
  const names = ['onBeforeNavigate', 'onCommitted', 'onCompleted', 'onErrorOccurred', 'onReferenceFragmentUpdated', 'onHistoryStateUpdated'];
  const listeners = Object.fromEntries(names.map((n) => [n, new Set()]));
  const webNavigation = Object.fromEntries(
    names.map((n) => [n, { addListener: (fn) => listeners[n].add(fn), removeListener: (fn) => listeners[n].delete(fn) }]),
  );
  const event = () => ({ addListener() {}, removeListener() {} });
  const noop = async () => {};
  let onUpdate = () => {};
  const browser = {
    webNavigation,
    scripting: { executeScript: noop },
    tabs: {
      onCreated: event(),
      onRemoved: event(),
      onActivated: event(),
      async update(id, { url }) {
        onUpdate(url);
        return { id };
      },
      async get(id) {
        return { id, url: 'http://127.0.0.1:1/a#b', title: 'A', windowId: 1 };
      },
    },
    tabGroups: { update: noop },
    runtime: { onMessage: event(), onStartup: event() },
    storage: { local: { get: async () => ({ token: '', tokenSource: 'native' }) }, onChanged: event() },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop, onClicked: event() },
    alarms: { create() {}, onAlarm: event() },
  };
  const context = vm.createContext({ browser, setInterval() {}, setTimeout, clearTimeout, crypto: globalThis.crypto });
  vm.runInContext(
    readFileSync(new URL('../../firefox-extension/src/background.js', import.meta.url), 'utf8') + '\n globalThis.api = { sessions, commands };',
    context,
  );
  const fire = (name, d) => {
    for (const fn of listeners[name]) fn({ tabId: 5, frameId: 0, ...d });
  };
  return { ...context.api, listeners, fire, setOnUpdate: (fn) => (onUpdate = fn) };
}

const settle = (p, ms = 1500) => Promise.race([p, new Promise((r) => setTimeout(() => r('stalled'), ms))]);

test('extension: a navigation to another fragment of the same page does not wait for the load timeout', async () => {
  const h = navHarness();
  h.setOnUpdate((url) => setTimeout(() => h.fire('onReferenceFragmentUpdated', { url }), 5));
  const before = Object.fromEntries(Object.entries(h.listeners).map(([n, set]) => [n, set.size])); // the add-on's own
  const r = await settle(h.commands.navigate(h.sessions[0], { tabId: 5, url: 'http://127.0.0.1:1/a#b' }));
  assert.notEqual(r, 'stalled');
  for (const [name, set] of Object.entries(h.listeners)) assert.equal(set.size, before[name], `${name} listener left behind`);
});

test('extension: a page that changes its history while it loads still waits for the load', async () => {
  const h = navHarness();
  h.setOnUpdate((url) =>
    setTimeout(() => {
      h.fire('onBeforeNavigate', { url });
      h.fire('onHistoryStateUpdated', { url: url + '?router' }); // the new page's router rewrites its URL early
    }, 5),
  );
  const r = await settle(h.commands.navigate(h.sessions[0], { tabId: 5, url: 'http://127.0.0.1:1/spa' }), 300);
  assert.equal(r, 'stalled', 'the history change of the loading page did not end the wait');
  h.fire('onCompleted', { url: 'http://127.0.0.1:1/spa' });
});

test('a reply to a command from an old connection never goes out on the new one', async () => {
  const h = addonHarness();
  const s = h.sessions[0];
  const sock = () => {
    const out = [];
    return { readyState: 1, out, send: (m) => out.push(JSON.parse(m)), close() {} };
  };
  const old = sock();
  s.ws = old;
  s.ready = true;
  let finish;
  h.commands.slow = () => new Promise((r) => (finish = r));
  const pending = s.onMessage(JSON.stringify({ id: 1, method: 'slow', params: {} }));
  const fresh = sock();
  s.ws = fresh; // the server reconnected (its request ids start again at 1)
  finish('old page data');
  await pending;
  assert.deepEqual(fresh.out, [], 'the new connection got no stale reply');
  assert.deepEqual(old.out, [], 'the closed connection gets nothing either');
});

test('a new document of an agent tab starts with the tab dialog answer (accept by default, dismiss after a dismiss)', async () => {
  const h = addonHarness();
  const s = h.sessions[0];
  s.adopt(7);
  const commit = () => {
    h.injections.length = 0;
    for (const fn of h.listeners.committed) fn({ tabId: 7, frameId: 0, url: 'http://127.0.0.1:1/' });
    return h.injections.find((p) => p.func && p.world === 'MAIN' && Array.isArray(p.args));
  };
  assert.equal(commit().args[0], true, 'the default answer is accept, as the server');
  await h.commands.call(s, { tabId: 7, frameId: 0, ns: '__bbmSynth', fn: 'setDialogPolicy', args: [{ accept: false, text: 'secret' }] }).catch(() => {});
  const p = commit();
  assert.equal(p.args[0], false, 'a dismiss carries over');
  assert.equal(p.args.length, 1, 'the text does not');
});

test('the dialog shim uses the default answer until the agent sets a policy in that document', () => {
  const dataset = {};
  const win = { document: { documentElement: { dataset } } };
  win.window = win;
  vm.createContext(win);
  vm.runInContext('window.__bbmDialogDefault = { accept: true };', win);
  vm.runInContext(readFileSync(new URL('../../firefox-extension/src/dialogs-main.js', import.meta.url), 'utf8'), win);
  assert.equal(vm.runInContext('confirm("x")', win), true, 'the default answer');
  assert.equal(vm.runInContext('prompt("x", "d")', win), 'd', 'no text carried over: the page default');
  dataset.bbmDialog = JSON.stringify({ accept: false });
  assert.equal(vm.runInContext('confirm("x")', win), false, 'the policy set in this document wins');
});

test('a modifier click that navigates releases the keys on the context it pressed them in, without a new mapping', async (t) => {
  const { checkBidiCommand } = await import('../../src/firefox/deadline.ts');
  const { runCall } = await import('../../src/call.ts');
  const { c, bidi, sent, emit } = await fixture(t);
  const state = { expired: false };
  const send = bidi.send.bind(bidi);
  bidi.send = async (method, params) => {
    checkBidiCommand(method);
    const r = await send(method, params);
    if (method === 'input.performActions' && params.actions[0].type === 'pointer') {
      void emit('browsingContext.navigationStarted', { context: 'top-7' }); // the click navigated: the cached context is gone
      state.expired = true;
    }
    return r;
  };
  await runCall(state, () => c.act([{ click: 'e1', modifiers: ['Shift'] }], { snapshot: 'none' }));
  const release = sent.find((x) => x.method === 'input.releaseActions');
  assert.ok(release, sent.map((x) => x.method).join());
  assert.equal(release.params.context, 'top-7');
});

test('synthetic click_xy focuses the field under the point, unless the page cancels mousedown', () => {
  function MouseEvent(type) {
    this.type = type;
  }
  const make = (cancel) => {
    let focused = null;
    const el = {
      dispatchEvent: (e) => !(cancel && e.type === 'mousedown'),
      closest: () => el,
      focus: () => (focused = el),
      setAttribute() {},
      removeAttribute() {},
      parentElement: null,
      getRootNode: () => ({}),
      isContentEditable: false,
      localName: 'input',
    };
    const context = vm.createContext({
      __bbm: {},
      MouseEvent,
      PointerEvent: MouseEvent,
      document: { activeElement: null, body: {}, styleSheets: [], querySelectorAll: () => [], elementFromPoint: () => el },
    });
    vm.runInContext(readFileSync(new URL('../../firefox-extension/src/synth.js', import.meta.url), 'utf8'), context);
    context.__bbmSynth.clickXY(5, 5);
    return focused === el;
  };
  assert.equal(make(false), true, 'focused');
  assert.equal(make(true), false, 'a cancelled mousedown keeps the focus where it was');
});

test('extension: a top-level commit in an agent tab tells the server (frames reset), a child frame commit does not', async () => {
  const h = addonHarness();
  const s = h.sessions[0];
  const out = [];
  s.ws = { readyState: 1, send: (m) => out.push(JSON.parse(m)), close() {} };
  s.ready = true;
  s.adopt(7);
  for (const fn of h.listeners.committed) fn({ tabId: 7, frameId: 9, url: 'http://127.0.0.1:1/frame' });
  for (const fn of h.listeners.committed) fn({ tabId: 7, frameId: 0, url: 'http://127.0.0.1:1/next' });
  assert.deepEqual(
    out.filter((m) => m.event === 'navigated').map((m) => m.tabId),
    [7],
  );
});
