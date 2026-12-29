// A tool call that never finishes (the browser does not answer) ends with an error at a deadline, and reports
// progress while it runs, instead of hanging until the client gives up (30 minutes in Claude Code).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildServer } from '../../src/server.ts';
import { callsRunning } from '../../src/call.ts';

async function connect(controller, options) {
  const server = buildServer(() => controller, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return client;
}
const stuck = { takeNotice: () => '', navigate: () => new Promise(() => {}), evaluate: () => new Promise(() => {}) };

test('a call the browser never answers ends at the deadline with a clear error', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '400';
  const client = await connect(stuck);
  const t0 = Date.now();
  const r = await client.callTool({ name: 'navigate', arguments: { url: 'https://example.com/' } });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /no answer from the browser in 0\.4 s/);
});

for (const firefox of [false, true]) {
  test(`${firefox ? 'Firefox keeps the generic' : 'Chromium gives a recovery hint on'} screenshot timeout`, async (t) => {
    const previous = process.env.BBM_CALL_TIMEOUT_MS;
    process.env.BBM_CALL_TIMEOUT_MS = '100';
    t.after(() => {
      if (previous === undefined) delete process.env.BBM_CALL_TIMEOUT_MS;
      else process.env.BBM_CALL_TIMEOUT_MS = previous;
    });
    const client = await connect({ ...stuck, screenshot: () => new Promise(() => {}) }, { firefox });
    t.after(() => client.close());
    const result = await client.callTool({ name: 'screenshot', arguments: {} });
    assert.equal(result.isError, true);
    assert.equal(
      result.content[0].text,
      firefox
        ? 'error: no answer from the browser in 0.1 s (screenshot): the page or the browser may be stuck. Run tabs list, then navigate reload or open a new tab.'
        : 'error: no answer from the browser in 0.1 s (screenshot): the browser may not be drawing the page. The window may be hidden, minimized, or on a locked screen. Show the window, or use snapshot, extract or read to get the page text. If those also time out, navigate reload or open a new tab.',
    );
  });
}

test('a call past its deadline no longer counts as running (idle detach waits only for live calls)', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '300';
  const client = await connect(stuck);
  const before = callsRunning();
  await client.callTool({ name: 'navigate', arguments: { url: 'https://example.com/' } });
  assert.equal(callsRunning(), before);
});

test('a call that asks for a longer timeout gets it (eval timeout)', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '400';
  const client = await connect(stuck);
  const t0 = Date.now();
  const r = await client.callTool({ name: 'eval', arguments: { expression: '1', timeout: 600 } });
  assert.ok(Date.now() - t0 >= 600, `ended after ${Date.now() - t0} ms`);
  assert.equal(r.isError, true);
});

test('a long call reports progress', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '700';
  process.env.BBM_PROGRESS_MS = '100';
  const client = await connect(stuck);
  const seen = [];
  await client.callTool({ name: 'navigate', arguments: { url: 'https://example.com/' } }, CallToolResultSchema, {
    onprogress: (p) => seen.push(p),
  });
  assert.ok(seen.length >= 3, `progress notifications: ${seen.length}`);
  assert.match(seen[0].message, /navigate still running/);
});

test('a long act batch gets 5 s per step on top of the base deadline', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '400';
  const client = await connect({ ...stuck, act: () => new Promise((r) => setTimeout(() => r({ ok: true, text: 'done' }), 900)) });
  const r = await client.callTool({ name: 'act', arguments: { steps: [{ press: 'Tab' }] } });
  assert.notEqual(r.isError, true, r.content[0].text);
});

test('after the deadline the call stops before its next step (no actions behind the agent)', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '300';
  const { callExpired } = await import('../../src/call.ts');
  let ranAfter = null;
  const slow = {
    ...stuck,
    // the browser answers late: the first step finishes after the deadline, then the next step would start
    evaluate: async () => {
      await new Promise((r) => setTimeout(r, 600));
      ranAfter = !callExpired();
      return 'late';
    },
  };
  const client = await connect(slow);
  const r = await client.callTool({ name: 'eval', arguments: { expression: '1' } });
  assert.equal(r.isError, true);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(ranAfter, false, 'the late call must see that it expired');
});

test('navigate and wait_for steps get their real default waits in the deadline', async () => {
  const { requestedMs } = await import('../../src/server.ts');
  assert.ok(requestedMs({ steps: Array.from({ length: 10 }, () => ({ navigate: 'https://example.com/' })) }) >= 10 * 20_000);
  assert.ok(requestedMs({ steps: [{ wait_for: 'Done' }] }) >= 10_000 + 5000);
});

test('an expired call sends no more browser commands; other calls still can', async () => {
  const { CDPConnection } = await import('../../src/cdp/connection.ts');
  const { runCall } = await import('../../src/call.ts');
  const sent = [];
  const conn = new CDPConnection({ send: (s) => sent.push(JSON.parse(s).method), onMessage: () => {}, onClose: () => {}, close: () => {} });
  const state = { expired: false };
  let later;
  await runCall(state, async () => {
    conn.send('Runtime.evaluate', {}).catch(() => {});
    later = (async () => {
      await new Promise((r) => setTimeout(r, 50)); // the browser answered after the deadline
      return conn.send('Input.dispatchMouseEvent', { type: 'mousePressed' });
    })();
  });
  state.expired = true;
  await assert.rejects(later, /passed its deadline/);
  conn.send('Page.navigate', {}).catch(() => {}); // outside the expired call
  assert.deepEqual(sent, ['Runtime.evaluate', 'Page.navigate']);
});

test('the shared controller made during an expired call still works for the next call', async () => {
  process.env.BBM_CALL_TIMEOUT_MS = '300';
  const { CDPConnection } = await import('../../src/cdp/connection.ts');
  const sent = [];
  const conn = new CDPConnection({ send: (s) => sent.push(JSON.parse(s).method), onMessage: () => {}, onClose: () => {}, close: () => {} });
  let made;
  const getController = () =>
    (made ||= (async () => {
      await new Promise((r) => setTimeout(r, 600)); // pairing takes longer than the first call's deadline
      conn.send('Target.setDiscoverTargets', {}).catch(() => {});
      return { ...stuck, evaluate: async () => 'ok' };
    })());
  const { buildServer } = await import('../../src/server.ts');
  const server = buildServer(getController);
  const [a, b] = (await import('@modelcontextprotocol/sdk/inMemory.js')).InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  const first = await client.callTool({ name: 'eval', arguments: { expression: '1' } });
  assert.equal(first.isError, true);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(sent, ['Target.setDiscoverTargets']);
});

test('cleanup after the deadline still reaches the browser; new actions do not', async () => {
  const { CDPConnection } = await import('../../src/cdp/connection.ts');
  const { runCall, outsideCall } = await import('../../src/call.ts');
  const sent = [];
  const conn = new CDPConnection({ send: (s) => sent.push(JSON.parse(s).method), onMessage: () => {}, onClose: () => {}, close: () => {} });
  const state = { expired: false };
  /** @type {Promise<void>} */
  const done = runCall(state, async () => {
    await new Promise((r) => setTimeout(r, 30));
    // (the fake browser never answers: send without waiting)
    conn.send('Input.dispatchMouseEvent', { type: 'mousePressed' }).catch(() => {});
    // a press that went out before the deadline must be released after it
    conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased' }).catch(() => {});
    conn.send('Input.dispatchKeyEvent', { type: 'keyUp' }).catch(() => {});
    conn.send('Input.dispatchKeyEvent', { type: 'keyDown' }).catch(() => {});
    outsideCall(() => conn.send('Input.setInterceptDrags', { enabled: false })).catch(() => {});
  });
  state.expired = true;
  await done;
  assert.deepEqual(sent, ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.setInterceptDrags']);
});

test('an expired call cannot change the current tab', async () => {
  const { Controller } = await import('../../src/controller.ts');
  const { runCall } = await import('../../src/call.ts');
  const noop = new Proxy({}, { get: (_, k) => (k === 'conn' ? { on: () => {} } : () => {}) }); // a browser that does nothing
  const c = new Controller(noop, { front: false });
  c.tabs.set('t1', {});
  c.tabs.set('t2', {});
  c.current = 't1';
  await assert.rejects(
    runCall({ expired: true }, () => c.selectTab('t2')),
    /passed its deadline/,
  );
  assert.equal(c.current, 't1');
});

test('a key combo stopped half way still releases the modifiers it pressed', async () => {
  const { pressKey } = await import('../../src/cdp/keys.ts');
  const sent = [];
  const session = {
    send: async (method, p) => {
      sent.push(`${p.type} ${p.key}`);
      if (p.type !== 'keyUp' && p.key === 'a') throw new Error('stopped before Input.dispatchKeyEvent: this call passed its deadline');
      return {};
    },
  };
  await assert.rejects(pressKey(session, 'Shift+a'), /passed its deadline/);
  assert.equal(sent.at(-1), 'keyUp Shift', sent.join(', '));
});

test('a click the deadline stopped before the press sends no release', async () => {
  const { Tab } = await import('../../src/cdp/tab.ts');
  const sent = [];
  const fake = Object.create(Tab.prototype);
  Object.defineProperty(fake, 'root', {
    value: {
      send: async (m, p) => {
        if (p.type === 'mousePressed') throw new Error('stopped before Input.dispatchMouseEvent: this call passed its deadline');
        sent.push(p.type);
        return {};
      },
    },
  });
  await assert.rejects(fake.mouseClick(10, 10), /passed its deadline/);
  assert.deepEqual(sent, ['mouseMoved']);
});

test('a reply that arrives after the deadline is refused (no late write to shared state)', async () => {
  const { CDPConnection } = await import('../../src/cdp/connection.ts');
  const { runCall } = await import('../../src/call.ts');
  let deliver;
  const conn = new CDPConnection({ send: () => {}, onMessage: (cb) => (deliver = cb), onClose: () => {}, close: () => {} });
  const state = { expired: false };
  const p = runCall(state, () => conn.send('Runtime.evaluate', {}));
  state.expired = true;
  deliver(JSON.stringify({ id: 1, result: { value: 'old snapshot' } }));
  await assert.rejects(p, /passed its deadline/);
});

test('a failed modifier release after a good key press is reported', async () => {
  const { pressKey } = await import('../../src/cdp/keys.ts');
  const session = {
    send: async (method, p) => {
      if (p.type === 'keyUp' && p.key === 'Shift') throw new Error('Debugger is not attached');
      return {};
    },
  };
  await assert.rejects(pressKey(session, 'Shift+a'), /not attached/);
});

test('a press the browser got before the deadline but answered after it is still released', async () => {
  const { CDPConnection } = await import('../../src/cdp/connection.ts');
  const { runCall } = await import('../../src/call.ts');
  const { Tab } = await import('../../src/cdp/tab.ts');
  const sent = [];
  let deliver;
  const conn = new CDPConnection({
    send: (raw) => {
      const m = JSON.parse(raw);
      sent.push(m.params.type);
      // the press reaches the page, but its reply comes after the deadline; everything else answers at once
      if (m.params.type === 'mousePressed') setTimeout(() => ((state.expired = true), deliver(JSON.stringify({ id: m.id, result: {} }))), 5);
      else setTimeout(() => deliver(JSON.stringify({ id: m.id, result: {} })), 0);
    },
    onMessage: (cb) => (deliver = cb),
    onClose: () => {},
    close: () => {},
  });
  const state = { expired: false };
  const fake = Object.create(Tab.prototype);
  Object.defineProperty(fake, 'root', { value: conn.session('s1') });
  await runCall(state, () => fake.mouseClick(10, 10, { count: 2 })).catch(() => {});
  assert.deepEqual(sent, ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

test('a snapshot whose child frame answers after the deadline fails (no late write to lastSnapshot)', async () => {
  const { runCall } = await import('../../src/call.ts');
  const { Tab } = await import('../../src/cdp/tab.ts');
  const state = { expired: false };
  const session = { id: 's1', send: async () => ({ node: { frameId: 'child' } }) };
  const fake = new Tab({}, 't1', session);
  fake.mainFrameId = 'main';
  fake.frames = new Map([
    ['main', { id: 'main', prefix: '', session }],
    ['child', { id: 'child', prefix: 'f1', session }],
  ]);
  fake.call = async (fid, fn) => {
    if (fn === 'el') return { objectId: 'o1' };
    if (fid === 'main') return { lines: [{ d: 0, t: 'iframe' }], frames: [{ at: 0, ref: 'e1', depth: 0 }], injections: 0, url: 'u' };
    state.expired = true;
    throw new Error('reply to Runtime.callFunctionOn came after this call passed its deadline');
  };
  await assert.rejects(
    runCall(state, () => fake.snapshot({ scope: 'page' })),
    /passed its deadline/,
  );
});

test('a tap the browser got before the deadline still lifts the finger', async () => {
  const { CDPConnection } = await import('../../src/cdp/connection.ts');
  const { runCall } = await import('../../src/call.ts');
  const { Tab } = await import('../../src/cdp/tab.ts');
  const sent = [];
  const state = { expired: false };
  let deliver;
  const conn = new CDPConnection({
    send: (raw) => {
      const { id, method, params } = JSON.parse(raw);
      if (method === 'Input.dispatchTouchEvent') sent.push(params.type);
      if (params.type === 'touchStart') state.expired = true; // the deadline passes while the browser handles the touch
      const cssVisualViewport = { offsetX: 0, offsetY: 0, clientHeight: 600 };
      setImmediate(() => deliver(JSON.stringify({ id, result: { cssVisualViewport } })));
    },
    onMessage: (cb) => (deliver = cb),
    onClose: () => {},
    close: () => {},
  });
  const fake = Object.create(Tab.prototype, { root: { value: conn } });
  await runCall(state, () => fake.tap(10, 10)).catch(() => {});
  assert.deepEqual(sent, ['touchStart', 'touchEnd']);
});
