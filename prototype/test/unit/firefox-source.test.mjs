import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startController } from '../../src/firefox/source.ts';
import { FirefoxLink } from '../../src/firefox/relay.ts';

const fakeBidi = (sent) => ({
  closed: false,
  on: () => () => {},
  onClose: () => () => {},
  async subscribe() {},
  async send(method) {
    sent.push(method);
    if (method === 'browsingContext.getTree') return { contexts: [] };
    return {};
  },
  async end() {
    sent.push('end');
    this.closed = true;
  },
});
const fakeLink = (commands) => ({
  build: '0.1.3 (abc)',
  closed: false,
  on: () => () => {},
  onClose: () => () => {},
  async send(method) {
    if (!commands.includes(method)) throw new Error(`unknown command ${method}`);
    return null;
  },
});

test('startController: an add-on without BiDi commands runs extension-only, ends the session and says why', async () => {
  const sent = [];
  const bidi = fakeBidi(sent);
  const { controller, notice } = await startController(fakeLink(['label']), { bidi, dialogShim: true });
  assert.equal(controller.bidi, undefined);
  assert.equal(controller.dialogShim, false);
  assert.ok(sent.includes('end'));
  assert.match(notice, /the bopbop add-on \(0\.1\.3 \(abc\)\) has no BiDi support: update it to 0\.1\.4 or later; staying in extension mode/);
});

test('startController: a current add-on keeps BiDi', async () => {
  const sent = [];
  const { controller, notice } = await startController(fakeLink(['label', 'input.backend']), { bidi: fakeBidi(sent), dialogShim: true });
  assert.ok(controller.bidi);
  assert.equal(notice, undefined);
  assert.ok(!sent.includes('end'));
});

test('startController: other init errors are not hidden', async () => {
  const link = fakeLink(['input.backend']);
  link.send = async () => {
    throw new Error('link closed');
  };
  await assert.rejects(startController(link, { bidi: fakeBidi([]) }), /link closed/);
});

// Attach mode across a Firefox restart: the port is down for one pairing, then Firefox is back.
test('FirefoxSource attach: a failed reconnect is retried on the next pairing', async (t) => {
  const { WebSocketServer } = await import('ws');
  const { FirefoxSource } = await import('../../src/firefox/source.ts');
  const listen = async (port) => {
    const wss = new WebSocketServer({ port, host: '127.0.0.1', path: '/session' });
    await new Promise((r) => wss.once('listening', r));
    wss.on('connection', (ws) =>
      ws.on('message', (data) => {
        const msg = JSON.parse(Buffer.from(data).toString());
        const result = msg.method === 'browsingContext.getTree' ? { contexts: [] } : { sessionId: 's', capabilities: {} };
        ws.send(JSON.stringify({ type: 'success', id: msg.id, result }));
      }),
    );
    return wss;
  };
  const stop = (wss) =>
    new Promise((r) => {
      for (const ws of wss.clients) ws.terminate();
      wss.close(r);
    });
  let wss = await listen(0);
  const port = wss.address().port;
  t.after(() => stop(wss));
  const links = [];
  class TestSource extends FirefoxSource {
    relay() {
      return Promise.resolve({
        pairings: () => links.length,
        link: async () => {
          const link = {
            ...fakeLink(['label', 'input.backend', 'mark', 'unmark']),
            close() {
              this.closed = true;
            },
          };
          links.push(link);
          return link;
        },
        close: async () => {},
      });
    }
  }
  const source = new TestSource();
  const backends = [];
  source.onBackend = (bidi) => backends.push(bidi); // the server shows or hides the BiDi tools
  t.after(() => source.close());
  assert.equal(await source.attach(port), true);
  assert.ok((await source.get()).bidi);

  await stop(wss); // Firefox quits
  const first = await source.get();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(first.bidi?.closed);
  const down = await source.get(); // pairs again while the port is still down
  assert.equal(down.bidi, undefined);

  wss = await listen(port); // Firefox is back
  down.link.close(); // and its add-on pairs again
  const back = await source.get();
  assert.ok(back.bidi, 'BiDi reconnects once Firefox listens again');
  assert.ok(!back.bidi.closed);
  assert.deepEqual(backends, [true, false, true], 'each new controller reports its backend');
});

test('a link being closed is unusable at once: no command goes out and the source pairs again', async () => {
  const { EventEmitter } = await import('node:events');
  const ws = Object.assign(new EventEmitter(), {
    sent: [],
    send(d) {
      this.sent.push(d);
    },
    close() {},
  }); // the close event comes later
  const link = new FirefoxLink(ws, 'firefox test');
  link.close();
  assert.equal(link.closed, true, 'closing counts as closed');
  await assert.rejects(link.send('tabs.list'), /connection closed/);
  assert.equal(ws.sent.length, 0);
});
