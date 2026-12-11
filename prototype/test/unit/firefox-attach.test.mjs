import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { WebSocketServer } from 'ws';
import { attachFirefoxBidi, parseBidiPort } from '../../src/firefox/attach.ts';

// A fake Firefox BiDi endpoint: answers session.new with success or with Firefox's "one session" error.
async function fakeFirefox(t, { busy = false } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/session' });
  await new Promise((r) => wss.once('listening', r));
  const seen = [];
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(Buffer.from(data).toString());
      seen.push(msg.method);
      if (msg.method === 'session.new' && busy)
        ws.send(JSON.stringify({ type: 'error', id: msg.id, error: 'session not created', message: 'Maximum number of active sessions' }));
      else ws.send(JSON.stringify({ type: 'success', id: msg.id, result: { sessionId: 's', capabilities: {} } }));
    });
  });
  t.after(() => new Promise((r) => wss.close(r)));
  return { port: wss.address().port, seen };
}

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test('parseBidiPort accepts a TCP port and rejects anything else', () => {
  assert.equal(parseBidiPort('9222'), 9222);
  assert.equal(parseBidiPort(' 6000 '), 6000);
  for (const bad of ['', 'abc', '0', '65536', '92.2', 'ws://127.0.0.1:9222'])
    assert.throws(() => parseBidiPort(bad), /BBM_FIREFOX_BIDI must be the port number of Firefox's --remote-debugging-port/);
});

test('attach connects and starts a BiDi session on the given port', async (t) => {
  const ff = await fakeFirefox(t);
  const { bidi, message } = await attachFirefoxBidi(ff.port);
  bidi?.close();
  assert.ok(bidi);
  assert.equal(message, undefined);
  assert.deepEqual(ff.seen, ['session.new']);
});

test('attach to a Firefox that already has a WebDriver session stays in extension mode with a clear message', async (t) => {
  const ff = await fakeFirefox(t, { busy: true });
  const { bidi, message } = await attachFirefoxBidi(ff.port);
  assert.equal(bidi, undefined);
  assert.match(
    message,
    new RegExp(
      `Firefox BiDi port ${ff.port} already has a WebDriver session \\(another tool is connected, or an earlier bopbop was killed: restart Firefox to free it\\)`,
    ),
  );
  assert.match(message, /staying in extension mode/);
});

test('attach to a port with nothing listening says how to start Firefox', async () => {
  const port = await freePort();
  const { bidi, message } = await attachFirefoxBidi(port, { timeoutMs: 3000 });
  assert.equal(bidi, undefined);
  assert.match(message, new RegExp(`no Firefox BiDi on 127.0.0.1:${port} \\(start Firefox with --remote-debugging-port ${port}\\)`));
  assert.match(message, /staying in extension mode/);
});
